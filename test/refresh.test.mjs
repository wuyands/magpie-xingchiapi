import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate as tick } from 'node:timers/promises';
import { consoleClient, settings } from '../src/client.mjs';
const ok = data => Response.json({ code: 0, data });
const initial = key => ({ type: 'api', key, metadata: { consoleToken: 'old-token', refreshToken: 'old-refresh', expiresAt: 1 } });
const renewed = { access_token: 'new-token', refresh_token: 'new-refresh', expires_in: 3600 };
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

test('refresh lock remains held until the full account is persisted', async t => {
  let auth = initial('sk-A');
  let refreshCalls = 0;
  let saveCalls = 0;
  const saving = deferred(), release = deferred();
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/auth/refresh')) { refreshCalls++; return ok(renewed); }
    return ok({ balance: 3 });
  });
  const client = consoleClient({ client: { auth: { set: async ({ body }) => {
    saveCalls++; saving.resolve(); await release.promise; auth = body;
  } } } }, settings());
  const getAuth = async () => auth;
  const first = client.request(getAuth, '/user/profile');
  await saving.promise;
  const second = client.request(getAuth, '/user/profile');
  await tick();
  assert.equal(refreshCalls, 1);
  assert.equal(saveCalls, 1);
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(auth.key, 'sk-A');
  assert.equal(auth.metadata.refreshToken, 'new-refresh');
});

test('cancelling quota does not abort a refresh needed by checkin', async t => {
  let auth = initial('sk-A');
  const begun = deferred(), response = deferred();
  let refreshCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/auth/refresh')) {
      refreshCalls++; begun.resolve();
      assert.equal(init.signal.aborted, false);
      await response.promise;
      assert.equal(init.signal.aborted, false);
      return ok(renewed);
    }
    return ok({ enabled: true, claimed_today: true });
  });
  const client = consoleClient({ client: { auth: { set: async ({ body }) => { auth = body; } } } }, settings());
  const ac = new AbortController();
  const first = client.request(async () => auth, '/user/profile', { signal: ac.signal });
  const cancelled = assert.rejects(first, /quota-cancelled/);
  await begun.promise;
  const second = client.request(async () => auth, '/user/checkin');
  ac.abort(new Error('quota-cancelled'));
  await cancelled;
  response.resolve();
  assert.equal((await second).claimed_today, true);
  assert.equal(refreshCalls, 1);
});

test('shared console session rotates once but saves each Magpie account independently', async t => {
  const scope = new AsyncLocalStorage();
  const accounts = new Map([['A', initial('sk-A')], ['B', initial('sk-B')]]);
  let refreshCalls = 0;
  const saves = [];
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/auth/refresh')) { refreshCalls++; return ok(renewed); }
    return ok({ balance: 4 });
  });
  const client = consoleClient({ magpie: { account: () => scope.getStore() }, client: { auth: { set: async ({ body }) => {
    const account = scope.getStore(); saves.push([account, body.key]); accounts.set(account, body);
  } } } }, settings());
  const read = () => client.request(async () => accounts.get(scope.getStore()), '/user/profile');
  await scope.run('A', read);
  await scope.run('B', read);
  assert.equal(refreshCalls, 1);
  assert.deepEqual(saves, [['A', 'sk-A'], ['B', 'sk-B']]);
  assert.equal(accounts.get('A').key, 'sk-A');
  assert.equal(accounts.get('B').key, 'sk-B');
});
