// Console credentials and inference API keys have independent lifetimes.
export const PROVIDER = 'xingchiapi';
export const DEFAULT_API = 'https://api.xingchiapi.com/v1';
export const DEFAULT_CONSOLE = 'https://xingchiapi.com';

export function baseURL(value, fallback) {
  const url = new URL(value || fallback);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error('上游地址须为 HTTP(S) URL，且不含认证信息、查询参数或片段');
  return url.href.replace(/\/+$/, '');
}

export function settings(options = {}) {
  const timeoutMs = options.timeoutMs ?? 20000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000)
    throw new Error('timeoutMs 须为 1000–120000 的整数');
  const protocol = options.protocol ?? 'auto';
  if (!['auto', 'chat', 'responses', 'anthropic'].includes(protocol)) throw new Error('protocol 选项无效');
  const loginTimeoutMs = options.loginTimeoutMs ?? 300000;
  if (!Number.isInteger(loginTimeoutMs) || loginTimeoutMs < 30000 || loginTimeoutMs > 900000)
    throw new Error('loginTimeoutMs 须为 30000–900000 的整数');
  if (options.browserPath !== undefined && (typeof options.browserPath !== 'string' || !options.browserPath.trim()))
    throw new Error('browserPath 须为浏览器可执行文件路径');
  if (options.directFetch !== undefined && typeof options.directFetch !== 'function')
    throw new Error('directFetch 须为 fetch 函数');
  return { ...options, protocol, timeoutMs, loginTimeoutMs, baseURL: baseURL(options.baseURL, DEFAULT_API),
    consoleBaseURL: baseURL(options.consoleBaseURL, DEFAULT_CONSOLE) };
}

export function token(value) {
  return typeof value === 'string' ? value.trim().replace(/^Bearer\s+/i, '') : '';
}

export function jwtExpiry(value) {
  try {
    const { exp } = JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString());
    return Number.isFinite(exp) ? exp * 1000 : 0;
  } catch { return 0; }
}

export class ServiceError extends Error {
  constructor(status, reason = '') {
    super(`星驰控制台请求失败（HTTP ${status}${reason ? ', ' + reason : ''}）`);
    this.status = status;
    this.reason = reason;
  }
}

export function reasonOf(body) {
  const reason = body?.reason ?? body?.error?.reason ?? body?.data?.reason ?? (typeof body?.code === 'string' ? body.code : undefined);
  return typeof reason === 'string' && /^[A-Z0-9_]{1,100}$/.test(reason) ? reason : '';
}

// Magpie hands a plugin its per-provider proxy by replacing globalThis.fetch.
// Bun.fetch stays the untouched original, so a dead proxy node must not be able
// to take console login, quota and checkin down with it.
const nativeFetch = (() => {
  try {
    if (typeof Bun !== 'undefined' && typeof Bun.fetch === 'function' && Bun.fetch !== globalThis.fetch)
      return Bun.fetch.bind(Bun);
  } catch {}
  return null;
})();

export function isTransportError(error) {
  if (!error || typeof error !== 'object') return false;
  const code = error.cause?.code ?? error.code;
  if (typeof code === 'string' && /^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|UND_ERR_)/i.test(code))
    return true;
  const text = `${error.cause?.message ?? ''} ${error.message ?? ''}`;
  return /proxyconnect|fetch failed|socket (?:hang up|closed)|network (?:error|is unreachable|is down)/i.test(text);
}

export async function jsonRequest(url, { bearer, signal, timeoutMs = 20000, method = 'GET', body, consoleRequest = true, directFetch } = {}) {
  const headers = new Headers({ accept: 'application/json' });
  if (bearer) headers.set('authorization', 'Bearer ' + token(bearer));
  if (consoleRequest) {
    headers.set('content-type', 'application/json');
    headers.set('x-user-ui-request', '1');
    headers.set('accept-language', 'zh');
  }
  const payload = body === undefined ? {} : { body: JSON.stringify(body) };
  const attempt = async fetcher => {
    const response = await fetcher(url, { method, headers, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      ...payload });
    let result;
    try { result = await response.json(); } catch { throw new ServiceError(response.status, 'INVALID_JSON'); }
    if (!response.ok || (result.code !== undefined && result.code !== 0 && result.code !== '0'))
      throw new ServiceError(response.status, reasonOf(result));
    return result;
  };
  try {
    return await attempt(fetch);
  } catch (error) {
    const alternative = directFetch === undefined ? nativeFetch : directFetch;
    const stopped = signal?.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError';
    if (!consoleRequest || !alternative || stopped || !isTransportError(error)) throw error;
    try {
      return await attempt(alternative);
    } catch (retryError) {
      if (retryError && typeof retryError === 'object') retryError.directFailed = true;
      throw retryError;
    }
  }
}

export function dataOf(value) { return value?.data ?? value; }

