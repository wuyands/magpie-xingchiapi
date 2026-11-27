import { PROVIDER, settings, token, jwtExpiry, consoleClient, inferenceModels } from './src/client.mjs';
import { modelCatalog } from './src/models.mjs';
import { browserLogin } from './src/browser-login.mjs';

export default async function XingchiAPI(input = {}, options = {}) {
  const opts = settings(options);
  const consoleAPI = consoleClient(input, opts);
  const prompt = (key, message, secret = false) => ({ type: secret ? 'password' : 'text', key, message });
  return {
    config: async config => {
      config.provider ??= {};
      config.provider[PROVIDER] ??= { name: '星驰 API', npm: '@ai-sdk/openai-compatible', api: opts.baseURL, models: {} };
    },
    provider: {
      id: PROVIDER,
      async models(provider, { auth, signal } = {}) {
        if (!auth?.key) return {};
        return modelCatalog(await inferenceModels(auth, opts, signal), provider, opts);
      },
    },
    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: 'oauth', label: '网页登录星驰（自动获取 API Key + 签到凭据）',
          authorize: (_inputs, context) => browserLogin(opts, context),
        },
        { type: 'api', label: '星驰 API Key（仅模型反代）', placeholder: 'sk-…' },
        {
          type: 'api', keyless: true, label: 'API Key + 自动签到（手动导入）',
          prompts: [
            prompt('apiKey', '星驰控制台 → API 密钥中的 Key', true),
            prompt('consoleToken', '浏览器 localStorage 的 auth_token（用于签到）', true),
            prompt('refreshToken', '浏览器 localStorage 的 refresh_token（可留空；用于自动续期）', true),
          ],
          async authorize(inputs, { signal } = {}) {
            const key = token(inputs?.apiKey);
            const consoleToken = token(inputs?.consoleToken);
            if (!key || !consoleToken) return { type: 'failed', error: '请填写 API Key 和控制台 auth_token' };
            let auth = { type: 'api', key, metadata: { consoleToken,
              refreshToken: token(inputs?.refreshToken), expiresAt: jwtExpiry(consoleToken) } };
            // Keep provisional refreshes local until both credentials are validated.
            const temporaryClient = consoleClient({ client: { auth: { set: async ({ body }) => { auth = body; } } } }, opts);
            const profile = await temporaryClient.request(async () => auth, '/user/profile', { signal });
            await inferenceModels(auth, opts, signal);
            const user = profile?.user ?? profile;
            return { type: 'success', key, metadata: { ...auth.metadata,
              ...(user?.id !== undefined ? { userId: String(user.id) } : {}),
              ...(typeof user?.email === 'string' ? { email: user.email } : {}),
            } };
          },
        },
      ],
      async loader(getAuth) {
        const auth = await getAuth();
        if (!token(auth?.key)) throw new Error('请配置星驰 API Key');
        return {
          baseURL: opts.baseURL, apiKey: token(auth.key),
          async fetch(url, init) {
            const request = new Request(url, init);
            const target = new URL(request.url);
            const base = new URL(opts.baseURL);
            if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname.replace(/\/$/, '') + '/'))
              throw new Error('模型请求的目标超出了配置的 baseURL');
            const current = await getAuth();
            const key = token(current?.key);
            if (!key) throw new Error('星驰 API Key 已移除，请重新登录');
            const headers = new Headers(request.headers);
            headers.set('authorization', 'Bearer ' + key);
            if (headers.has('x-api-key')) headers.set('x-api-key', key);
            if (headers.has('x-goog-api-key')) headers.set('x-goog-api-key', key);
            headers.delete('cookie');
            // Return the original Response: SSE, status codes, rate limits and cancellation survive.
            return fetch(new Request(request, { headers, redirect: 'error' }));
          },
        };
      },
      async usage(getAuth, _provider, { signal } = {}) {
        const auth = await getAuth();
        if (!auth?.metadata?.consoleToken) return { windows: [{ name: '账户余额', display: '导入控制台登录后显示 USD 余额' }] };
        const profile = await consoleAPI.request(getAuth, '/user/profile', { signal });
        const user = profile?.user ?? profile;
        const balance = user?.balance;
        return {
          ...(user?.email ? { user: user.email } : {}),
          ...(typeof balance === 'number' && Number.isFinite(balance) ? {
            balance: `$${balance.toFixed(4)}`,
            windows: [{ name: '账户余额', display: `$${balance.toFixed(4)}`, balance, unit: 'USD' }],
          } : { windows: [] }),
        };
      },
      async checkin(getAuth) {
        if (!(await getAuth())?.metadata?.consoleToken)
          return { outcome: 'ineligible', message: '此账号仅配置了 API Key；重新选择“API Key + 自动签到”并导入控制台登录即可开启签到' };
        try {
          const status = await consoleAPI.request(getAuth, '/user/checkin?timezone=Asia%2FShanghai');
          if (status?.enabled === false) return { outcome: 'inactive', message: '星驰当前未开启签到活动' };
          if (status?.claimed_today === true) return { outcome: 'done', message: '今日已签到' };
          const claimed = await consoleAPI.request(getAuth, '/user/checkin', { method: 'POST' });
          const amount = claimed?.amount;
          if (claimed?.status?.claimed_today !== true && !(typeof amount === 'number' && Number.isFinite(amount)))
            return { outcome: 'failed', message: '签到响应缺少 amount 或已签到状态，请检查控制台状态' };
          return { outcome: 'claimed', ...(typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 ? { credit: amount } : {}),
            message: typeof amount === 'number' && Number.isFinite(amount) ? `签到成功，获得 $${amount.toFixed(4)}` : '签到成功' };
        } catch (error) {
          if (error.reason === 'CHECKIN_ALREADY_CLAIMED') return { outcome: 'done', message: '今日已签到' };
          if (/TURNSTILE|CAPTCHA/.test(error.reason ?? '')) return { outcome: 'captcha', message: '请在星驰网站完成验证或签到' };
          if (/CHECKIN_(DISABLED|NOT_ENABLED|INACTIVE)/.test(error.reason ?? '')) return { outcome: 'inactive', message: '星驰当前未开启签到活动' };
          if (error.status === 401) return { outcome: 'failed', message: '控制台登录已过期，请重新网页登录；模型 API Key 独立使用' };
          throw error;
        }
      },
    },
  };
}
