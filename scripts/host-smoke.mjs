// Optional integration against the unmodified official Magpie Bun plugin host.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

let browserFixture;
let options;
if (process.env.MAGPIE_BROWSER_SMOKE === '1') {
  browserFixture = createServer((req, res) => {
    if (req.url === '/login') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<!doctype html><title>Magpie browser login test</title><p>插件网页登录本地测试，自动完成后窗口将关闭。</p><script>localStorage.setItem("auth_token","console-fixture-only");localStorage.setItem("refresh_token","refresh-fixture-only");localStorage.setItem("token_expires_at",String(Date.now()+3600000));</script>');
      return;
    }
    res.setHeader('content-type', 'application/json');
    const data = req.url.startsWith('/api/v1/keys?') ? { items: [{ id: 8, key: 'sk-browser-fixture-only', status: 'active' }], pages: 1 }
      : req.url === '/api/v1/user/profile' ? { id: 8, email: 'browser-fixture@example.invalid', balance: 1 }
      : req.url === '/v1/models' ? [{ id: 'fixture-model' }]
      : req.url.startsWith('/api/v1/user/checkin') ? { enabled: true, claimed_today: true }
      : null;
    if (data === null) res.statusCode = 404;
    res.end(JSON.stringify({ code: data === null ? 1 : 0, data }));
  });
  await new Promise(resolve => browserFixture.listen(0, '127.0.0.1', resolve));
  const root = 'http://127.0.0.1:' + browserFixture.address().port;
  options = { consoleBaseURL: root, baseURL: root + '/v1' };
}

if (!process.env.MAGPIE_HOST_JS) throw new Error('Set MAGPIE_HOST_JS to the official internal/plugin/host.js');
const directory = fileURLToPath(new URL('../', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'xingchi-host-'));
const child = spawn(process.env.BUN_BIN || 'bun', [resolve(process.env.MAGPIE_HOST_JS)], { stdio: ['pipe', 'pipe', 'inherit'] });
let serial = 0;
const pending = new Map();
const lines = createInterface({ input: child.stdout });
lines.on('line', line => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  const call = pending.get(msg.id);
  if (!call) return;
  pending.delete(msg.id);
  if (msg.error) call.reject(new Error(msg.error.message)); else call.resolve(msg.result);
});
child.on('error', error => { for (const p of pending.values()) p.reject(error); pending.clear(); });
const deadline = setTimeout(() => { child.kill(); for (const p of pending.values()) p.reject(new Error('Host smoke test timed out')); }, 20000);
async function rpc(method, params = {}) {
  const id = ++serial;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
}
try {
  const init = await rpc('init', { authPath: join(temp, 'auth.json'), directory: temp,
    plugins: [{ spec: 'magpie-xingchiapi', target: directory, ...(options ? { options } : {}) }] });
  assert.equal(init.plugins.length, 1);
  assert.equal(init.plugins[0].error, undefined, JSON.stringify(init));
  const prompt = await rpc('prompt', { provider: 'xingchiapi', method: 2 });
  assert.equal(prompt.prompt.key, 'apiKey');
  assert.equal(prompt.prompt.type, 'password');
  await rpc('apiKey', { provider: 'xingchiapi', method: 1, key: 'sk-host-smoke-only' });
  const loaded = await rpc('load', { provider: 'xingchiapi' });
  assert.ok(loaded);
  const result = await rpc('checkin', { provider: 'xingchiapi' });
  assert.equal(result.outcome, 'ineligible');
  console.log('PASS: official Magpie host loads plugin, reads password prompts, saves account, loads transport and invokes checkin');
  if (browserFixture) {
    const login = await rpc('authorize', { provider: 'xingchiapi', method: 0 });
    assert.equal(login.ok, true);
    assert.equal(login.opened, true);
    assert.equal(login.method, 'auto');
    const completed = await rpc('callback', { session: login.session });
    assert.equal(completed.ok, true);
    const result = await rpc('checkin', { provider: 'xingchiapi', account: completed.account });
    assert.equal(result.outcome, 'done');
    console.log('PASS: real Edge/Chrome window -> official host OAuth callback -> saved console session -> checkin hook');
  }
} finally {
  clearTimeout(deadline);
  lines.close(); child.stdin.end(); child.kill();
  await new Promise(resolve => { if (child.exitCode !== null) resolve(); else child.once('exit', resolve); });
  await rm(temp, { recursive: true, force: true });
  if (browserFixture) await new Promise(resolve => { browserFixture.close(resolve); browserFixture.closeAllConnections(); });
}