// A caller can stop waiting without cancelling a refresh shared by other hooks.
function waitFor(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const aborted = () => { signal.removeEventListener('abort', aborted); reject(signal.reason); };
    signal.addEventListener('abort', aborted, { once: true });
    promise.then(value => { signal.removeEventListener('abort', aborted); resolve(value); },
      error => { signal.removeEventListener('abort', aborted); reject(error); });
  });
}

// No timers: Magpie schedules checkin; this only renews its console JWT as needed.
export function consoleClient(input, options) {
  const refreshing = new Map();
  const saving = new Map();
  const endpoint = path => options.consoleBaseURL + '/api/v1' + path;
  async function renew(getAuth, staleAuth, signal) {
    const auth = await getAuth();
    if (!auth?.metadata?.consoleToken) throw new Error('控制台登录已移除，请重新导入签到凭据');
    if (auth.metadata.consoleToken !== staleAuth.metadata.consoleToken) return auth;
    const md = auth.metadata;
    if (!md.refreshToken) throw new Error('控制台登录已过期，请重新导入签到凭据；API Key 仍独立使用');
    const key = JSON.stringify([md.refreshToken, md.consoleToken]);
    const account = input?.magpie?.account?.(PROVIDER) ?? auth.key;
    const accountKey = JSON.stringify([account, key]);
    let pendingSave = saving.get(accountKey);
    if (!pendingSave) {
      // Retain recently rotated results briefly, so separate accounts that share a
      // console session never spend the same refresh token twice during a save.
      for (const [at, entry] of refreshing) if (entry.until < Date.now()) refreshing.delete(at);
      let entry = refreshing.get(key);
      if (!entry) {
        if (refreshing.size >= 256) throw new Error('控制台刷新队列繁忙，请稍后重试');
        entry = { until: Infinity };
        entry.promise = (async () => {
          const result = dataOf(await jsonRequest(endpoint('/auth/refresh'), {
            method: 'POST', body: { refresh_token: md.refreshToken }, timeoutMs: options.timeoutMs,
            directFetch: options.directFetch,
          }));
          if (!result?.access_token) throw new Error('星驰刷新响应缺少 access_token');
          return { consoleToken: token(result.access_token), refreshToken: result.refresh_token || md.refreshToken,
            expiresAt: Number.isFinite(result.expires_in) ? Date.now() + result.expires_in * 1000 : jwtExpiry(result.access_token) };
        })();
        refreshing.set(key, entry);
        entry.promise.then(() => { entry.until = Date.now() + 60000; }, () => { refreshing.delete(key); });
      }
      pendingSave = (async () => {
        const renewed = await entry.promise;
        const latest = await getAuth();
        if (!latest?.metadata?.consoleToken) throw new Error('控制台登录已移除，请重新导入签到凭据');
        if (latest.metadata.consoleToken !== md.consoleToken) return latest;
        const updated = { ...latest, metadata: { ...latest.metadata, ...renewed } };
        if (!input?.client?.auth?.set) throw new Error('宿主缺少 client.auth.set，刷新后的凭据需持久保存');
        await input.client.auth.set({ path: { id: PROVIDER }, body: updated });
        return updated;
      })();
      saving.set(accountKey, pendingSave);
      pendingSave.finally(() => { if (saving.get(accountKey) === pendingSave) saving.delete(accountKey); }).catch(() => {});
    }
    return waitFor(pendingSave, signal);
  }
  async function request(getAuth, path, { signal, method = 'GET' } = {}) {
    let auth = await getAuth();
    if (!auth?.metadata?.consoleToken) throw new Error('请使用“API Key + 自动签到”方式导入控制台 auth_token');
    const expires = auth.metadata.expiresAt || jwtExpiry(auth.metadata.consoleToken);
    if (auth.metadata.refreshToken && expires && expires <= Date.now() + 30000) auth = await renew(getAuth, auth, signal);
    const call = current => jsonRequest(endpoint(path), { bearer: current.metadata.consoleToken, method, signal, timeoutMs: options.timeoutMs, directFetch: options.directFetch });
    try { return dataOf(await call(auth)); }
    catch (error) {
      if (error.status !== 401 || !auth.metadata.refreshToken) throw error;
      const latest = await getAuth();
      // Another quota/checkin request may already have renewed this account.
      auth = latest?.metadata?.consoleToken !== auth.metadata.consoleToken ? latest : await renew(getAuth, auth, signal);
      return dataOf(await call(auth));
    }
  }
  return { request };
}

export async function inferenceModels(auth, options, signal) {
  if (!token(auth?.key)) throw new Error('请先配置星驰 API Key');
  const result = await jsonRequest(options.baseURL + '/models', {
    bearer: auth.key, signal, timeoutMs: options.timeoutMs, consoleRequest: false,
  });
  const list = dataOf(result);
  if (!Array.isArray(list)) throw new Error('星驰 /models 响应缺少 data 数组');
  return list;
}
