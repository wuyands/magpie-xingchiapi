import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import Plugin from '../index.mjs';
import { settings } from '../src/client.mjs';
import { browserLogin, usableKeys, findBrowser, CDP } from '../src/browser-login.mjs';

async function fixture(t, { keys = [{ id: 1, key: 'sk-auto', status: 'active' }], pages, modelStatus = 200, profileStatus = 200 } = {}) {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push({ url: req.url, authorization: req.headers.authorization, method: req.method });
    res.setHeader('content-type', 'application/json');
    let data;
    if (req.url.endsWith('/user/profile')) { res.statusCode = typeof profileStatus === 'function' ? profileStatus(req) : profileStatus; data = { id: 12, email: 'browser@example.invalid' }; }
    else if (req.url.includes('/keys?')) {
      const page = Number(new URL(req.url, 'http://localhost').searchParams.get('page'));
      const rows = pages ? pages[page - 1] || [] : keys;
      data = { items: rows, total: rows.length, pages: pages?.length || 1 };
    }
    else if (req.url.endsWith('/models')) { res.statusCode = typeof modelStatus === 'function' ? modelStatus(req) : modelStatus; return res.end(JSON.stringify({ data: [{ id: 'test-model' }] })); }
    else if (req.url.endsWith('/auth/refresh')) { res.statusCode = 401; data = { code: 'UNAUTHORIZED' }; }
    else { res.statusCode = 404; data = {}; }
    res.end(JSON.stringify({ code: res.statusCode >= 400 ? 'UNAUTHORIZED' : 0, data }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const root = 'http://127.0.0.1:' + server.address().port;
  let disposed = 0, shown = 0;
  const browser = {
    async credentials() { return { consoleToken: 'console-auto', refreshToken: 'refresh-auto', expiresAt: Date.now() + 3600000, targetId: 'owned-page' }; },
    async showKeys(id) { assert.equal(id, 'owned-page'); shown++; },
    async dispose() { disposed++; },
  };
  const opts = settings({ consoleBaseURL: root + '/console', baseURL: root + '/proxy/v1' });
  return { browser, opts, calls, keys, get disposed() { return disposed; }, get shown() { return shown; } };
}

test('preferred login is browser OAuth with automatic callback, fallback imports stay masked', async () => {
  const plugin = await Plugin();
  assert.equal(plugin.auth.methods[0].type, 'oauth');
  assert.equal(plugin.auth.methods[0].prompts, undefined);
  assert.ok(plugin.auth.methods[2].prompts.every(p => p.type === 'password'));
  assert.throws(() => settings({ loginTimeoutMs: 1 }));
  assert.throws(() => settings({ browserPath: '' }));
});

test('web login automatically receives console credentials and validates an existing API key', async t => {
  const f = await fixture(t);
  const session = await browserLogin(f.opts, { launch: async () => f.browser });
  assert.equal(session.opened, true);
  assert.equal(session.method, 'auto');
  assert.equal(session.url, f.opts.consoleBaseURL + '/login');
  const result = await session.callback();
  assert.equal(result.type, 'success');
  assert.equal(result.key, 'sk-auto');
  assert.equal(result.metadata.consoleToken, 'console-auto');
  assert.equal(result.metadata.refreshToken, 'refresh-auto');
  assert.equal(result.metadata.email, 'browser@example.invalid');
  assert.equal(result.metadata.apiKeyId, '1');
  assert.equal(f.disposed, 1);
  assert.ok(f.calls.filter(c => !c.url.endsWith('/models')).every(c => c.authorization === 'Bearer console-auto'));
  assert.equal(f.calls.at(-1).authorization, 'Bearer sk-auto');
  assert.equal((await session.callback()).type, 'failed');
});

test('key filtering excludes disabled, expired, masked and malformed rows', () => {
  assert.deepEqual(usableKeys({ items: [
    { key: 'ok', status: 'active' }, { key: 'missing-status' }, { key: 'bad', status: 'inactive' },
    { key: 'quota-exhausted', status: 'quota_exhausted' }, { key: 'expired-status', status: 'expired' },
    { key: 'expired', status: 'active', expires_at: '2000-01-01' },
    { key: 'future-ms', status: 'active', expires_at: Date.now() + 60_000 },
    { key: 'sk-***', status: 'active' }, { key: 'sk-…', status: 'active' },
    { key: 'invalid-date', status: 'active', expires_at: 'garbage' }, null,
  ] }).map(k => k.key), ['ok', 'future-ms']);
  assert.throws(() => usableKeys({ keys: [] }), /items/);
});

test('empty keys opens the key page, waits for user creation and only performs GETs', async t => {
  const f = await fixture(t, { keys: [] });
  f.browser.showKeys = async id => { assert.equal(id, 'owned-page'); f.keys.push({ key: 'sk-new', status: 'active' }); };
  const session = await browserLogin(f.opts, { launch: async () => f.browser });
  assert.equal((await session.callback()).key, 'sk-new');
  assert.ok(f.calls.every(c => c.method === 'GET'));
  assert.equal(f.disposed, 1);
});

test('callback cancellation closes browser and leaves no credentials result', async t => {
  const f = await fixture(t);
  f.browser.credentials = async () => null;
  const controller = new AbortController();
  const session = await browserLogin(f.opts, { launch: async () => f.browser });
  const waiting = session.callback(undefined, { signal: controller.signal });
  controller.abort(new DOMException('cancelled', 'AbortError'));
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(f.disposed, 1);
  assert.equal(f.calls.length, 0);
});

test('bad console authentication waits for webpage renewal and cancels without persistence', async t => {
  const f = await fixture(t, { profileStatus: 401 });
  const controller = new AbortController();
  const session = await browserLogin(f.opts, { launch: async () => f.browser });
  const pending = session.callback(undefined, { signal: controller.signal });
  const timer = setTimeout(() => controller.abort(), 100);
  try { await assert.rejects(pending, { name: 'AbortError' }); }
  finally { clearTimeout(timer); }
  assert.equal(f.disposed, 1);
  assert.ok(f.calls.every(c => c.method === 'GET'));
});

test('webpage rotates credentials during login; plugin never spends the refresh token', async t => {
  const f = await fixture(t, { profileStatus: req => req.headers.authorization === 'Bearer console-rotated' ? 200 : 401 });
  let captures = 0;
  f.browser.credentials = async () => ++captures === 1
    ? { consoleToken: 'console-expired', refreshToken: 'refresh-old', expiresAt: 1 }
    : { consoleToken: 'console-rotated', refreshToken: 'refresh-rotated', expiresAt: Date.now() + 3600000 };
  const session = await browserLogin(f.opts, { launch: async () => f.browser });
  const result = await session.callback();
  assert.equal(result.metadata.consoleToken, 'console-rotated');
  assert.equal(result.metadata.refreshToken, 'refresh-rotated');
  assert.ok(f.calls.every(c => c.method === 'GET'));
  assert.equal(f.calls.some(c => c.url.includes('/auth/refresh')), false);
});

test('tries subsequent pages and skips keys rejected by inference authentication', async t => {
  const f = await fixture(t, {
    pages: [[{ key: 'sk-rejected', status: 'active' }], [{ key: 'sk-page-two', status: 'active' }]],
    modelStatus: req => req.headers.authorization === 'Bearer sk-rejected' ? 403 : 200,
  });
  const session = await browserLogin(f.opts, { launch: async () => f.browser });
  assert.equal((await session.callback()).key, 'sk-page-two');
  assert.ok(f.calls.some(c => c.url.includes('page=2')));
});

test('revalidates the browser session if tokens change during inference validation', async t => {
  const f = await fixture(t);
  let reads = 0;
  f.browser.credentials = async () => ({ consoleToken: ++reads === 1 ? 'before-validation' : 'after-validation', refreshToken: reads === 1 ? 'refresh-old' : 'refresh-current', expiresAt: Date.now() + 3600000 });
  const session = await browserLogin(f.opts, { launch: async () => f.browser });
  const result = await session.callback();
  assert.equal(result.metadata.consoleToken, 'after-validation');
  assert.equal(result.metadata.refreshToken, 'refresh-current');
  assert.equal(f.calls.filter(c => c.url.endsWith('/user/profile')).length, 2);
  assert.equal(f.disposed, 1);
});

test('browser errors and overall timeout release the login window', async t => {
  const f = await fixture(t);
  f.browser.credentials = async () => { throw new Error('登录窗口已关闭'); };
  let session = await browserLogin(f.opts, { launch: async () => f.browser });
  await assert.rejects(session.callback(), /窗口已关闭/);
  assert.equal(f.disposed, 1);
  f.browser.credentials = async () => null;
  session = await browserLogin({ ...f.opts, loginTimeoutMs: 20 }, { launch: async () => f.browser });
  await assert.rejects(session.callback(), /Abort|超时/);
  assert.equal(f.disposed, 2);
});

test('explicit browser path is validated without shell commands', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'xingchi-path-test-'));
  try {
    await assert.rejects(findBrowser(join(folder, 'missing-browser')), /browserPath/);
    assert.equal(await findBrowser(process.execPath), process.execPath);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test('CDP correlates replies and rejects pending requests on disconnect without remote error data', async () => {
  class FakeSocket extends EventTarget {
    readyState = WebSocket.OPEN;
    sent = [];
    send(text) { this.sent.push(JSON.parse(text)); }
    close() { this.dispatchEvent(new Event('close')); }
    reply(value) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })); }
  }
  const socket = new FakeSocket();
  const cdp = new CDP(socket);
  const first = cdp.call('Target.getTargets');
  socket.reply({ id: socket.sent[0].id, result: { targetInfos: [] } });
  assert.deepEqual(await first, { targetInfos: [] });
  const failed = cdp.call('Runtime.evaluate');
  socket.reply({ id: socket.sent[1].id, error: { message: 'secret-should-not-appear' } });
  await assert.rejects(failed, error => !error.message.includes('secret-should-not-appear'));
  const pending = cdp.call('Target.getTargets');
  cdp.close();
  await assert.rejects(pending, /窗口已关闭/);
  await assert.rejects(CDP.connect('ws://example.invalid/devtools/browser/id'), /本机/);
});
