import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import Plugin from '../index.mjs';
import { settings, baseURL } from '../src/client.mjs';

const envelope = data => ({ code: 0, data });
const jwt = exp => 'header.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.signature';

async function fixture(t, overrides = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const call = { url: req.url, method: req.method, headers: req.headers, body: text };
    calls.push(call);
    const handler = overrides[`${req.method} ${req.url}`];
    if (handler) return handler(req, res, call);
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/models')) return res.end(JSON.stringify({ object: 'list', data: [{ id: 'claude-sonnet-4-5' }, { id: 'gpt-5.1' }, { id: 'deepseek-chat' }] }));
    if (req.url.endsWith('/user/profile')) return res.end(JSON.stringify(envelope({ id: 7, email: 'test@example.invalid', balance: 1.25 })));
    if (req.url.includes('/user/checkin')) return res.end(JSON.stringify(envelope(req.method === 'GET' ? { enabled: true, claimed_today: false, total_count: 2 } : { amount: 0.75, status: { enabled: true, claimed_today: true, total_count: 3 } })));
    res.statusCode = 404;
    res.end(JSON.stringify({ code: 'NOT_FOUND' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const root = `http://127.0.0.1:${server.address().port}`;
  let auth = { type: 'api', key: 'sk-test-only', metadata: { consoleToken: 'console-test-only' } };
  const saved = [];
  const input = { client: { auth: { set: async update => { saved.push(update); auth = update.body; } } } };
  const plugin = await Plugin(input, { baseURL: root + '/proxy/v1', consoleBaseURL: root + '/console' });
  return { plugin, calls, saved, root, getAuth: async () => auth, setAuth: value => { auth = value; } };
}

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

test('one exported plugin function, no dependencies or network on factory load', async () => {
  const mod = await import('../index.mjs');
  assert.deepEqual(Object.keys(mod), ['default']);
  const plugin = await Plugin();
  const config = {};
  await plugin.config(config);
  assert.equal(config.provider.xingchiapi.api, 'https://api.xingchiapi.com/v1');
  assert.equal(plugin.auth.provider, 'xingchiapi');
  assert.equal(plugin.provider.id, 'xingchiapi');
  assert.ok(plugin.auth.methods[2].prompts.every(p => p.type === 'password'));
});

test('validates options and retains path prefixes', () => {
  assert.equal(baseURL('https://example.invalid/gateway///'), 'https://example.invalid/gateway');
  for (const url of ['file:///tmp/key', 'https://name:secret@example.invalid', 'https://example.invalid?key=secret'])
    assert.throws(() => settings({ baseURL: url }));
  assert.throws(() => settings({ protocol: 'fake' }));
  assert.throws(() => settings({ timeoutMs: 0 }));
});

test('model discovery uses API key and maps Claude/Responses/chat', async t => {
  const f = await fixture(t);
  const models = await f.plugin.provider.models({}, { auth: await f.getAuth() });
  assert.equal(models['claude-sonnet-4-5'].api.npm, '@ai-sdk/anthropic');
  assert.equal(models['gpt-5.1'].api.npm, '@ai-sdk/openai');
  assert.equal(models['deepseek-chat'].api.npm, '@ai-sdk/openai-compatible');
  assert.equal(models['deepseek-chat'].api.url, f.root + '/proxy/v1');
  assert.equal(f.calls[0].headers.authorization, 'Bearer sk-test-only');
  assert.ok(!JSON.stringify(models).includes('console-test-only'));
  assert.deepEqual(await f.plugin.provider.models({}, {}), {});
});

test('discovery throws on upstream failure instead of deleting the previous catalog', async t => {
  const f = await fixture(t, { 'GET /proxy/v1/models': (_req, res) => json(res, 503, { code: 'UNAVAILABLE' }) });
  await assert.rejects(f.plugin.provider.models({ models: { existing: {} } }, { auth: await f.getAuth() }), /503/);
});

test('credentials import validates profile and key, retains refresh but not a duplicate API key', async t => {
  const f = await fixture(t);
  const result = await f.plugin.auth.methods[2].authorize({ apiKey: 'Bearer sk-import', consoleToken: 'Bearer console-import', refreshToken: 'refresh-import' });
  assert.equal(result.type, 'success');
  assert.equal(result.key, 'sk-import');
  assert.equal(result.metadata.consoleToken, 'console-import');
  assert.equal(result.metadata.refreshToken, 'refresh-import');
  assert.equal(result.metadata.email, 'test@example.invalid');
  assert.equal(result.metadata.apiKey, undefined);
  assert.equal(f.calls[0].headers.authorization, 'Bearer console-import');
  assert.equal(f.calls[1].headers.authorization, 'Bearer sk-import');
  assert.equal(f.calls[0].headers['x-user-ui-request'], '1');
  assert.equal((await f.plugin.auth.methods[2].authorize({ apiKey: '' })).type, 'failed');
});

test('plain API key needs no console auth and skips checkin', async t => {
  const f = await fixture(t);
  f.setAuth({ type: 'api', key: 'sk-only' });
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'ineligible');
  const usage = await f.plugin.auth.usage(f.getAuth);
  assert.equal(usage.windows.length, 1);
  assert.equal(f.calls.length, 0);
});

test('new checkin posts no body and reports the actual credit award without inventing a streak', async t => {
  const f = await fixture(t);
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'claimed');
  assert.equal(result.credit, 0.75);
  assert.equal(result.message, '签到成功，获得 0.75 额度');
  assert.equal(result.streak, undefined);
  assert.match(f.calls[0].url, /timezone=Asia%2FShanghai/);
  assert.equal(f.calls[1].method, 'POST');
  assert.equal(f.calls[1].body, '');
});

test('already claimed status produces no POST', async t => {
  const f = await fixture(t, { 'GET /console/api/v1/user/checkin?timezone=Asia%2FShanghai': (_req, res) => json(res, 200, envelope({ enabled: true, claimed_today: true })) });
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'done');
  assert.equal(f.calls.length, 1);
});

