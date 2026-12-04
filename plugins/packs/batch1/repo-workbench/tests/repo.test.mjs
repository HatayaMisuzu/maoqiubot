import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { GitWorkbench } from '../src/git-backend.mjs';
import { GitHubAdapter } from '../src/github-api.mjs';
import { activate, deactivate, summarizeDiff } from '../index.mjs';
const workspace = fileURLToPath(new URL('../../../', import.meta.url));
await mkdir(join(workspace, '.test-repo'), { recursive: true });
const rawGit = (cwd, args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  assert.equal(r.status, 0, r.stderr); return r.stdout;
};
async function fixture(fn) {
  const root = await mkdtemp(join(workspace, '.test-repo/run-'));
  const repo = join(root, 'app'), remote = join(root, 'remote.git'); await mkdir(repo);
  rawGit(repo, ['init', '--initial-branch=main']); rawGit(root, ['init', '--bare', '--initial-branch=main', remote]);
  const git = new GitWorkbench({ root, repositories: [repo], localRemotes: [remote] });
  try { await fn({ root, repo, remote, git }); } finally { await git.close(); await rm(root, { recursive: true, force: true }); }
}
test('SDK pure diff summary, binary/unified markers, lifecycle and limits', () => {
  const patch = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\ndiff --git a/z b/z\nBinary files a/z and b/z differ\n';
  const result = summarizeDiff(patch); assert.equal(result.fileCount, 2); assert.equal(result.additions, 1); assert.equal(result.deletions, 1); assert.equal(result.files[1].binary, true);
  const tools = new Map(), ctx = { registerTool(t) { tools.set(t.name, t); return () => tools.delete(t.name); } };
  activate(ctx); activate(ctx); assert.equal(tools.size, 1);
  assert.throws(() => tools.get('diff_summary').execute({ patch }, { signal: new AbortController().signal, maxResultBytes: 1 }), /RESULT_LIMIT/);
  const c = new AbortController(); c.abort(); assert.throws(() => summarizeDiff(patch, c.signal), /abort/i);
  assert.throws(() => summarizeDiff('中'.repeat(100000)), /INVALID_DIFF/);
  const headerLikeContent = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n--- source-line\n+++ source-line\n';
  assert.equal(summarizeDiff(headerLikeContent).additions, 1);
  assert.equal(summarizeDiff(headerLikeContent).deletions, 1);
  deactivate(); deactivate(); assert.equal(tools.size, 0);
});
test('real Git status/diff/stage/commit/log/branch/local push/clone/fetch/worktrees', () => fixture(async ({ root, repo, remote, git }) => {
  await writeFile(join(repo, 'notes.txt'), 'one\n'); assert.match((await git.status(repo)).stdout, /\?\? notes.txt/);
  await git.stage(repo, ['notes.txt'], { confirmed: true }); await git.commit(repo, 'initial', { confirmed: true });
  await writeFile(join(repo, 'notes.txt'), 'two\n'); const diff = await git.diff(repo); assert.match(diff.stdout, /-one\n\+two/);
  await git.stage(repo, ['notes.txt'], { confirmed: true }); assert.match((await git.diff(repo, { staged: true })).stdout, /two/);
  await git.commit(repo, 'update', { confirmed: true }); assert.match((await git.log(repo)).stdout, /update/);
  await git.createBranch(repo, 'review', { confirmed: true }); assert.match((await git.branches(repo)).stdout, /review/);
  assert.equal((await git.push(repo, remote, 'main', { confirmed: true })).exitCode, 0);
  assert.equal(rawGit(root, ['--git-dir=' + remote, 'show', 'main:notes.txt']), 'two\n');
  const clone = join(root, 'cloned'); await git.clone(remote, clone, { confirmed: true }); assert.equal(await readFile(join(clone, 'notes.txt'), 'utf8'), 'two\n');
  assert.equal((await git.remotes(clone))[0].url, remote);
  assert.equal((await git.fetch(clone, remote, { confirmed: true })).exitCode, 0);
  const wt = join(root, 'review-worktree'); await git.addWorktree(repo, wt, 'worktree-review', { confirmed: true });
  assert.equal(await readFile(join(wt, 'notes.txt'), 'utf8'), 'two\n');
  await writeFile(join(wt, 'notes.txt'), 'dirty\n'); await assert.rejects(git.removeWorktree(wt, { confirmed: true }), /GIT_FAILED/);
  assert.equal(await readFile(join(wt, 'notes.txt'), 'utf8'), 'dirty\n');
  await writeFile(join(wt, 'notes.txt'), 'two\n'); await git.removeWorktree(wt, { confirmed: true });
  await assert.rejects(git.status(wt), /ENOENT/);
}));
test('Git refuses unconfirmed writes, traversal, network remote, unsafe refs/config/hooks and links', () => fixture(async ({ root, repo, remote, git }) => {
  await writeFile(join(repo, 'a.txt'), 'a');
  await assert.rejects(git.stage(repo, ['a.txt']), /AUTHORIZATION_DENIED/);
  await assert.rejects(git.stage(repo, ['../remote.git/config'], { confirmed: true }), /AUTHORIZATION_DENIED/);
  await assert.rejects(git.push(repo, 'https://github.com/owner/repo.git', 'main', { confirmed: true }), /AUTHORIZATION_DENIED/);
  await assert.rejects(git.createBranch(repo, '--force', { confirmed: true }), /AUTHORIZATION_DENIED/);
  await assert.rejects(git.status(root), /AUTHORIZATION_DENIED/);
  const outside = resolve(root, '..'); await symlink(outside, join(repo, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(git.stage(repo, ['escape'], { confirmed: true }), /AUTHORIZATION_DENIED/);
  rawGit(repo, ['remote', 'add', 'secret-url', 'https://user:NOT-A-REAL-TOKEN@example.invalid/repo']);
  assert.equal((await git.remotes(repo))[0].url, '[not-authorized-or-network-remote]');
  const originalConfig = await readFile(join(repo, '.git/config'), 'utf8');
  rawGit(repo, ['config', 'filter.example.clean', 'echo unsafe']);
  await assert.rejects(git.status(repo), /执行\/网络配置/);
  // Restore our fixture directly: this environment's hardened Git sanitizes unsafe config before a second CLI invocation.
  await writeFile(join(repo, '.git/config'), originalConfig);
  await writeFile(join(repo, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 1\n');
  await assert.rejects(git.stage(repo, ['a.txt'], { confirmed: true }), /存在仓库 hooks/);
  await assert.rejects(git.clone(remote, repo, { confirmed: true }), /目标已经存在/);
}));
test('Git real dependency missing, result cap, cancellation and dispose', () => fixture(async ({ root, repo, git }) => {
  const missing = new GitWorkbench({ root, repositories: [repo], gitExecutable: join(root, 'missing-git') });
  await assert.rejects(missing.status(repo), /DEPENDENCY_MISSING/); await missing.close();
  const c = new AbortController(); c.abort(); await assert.rejects(git.status(repo, { signal: c.signal }), /abort/i);
  await writeFile(join(repo, 'a.txt'), 'initial\n'); await git.stage(repo, ['a.txt'], { confirmed: true }); await git.commit(repo, 'initial', { confirmed: true });
  await writeFile(join(repo, 'a.txt'), 'x'.repeat(300000)); await assert.rejects(git.diff(repo, { maxBytes: 10000 }), /RESULT_LIMIT/);
  const live = new AbortController(); const pending = git.status(repo, { signal: live.signal }); setTimeout(() => live.abort(), 1); await assert.rejects(pending, /abort/i);
  await git.close(); await assert.rejects(git.status(repo), /BACKEND_CLOSED/);
}));
test('Git close aborts an active CLI and its process group', t => fixture(async ({ root, repo }) => {
  if (process.platform === 'win32') { t.skip('Windows process-tree termination is not exercised on this Linux host'); return; }
  const marker = join(root, 'slow-git-started'), executable = join(root, 'slow-git');
  await writeFile(executable, `#!/usr/bin/node\nconst fs = require('node:fs');\nconst { spawn } = require('node:child_process');\nfs.writeFileSync(${JSON.stringify(marker)}, 'started');\nspawn('sleep', ['30'], { stdio: 'ignore' });\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  const git = new GitWorkbench({ root, repositories: [repo], gitExecutable: executable });
  const pending = git.status(repo);
  let started = false;
  for (let i = 0; i < 100; i++) {
    try { await access(marker); started = true; break; } catch { await new Promise(resolveDone => setTimeout(resolveDone, 10)); }
  }
  assert.equal(started, true, 'custom Git fixture should start before close');
  const at = Date.now();
  const rejected = assert.rejects(pending, /abort/i);
  await git.close();
  await rejected;
  assert.ok(Date.now() - at < 3000, 'close should reap the active process group promptly');
}));
async function httpFixture(fn) {
  const requests = [], sockets = new Set();
  const server = createServer((req, res) => {
    const body = []; req.on('data', b => body.push(b)); req.on('end', () => {
      requests.push({ method: req.method, path: req.url, body: Buffer.concat(body).toString() });
      if (req.url.includes('/releases')) { setTimeout(() => { if (!res.destroyed) res.end('[]'); }, 200); return; }
      if (req.url.includes('/actions/runs')) { res.end(JSON.stringify({ workflow_runs: [], total_count: 0 })); return; }
      res.writeHead(req.method === 'POST' ? 201 : 200, { 'content-type': 'application/json', 'x-github-request-id': 'isolated-test' });
      res.end(JSON.stringify({ number: 1, echo: 'fixture-credential-sentinel', received: body.length ? JSON.parse(Buffer.concat(body)) : null }));
    });
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolveDone => server.listen(0, '127.0.0.1', resolveDone));
  const api = new GitHubAdapter({ repositories: ['example/test'], tokenProvider: () => 'fixture-credential-sentinel', testOrigin: 'http://127.0.0.1:' + server.address().port });
  try { await fn(api, requests); } finally { api.close(); for (const socket of sockets) socket.destroy(); await new Promise(resolveDone => server.close(resolveDone)); }
}
test('GitHub API protocol over real loopback HTTP: PR/Issue/CI, confirmation and token redaction', () => httpFixture(async (api, requests) => {
  assert.equal((await api.issues('example/test')).data.echo, '[redacted]');
  const receipt = await api.createIssue('example/test', { title: 'fixture', body: 'body', confirmed: true }); assert.equal(receipt.status, 201);
  await api.updateIssue('example/test', 1, { state: 'closed', confirmed: true });
  await api.pulls('example/test'); await api.createPull('example/test', { title: 'draft', head: 'feature', base: 'main', confirmed: true });
  await api.updatePull('example/test', 1, { title: 'updated', confirmed: true });
  assert.equal((await api.runs('example/test')).data.total_count, 0); await api.jobs('example/test', 1);
  assert.ok(requests.some(r => r.method === 'POST' && r.path === '/repos/example/test/pulls' && JSON.parse(r.body).draft === true));
  const before = requests.length;
  await assert.rejects(api.createIssue('example/test', { title: 'denied' }), /AUTHORIZATION_DENIED/);
  await assert.rejects(api.issues('other/private'), /AUTHORIZATION_DENIED/); assert.equal(requests.length, before);
  assert.throws(() => api.updateIssue('example/test', -1, { state: 'open', confirmed: true }), /INVALID_ID/);
}));
test('GitHub HTTP abort/release, credential missing and invalid origin are explicit', () => httpFixture(async api => {
  const c = new AbortController(); const pending = api.releases('example/test', { signal: c.signal }); setTimeout(() => c.abort(), 20); await assert.rejects(pending, /abort/i);
  const release = api.releases('example/test'); setTimeout(() => api.close(), 20); await assert.rejects(release, /abort/i);
  await assert.rejects(api.issues('example/test'), /ADAPTER_CLOSED/);
  assert.throws(() => new GitHubAdapter({ repositories: ['example/test'] }), /CREDENTIAL_BRIDGE_MISSING/);
  const noKey = new GitHubAdapter({ repositories: ['example/test'], tokenProvider: () => undefined });
  await assert.rejects(noKey.issues('example/test'), /CREDENTIAL_BRIDGE_MISSING/); noKey.close();
  assert.throws(() => new GitHubAdapter({ repositories: ['example/test'], tokenProvider: () => 'test', testOrigin: 'http://192.168.1.1' }), /INVALID_TEST_ORIGIN/);
  assert.throws(() => new GitHubAdapter({ repositories: ['owner/..'], tokenProvider: () => 'test' }), /allowlist required/);
}));
test('GitHub close cancels requests waiting for the credential bridge before any network call', async () => {
  let releaseToken;
  const token = new Promise(resolve => { releaseToken = resolve; });
  const server = createServer((_req, res) => res.end('[]'));
  await new Promise(resolveDone => server.listen(0, '127.0.0.1', resolveDone));
  let requested = false;
  server.on('request', () => { requested = true; });
  const api = new GitHubAdapter({ repositories: ['example/test'], tokenProvider: () => token, testOrigin: 'http://127.0.0.1:' + server.address().port });
  try {
    const pending = api.issues('example/test');
    await new Promise(resolveDone => setImmediate(resolveDone));
    api.close();
    await assert.rejects(pending, /abort/i);
    releaseToken('fixture-token');
    await new Promise(resolveDone => setImmediate(resolveDone));
    assert.equal(requested, false);
    await assert.rejects(api.issues('example/test'), /ADAPTER_CLOSED/);
  } finally {
    releaseToken('fixture-token');
    await new Promise(resolveDone => server.close(resolveDone));
  }
});
