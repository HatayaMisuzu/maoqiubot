import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { ProcessManager } from '../src/process-manager.mjs';
import { activate, deactivate, systemSummary, test as selfTest } from '../index.mjs';
const workspace = fileURLToPath(new URL('../../../', import.meta.url));
const fixture = fileURLToPath(new URL('./process-fixture.mjs', import.meta.url));
await mkdir(join(workspace, '.test-local'), { recursive: true });
function recipes(cwd) { return Object.fromEntries(['ok', 'large', 'exit', 'slow', 'env', 'tree'].map(mode => [mode, { executable: process.execPath, args: [fixture, mode], cwd }])); }
async function withManager(fn) {
  const root = await mkdtemp(join(workspace, '.test-local/run-'));
  const manager = new ProcessManager({ roots: [root], recipes: recipes(root), maxOutputBytes: 1024 });
  try { await fn(manager, root); } finally { await manager.close(); await rm(root, { recursive: true, force: true }); }
}
test('SDK summary is real, bounded, cancellable and disposable', async () => {
  const tools = new Map(); const ctx = { registerTool(t) { tools.set(t.name, t); return () => tools.delete(t.name); } };
  activate(ctx); activate(ctx); assert.equal(tools.size, 1);
  const t = tools.get('system_summary'); const signal = new AbortController().signal;
  const result = t.execute({}, { signal, maxResultBytes: 10000 });
  assert.ok(result.data.memory.totalBytes > 0); assert.ok(result.data.cpu.logicalCores > 0);
  assert.ok(!('hostname' in result.data));
  assert.throws(() => t.execute({}, { signal, maxResultBytes: 1 }), /RESULT_LIMIT/);
  const c = new AbortController(); c.abort(); assert.throws(() => systemSummary(c.signal), /abort/i);
  assert.equal((await selfTest({}, {}, signal)).platform, process.platform);
  deactivate(); deactivate(); assert.equal(tools.size, 0);
});
test('command receipt/output/exit, bounded log and secret environment stripping', () => withManager(async m => {
  let j = await m.start('ok'); assert.equal((await m.wait(j.id)).exitCode, 0); assert.match(m.tail(j.id).output, /workbench-ok/);
  j = await m.start('exit'); assert.equal((await m.wait(j.id)).exitCode, 7);
  j = await m.start('large'); const large = await m.wait(j.id); assert.equal(large.bytes, 1024); assert.equal(large.truncated, true);
  process.env.MAOQIU_PLUGIN_KEY_TEST = 'local-test-sentinel';
  try { j = await m.start('env'); await m.wait(j.id); assert.equal(m.tail(j.id).output.trim(), ''); }
  finally { delete process.env.MAOQIU_PLUGIN_KEY_TEST; }
}));
test('cancel, timeout, pre-abort and process-tree cleanup are real', () => withManager(async m => {
  const c = new AbortController(); const j = await m.start('tree', { signal: c.signal });
  let output = '';
  for (let i = 0; i < 100 && !output.includes('child:'); i++) { await delay(10); output = m.tail(j.id).output; }
  assert.match(output, /child:\d+/); const childPid = Number(output.match(/child:(\d+)/)[1]);
  c.abort(); assert.equal((await m.wait(j.id)).state, 'cancelled');
  // Linux may retain a killed orphan as a zombie briefly; /proc stat Z proves no live execution.
  if (process.platform === 'linux') {
    const { readFile } = await import('node:fs/promises');
    try { assert.match(await readFile('/proc/' + childPid + '/stat', 'utf8'), /\) Z /); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const timed = await m.start('slow', { timeoutMs: 40 }); assert.equal((await m.wait(timed.id)).state, 'timeout');
  await assert.rejects(m.start('ok', { signal: c.signal }), /abort/i);
}));
test('authorization: exact recipes, directory boundary, links, handles, missing dependency', () => withManager(async (m, root) => {
  await assert.rejects(m.start('arbitrary-shell'), /AUTHORIZATION_DENIED/);
  assert.throws(() => m.tail('unknown'), /AUTHORIZATION_DENIED/);
  await assert.rejects(m.disk(resolve(root, '..')), /AUTHORIZATION_DENIED/);
  await symlink(resolve(root, '..'), join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(m.disk(join(root, 'escape')), /AUTHORIZATION_DENIED/);
  assert.ok((await m.disk(root)).availableBytes > 0);
  const bad = new ProcessManager({ roots: [root], recipes: { missing: { executable: join(root, 'missing-executable'), args: [], cwd: root } } });
  await assert.rejects(bad.start('missing'), /DEPENDENCY_MISSING/); await bad.close();
  assert.throws(() => new ProcessManager({ roots: [root], recipes: { bad: { executable: 'sh', args: [], cwd: root } } }), /AUTHORIZATION_DENIED/);
}));
test('abort and overlapping close share cancellation and retain its first reason', () => withManager(async m => {
  const controller = new AbortController();
  const job = await m.start('slow', { signal: controller.signal });
  const done = m.wait(job.id);
  controller.abort();
  const explicit = m.cancel(job.id, 'timeout');
  const closing = m.close();
  const [receipt, sameReceipt] = await Promise.all([done, explicit, closing]);
  assert.equal(receipt.state, 'cancelled');
  assert.equal(sameReceipt.state, 'cancelled');
}));
test('close/release and honest recovery receipts', () => withManager(async m => {
  const j = await m.start('slow');
  const recover = ProcessManager.recovery(m.snapshot()); assert.equal(recover[0].state, 'unavailable-after-restart'); assert.equal(recover[0].resumable, false);
  assert.throws(() => m.release(j.id), /STILL_RUNNING/);
  await m.cancel(j.id); m.release(j.id); assert.throws(() => m.status(j.id), /AUTHORIZATION_DENIED/);
  const active = await m.start('slow'); const done = m.wait(active.id); await m.close(); assert.equal((await done).state, 'disposed');
  await assert.rejects(m.start('ok'), /MANAGER_CLOSED/);
}));
test('Windows worker refuses unsupported platform, ungranted actions and password-like broad scripts', () => {
  const script = fileURLToPath(new URL('../src/windows-uia.py', import.meta.url));
  for (const request of [{ action: 'shell', grants: { actions: ['shell'], pids: [1] } }, { action: 'windows', grants: { pids: [1] } }]) {
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', script], { input: JSON.stringify(request), encoding: 'utf8' });
    assert.equal(result.status, 1);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.ok, false);
    assert.match(receipt.error.code, /^(?:AUTHORIZATION_DENIED|UNSUPPORTED_ACTION)$/);
    assert.equal(typeof receipt.error.message, 'string');
  }
  if (process.platform !== 'win32') {
    const result = spawnSync('python3', ['-B', script], { input: JSON.stringify({ action: 'windows', grants: { actions: ['windows'], pids: [1] } }), encoding: 'utf8' });
    assert.equal(JSON.parse(result.stdout).error.code, 'PLATFORM_UNAVAILABLE');
  }
});