test('disabled checkin activity produces no POST', async t => {
  const f = await fixture(t, { 'GET /console/api/v1/user/checkin?timezone=Asia%2FShanghai': (_req, res) => json(res, 200, envelope({ enabled: false })) });
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'inactive');
  assert.equal(f.calls.length, 1);
});

for (const [status, body] of [[409, { code: 'BAD_REQUEST', reason: 'CHECKIN_ALREADY_CLAIMED' }], [200, { code: 'CHECKIN_ALREADY_CLAIMED' }], [400, { code: 1, data: { reason: 'CHECKIN_ALREADY_CLAIMED' } }]]) {
  test(`duplicate claim race (${status}) is idempotent`, async t => {
    const f = await fixture(t, { 'POST /console/api/v1/user/checkin': (_req, res) => json(res, status, body) });
    assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'done');
  });
}

test('quota shows the direct credit balance without a currency claim or fabricated percentage', async t => {
  const f = await fixture(t);
  const usage = await f.plugin.auth.usage(f.getAuth);
  assert.equal(usage.balance, '1.25');
  assert.equal(usage.windows[0].balance, 1.25);
  assert.equal(usage.windows[0].unit, '额度');
  assert.equal(usage.windows[0].display, '1.25 额度');
  assert.equal(usage.windows[0].used, undefined);
});

test('integer credit awards render without decimals', async t => {
  const f = await fixture(t, { 'POST /console/api/v1/user/checkin': (_req, res) => json(res, 200, envelope({ amount: 300, status: { claimed_today: true } })) });
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'claimed');
  assert.equal(result.credit, 300);
  assert.equal(result.message, '签到成功，获得 300 额度');
});

test('offline or dead proxy surfaces as a readable failed outcome instead of raw host text', async t => {
  const probe = createServer((_req, res) => res.end('{}'));
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const dead = `http://127.0.0.1:${probe.address().port}`;
  await new Promise(resolve => probe.close(resolve));
  probe.closeAllConnections();
  const plugin = await Plugin({ client: { auth: { set: async () => {} } } }, { consoleBaseURL: dead });
  const getAuth = async () => ({ type: 'api', key: 'sk-test-only', metadata: { consoleToken: 'console-test-only' } });
  const result = await plugin.auth.checkin(getAuth);
  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /网络或 Magpie 代理不可达/);
  assert.match(result.message, /ECONNREFUSED/);
});

test('a dead provider proxy still reaches the console through the direct transport', async t => {
  const f = await fixture(t);
  const original = globalThis.fetch;
  const proxyFailure = () => {
    const cause = Object.assign(new Error('proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused'), { code: 'ECONNREFUSED' });
    throw new TypeError('fetch failed', { cause });
  };
  let proxied = 0;
  let direct = 0;
  globalThis.fetch = (..._args) => { proxied += 1; return proxyFailure(); };
  t.after(() => { globalThis.fetch = original; });
  const plugin = await Plugin({ client: { auth: { set: async () => {} } } }, {
    baseURL: f.root + '/proxy/v1', consoleBaseURL: f.root + '/console',
    directFetch: (...args) => { direct += 1; return original(...args); },
  });
  const result = await plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'claimed');
  assert.equal(result.message, '签到成功，获得 0.75 额度');
  assert.ok(proxied > 0 && direct > 0);
  assert.ok(f.calls.some(c => c.url.startsWith('/console/api/v1/user/checkin')));
});

test('unreachable console quota degrades to a readable window instead of failing the panel', async t => {
  const probe = createServer((_req, res) => res.end('{}'));
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const dead = `http://127.0.0.1:${probe.address().port}`;
  await new Promise(resolve => probe.close(resolve));
  probe.closeAllConnections();
  const plugin = await Plugin({ client: { auth: { set: async () => {} } } }, { consoleBaseURL: dead });
  const quota = await plugin.auth.usage(async () => ({ type: 'api', key: 'sk-test-only', metadata: { consoleToken: 'console-test-only' } }));
  assert.equal(quota.windows.length, 1);
  assert.match(quota.windows[0].display, /额度暂不可用/);
  assert.match(quota.windows[0].display, /ECONNREFUSED/);
});

