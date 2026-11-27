import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { jsonRequest, dataOf, inferenceModels, jwtExpiry, token } from './client.mjs';

export async function findBrowser(configured, env = process.env, platform = process.platform) {
  const candidates = configured ? [resolve(configured)] : platform === 'win32' ? [
    join(env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
    join(env.PROGRAMFILES || 'C:/Program Files', 'Microsoft/Edge/Application/msedge.exe'),
    join(env.PROGRAMFILES || 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe')] : []),
  ] : platform === 'darwin' ? [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ] : (env.PATH || '').split(delimiter).filter(Boolean).flatMap(dir =>
    ['microsoft-edge', 'google-chrome', 'chromium', 'chromium-browser'].map(name => join(dir, name)));
  for (const path of candidates) { try { await access(path); return path; } catch {} }
  throw new Error('网页登录需要本机 Edge/Chrome/Chromium；可用 browserPath 指定浏览器可执行文件');
}

// This connection belongs to the temporary login browser only, never a user's existing browser.
export class CDP {
  constructor(socket) {
    this.socket = socket;
    this.serial = 0;
    this.pending = new Map();
    socket.addEventListener('message', event => {
      let message; try { message = JSON.parse(String(event.data)); } catch { return; }
      const call = this.pending.get(message.id);
      if (!call) return;
      this.pending.delete(message.id); clearTimeout(call.timer);
      if (message.error) call.reject(new Error('登录浏览器操作失败')); else call.resolve(message.result);
    });
    const closed = () => {
      for (const call of this.pending.values()) { clearTimeout(call.timer); call.reject(new Error('登录窗口已关闭')); }
      this.pending.clear();
    };
    socket.addEventListener('close', closed);
    socket.addEventListener('error', closed);
  }
  static async connect(url, signal) {
    const endpoint = new URL(url);
    if (endpoint.protocol !== 'ws:' || endpoint.hostname !== '127.0.0.1') throw new Error('登录调试连接须为本机地址');
    const socket = new WebSocket(url);
    signal = signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000);
    await new Promise((resolve, reject) => {
      const cleanup = () => { socket.removeEventListener('open', opened); socket.removeEventListener('error', failed); signal?.removeEventListener('abort', aborted); };
      const opened = () => { cleanup(); resolve(); };
      const failed = () => { cleanup(); reject(new Error('连接登录浏览器失败')); };
      const aborted = () => { cleanup(); socket.close(); reject(signal.reason); };
      socket.addEventListener('open', opened, { once: true });
      socket.addEventListener('error', failed, { once: true });
      signal?.addEventListener('abort', aborted, { once: true });
      if (signal?.aborted) aborted();
    });
    return new CDP(socket);
  }
  call(method, params = {}, sessionId) {
    if (this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('登录窗口已关闭'));
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('登录浏览器响应超时')); }, 5000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
      catch {
        clearTimeout(timer); this.pending.delete(id);
        reject(new Error('登录浏览器连接已关闭'));
      }
    });
  }
  close() { this.socket.close(); }
}

export async function launchBrowser(options, signal) {
  const executable = await findBrowser(options.browserPath);
  const profile = await mkdtemp(join(tmpdir(), 'magpie-xingchi-login-'));
  let child, cdp, spawnError;
  let disposing;
  function dispose() {
    if (disposing) return disposing;
    disposing = (async () => {
      signal?.removeEventListener('abort', aborted);
      try { await cdp?.call('Browser.close'); } catch {}
      cdp?.close();
      if (child && child.exitCode === null) child.kill();
      // profile is the exact directory returned by mkdtemp above.
      await rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => {});
    })();
    return disposing;
  }
  const aborted = () => { dispose().catch(() => {}); };
  try {
    signal?.throwIfAborted();
    child = spawn(executable, [
      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
      '--disable-sync', '--new-window', options.consoleBaseURL + '/login',
    ], { stdio: 'ignore', windowsHide: false });
    child.on('error', error => { spawnError = error; });
    signal?.addEventListener('abort', aborted, { once: true });
    const until = Date.now() + 20000;
    let endpoint;
    while (!endpoint) {
      signal?.throwIfAborted();
      if (spawnError) throw new Error('启动登录浏览器失败，请检查 browserPath');
      if (Date.now() > until) throw new Error('登录浏览器启动超时，请检查浏览器调试策略');
      try {
        const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
        if (/^\d+$/.test(port) && path?.startsWith('/devtools/browser/')) endpoint = `ws://127.0.0.1:${port}${path}`;
      } catch {}
      if (!endpoint) await delay(100, undefined, { signal });
    }
    cdp = await CDP.connect(endpoint, signal);
    const attached = new Map();
    return {
      async credentials() {
        const { targetInfos } = await cdp.call('Target.getTargets');
        const base = new URL(options.consoleBaseURL);
        for (const target of targetInfos || []) {
          if (target.type !== 'page') continue;
          let url; try { url = new URL(target.url); } catch { continue; }
          if (url.origin !== base.origin || !(url.pathname === base.pathname || url.pathname.startsWith(base.pathname.replace(/\/$/, '') + '/'))) continue;
          try {
            let sessionId = attached.get(target.targetId);
            if (!sessionId) {
              ({ sessionId } = await cdp.call('Target.attachToTarget', { targetId: target.targetId, flatten: true }));
              attached.set(target.targetId, sessionId);
            }
            const result = await cdp.call('Runtime.evaluate', { returnByValue: true, expression:
              `location.origin === ${JSON.stringify(base.origin)} ? ({consoleToken:localStorage.getItem('auth_token'),refreshToken:localStorage.getItem('refresh_token'),expiresAt:Number(localStorage.getItem('token_expires_at'))||0}) : null` }, sessionId);
            const value = result.result?.value;
            if (token(value?.consoleToken)) return { ...value, targetId: target.targetId };
          } catch {
            attached.delete(target.targetId); // Navigation can invalidate a page's execution context.
          }
        }
        return null;
      },
      async showKeys(targetId) { await cdp.call('Target.createTarget', { url: options.consoleBaseURL + '/keys' }); },
      dispose,
    };
  } catch (error) { await dispose(); throw error; }
}

