// Optional integration against the unmodified official Magpie Bun plugin host.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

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
    plugins: [{ spec: 'magpie-xingchiapi', target: directory }] });
  assert.equal(init.plugins.length, 1);
  assert.equal(init.plugins[0].error, undefined, JSON.stringify(init));
  const prompt = await rpc('prompt', { provider: 'xingchiapi', method: 1 });
  assert.equal(prompt.prompt.key, 'apiKey');
  assert.equal(prompt.prompt.type, 'password');
  await rpc('apiKey', { provider: 'xingchiapi', method: 0, key: 'sk-host-smoke-only' });
  const loaded = await rpc('load', { provider: 'xingchiapi' });
  assert.ok(loaded);
  const result = await rpc('checkin', { provider: 'xingchiapi' });
  assert.equal(result.outcome, 'ineligible');
  console.log('PASS: official Magpie host loads plugin, reads password prompts, saves account, loads transport and invokes checkin');
} finally {
  clearTimeout(deadline);
  lines.close(); child.stdin.end(); child.kill();
  await new Promise(resolve => { if (child.exitCode !== null) resolve(); else child.once('exit', resolve); });
  await rm(temp, { recursive: true, force: true });
}