test('expired console JWT refreshes once across concurrent hooks and persists the full account', async t => {
  const f = await fixture(t, {
    'POST /console/api/v1/auth/refresh': async (_req, res, call) => {
      assert.deepEqual(JSON.parse(call.body), { refresh_token: 'refresh-old' });
      await new Promise(resolve => setTimeout(resolve, 20));
      json(res, 200, envelope({ access_token: 'access-new', refresh_token: 'refresh-new', expires_in: 3600 }));
    },
  });
  f.setAuth({ type: 'api', key: 'sk-preserved', metadata: { consoleToken: jwt(1), refreshToken: 'refresh-old', email: 'kept@example.invalid' } });
  const [quota, checkin] = await Promise.all([f.plugin.auth.usage(f.getAuth), f.plugin.auth.checkin(f.getAuth)]);
  assert.equal(quota.balance, '1.25');
  assert.equal(checkin.outcome, 'claimed');
  assert.equal(f.calls.filter(c => c.url.includes('/auth/refresh')).length, 1);
  assert.equal((await f.getAuth()).key, 'sk-preserved');
  assert.equal((await f.getAuth()).metadata.email, 'kept@example.invalid');
  assert.equal((await f.getAuth()).metadata.refreshToken, 'refresh-new');
  assert.ok(f.saved.every(s => s.path.id === 'xingchiapi'));
  assert.ok(f.calls.filter(c => c.url.includes('/user/')).every(c => c.headers.authorization === 'Bearer access-new'));
});

test('401 renews a console token once and retries with the rotated credential', async t => {
  const f = await fixture(t, {
    'GET /console/api/v1/user/profile': (req, res) => req.headers.authorization === 'Bearer access-renewed'
      ? json(res, 200, envelope({ balance: 2 })) : json(res, 401, { code: 'UNAUTHORIZED' }),
    'POST /console/api/v1/auth/refresh': (_req, res) => json(res, 200, envelope({ access_token: 'access-renewed', refresh_token: 'refresh-rotated', expires_in: 600 })),
  });
  f.setAuth({ type: 'api', key: 'sk-stays', metadata: { consoleToken: 'expired-opaque', refreshToken: 'refresh-old' } });
  assert.equal((await f.plugin.auth.usage(f.getAuth)).balance, '2');
  assert.equal(f.calls.filter(c => c.url.endsWith('/user/profile')).length, 2);
  assert.equal((await f.getAuth()).key, 'sk-stays');
});

test('expired console login does not mark the independent inference key expired', async t => {
  const f = await fixture(t, { 'GET /console/api/v1/user/checkin?timezone=Asia%2FShanghai': (_req, res) => json(res, 401, { code: 'UNAUTHORIZED' }) });
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.signIn, undefined);
  assert.equal((await f.getAuth()).key, 'sk-test-only');
});

test('stream transport preserves SSE, gets current account key, and drops incoming cookies', async t => {
  const f = await fixture(t, {
    'POST /proxy/v1/messages': (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-upstream': 'kept' });
      res.write('data: {"delta":"first"}\n\n');
      setTimeout(() => res.end('data: [DONE]\n\n'), 20);
    },
  });
  const transport = await f.plugin.auth.loader(f.getAuth);
  f.setAuth({ type: 'api', key: 'sk-current', metadata: { consoleToken: 'never-forward-this' } });
  const response = await transport.fetch(f.root + '/proxy/v1/messages', { method: 'POST', headers: { 'x-api-key': 'stale', cookie: 'session=drop' }, body: '{"stream":true}' });
  assert.equal(response.headers.get('x-upstream'), 'kept');
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.match(await response.text(), /first.*\n\ndata: \[DONE\]/s);
  assert.equal(f.calls[0].headers.authorization, 'Bearer sk-current');
  assert.equal(f.calls[0].headers['x-api-key'], 'sk-current');
  assert.equal(f.calls[0].headers.cookie, undefined);
  assert.ok(!JSON.stringify(f.calls[0]).includes('never-forward-this'));
});

test('stream transport leaves 429 status and Retry-After intact', async t => {
  const f = await fixture(t, { 'POST /proxy/v1/responses': (_req, res) => {
    res.writeHead(429, { 'retry-after': '30' }); res.end('{"error":"rate limit"}');
  } });
  const transport = await f.plugin.auth.loader(f.getAuth);
  const response = await transport.fetch(f.root + '/proxy/v1/responses', { method: 'POST', body: '{}' });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '30');
});

test('transport blocks target changes and propagates abort', async t => {
  const f = await fixture(t);
  const transport = await f.plugin.auth.loader(f.getAuth);
  await assert.rejects(transport.fetch('https://example.invalid/v1/chat/completions'), /baseURL/);
  await assert.rejects(transport.fetch(f.root + '/elsewhere'), /baseURL/);
  const ac = new AbortController(); ac.abort();
  await assert.rejects(transport.fetch(f.root + '/proxy/v1/chat/completions', { method: 'POST', body: '{}', signal: ac.signal }), { name: 'AbortError' });
  assert.equal(f.calls.length, 0);
});