export function usableKeys(payload, now = Date.now()) {
  const rows = Array.isArray(payload) ? payload : payload?.items;
  if (!Array.isArray(rows)) throw new Error('星驰 API 密钥列表响应缺少 items');
  return rows.filter(row => {
    if (!row || row.status !== 'active' || !token(row.key) || /[*…]/.test(row.key)) return false;
    if (row.expires_at === null || row.expires_at === undefined || row.expires_at === '') return true;
    const expiry = typeof row.expires_at === 'number' ? (row.expires_at < 1e12 ? row.expires_at * 1000 : row.expires_at) : Date.parse(row.expires_at);
    return Number.isFinite(expiry) && expiry > now;
  });
}

async function listUsableKeys(options, auth, signal) {
  const request = path => jsonRequest(options.consoleBaseURL + '/api/v1' + path, {
    bearer: auth.metadata.consoleToken, signal, timeoutMs: options.timeoutMs,
  }).then(dataOf);
  const pageSize = 100;
  let payload = await request(`/keys?page=1&page_size=${pageSize}`);
  const all = usableKeys(payload);
  if (!Number.isInteger(payload?.pages)) return all;
  const pages = Math.max(1, Math.min(payload.pages, 100));
  for (let page = 2; page <= pages; page++) {
    payload = await request(`/keys?page=${page}&page_size=${pageSize}`);
    all.push(...usableKeys(payload));
  }
  return all;
}

// Dependencies are injectable for offline tests; the plugin never accepts them as user options.
export async function browserLogin(options, { signal, launch = launchBrowser } = {}) {
  const timeoutMs = options.loginTimeoutMs ?? 300000;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('网页登录超时，请重新发起登录')), timeoutMs);
  timeout.unref?.();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let browser;
  try { browser = await launch(options, combined); }
  catch (error) { clearTimeout(timeout); throw error; }
  let used = false;
  return {
    url: options.consoleBaseURL + '/login', opened: true, method: 'auto',
    instructions: '请在插件打开的独立浏览器窗口登录星驰；完成验证码后会自动导入会话和第一个可用 API Key。若尚无密钥，请在该窗口的“API 密钥”页面创建。登录成功后窗口自动关闭。',
    async callback(_code, { signal: callbackSignal } = {}) {
      if (used) return { type: 'failed', error: '此登录流程已结束，请重新登录' };
      used = true;
      const waiting = callbackSignal ? AbortSignal.any([combined, callbackSignal]) : combined;
      let openedKeys = false;
      let lastSessionKey = '';
      let lastKeyCheck = 0;
      let auth, targetId;
      try {
        loginLoop: for (;;) {
          waiting.throwIfAborted();
          const captured = await browser.credentials();
          if (!captured) { auth = undefined; lastSessionKey = ''; }
          const sessionKey = captured && `${captured.consoleToken}\n${captured.refreshToken}`;
          if (captured && sessionKey !== lastSessionKey) {
            lastSessionKey = sessionKey;
            targetId = captured.targetId;
            auth = { type: 'api', key: '', metadata: { consoleToken: token(captured.consoleToken),
              refreshToken: token(captured.refreshToken), expiresAt: captured.expiresAt || jwtExpiry(captured.consoleToken) } };
            try {
              const profile = dataOf(await jsonRequest(options.consoleBaseURL + '/api/v1/user/profile', {
                bearer: auth.metadata.consoleToken, signal: waiting, timeoutMs: options.timeoutMs,
              }));
              const user = profile?.user ?? profile;
              auth.metadata = { ...auth.metadata,
                ...(user?.id !== undefined ? { userId: String(user.id) } : {}),
                ...(typeof user?.email === 'string' ? { email: user.email } : {}),
              };
            } catch (error) {
              if (error.status !== 401) throw error;
              auth = undefined; lastSessionKey = '';
              await delay(500, undefined, { signal: waiting });
              continue;
            }
          }
          if (auth && Date.now() - lastKeyCheck >= 3000) {
            lastKeyCheck = Date.now();
            let keys;
            try { keys = await listUsableKeys(options, auth, waiting); }
            catch (error) {
              if (error.status !== 401) throw error;
              auth = undefined; lastSessionKey = '';
              await delay(500, undefined, { signal: waiting });
              continue;
            }
            for (const row of keys) {
              const key = token(row.key);
              try { await inferenceModels({ key }, options, waiting); }
              catch (error) { if (error.status === 401 || error.status === 403) continue; throw error; }
              const final = await browser.credentials();
              waiting.throwIfAborted();
              if (!final || `${final.consoleToken}\n${final.refreshToken}` !== lastSessionKey) continue loginLoop;
              return { type: 'success', key, metadata: { ...auth.metadata,
                ...(row.id !== undefined ? { apiKeyId: String(row.id) } : {}),
              } };
            }
            if (!openedKeys) { await browser.showKeys(targetId); openedKeys = true; }
          }
          await delay(1000, undefined, { signal: waiting });
        }
      } finally {
        clearTimeout(timeout);
        controller.abort();
        await browser.dispose();
      }
    },
  };
}
