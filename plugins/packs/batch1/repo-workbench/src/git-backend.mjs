// C independent backend; SDK entry does not import this module.
import { spawn } from 'node:child_process';
import { lstat, realpath, mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep, join } from 'node:path';
import { tmpdir } from 'node:os';

const fail = message => { throw Error('AUTHORIZATION_DENIED: ' + message); };
const branchPattern = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,100}$/;
function branch(value) {
  if (typeof value !== 'string' || !branchPattern.test(value) || value.includes('..') || value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock') || value.includes('//') || value.includes('@{')) fail('分支名称无效');
  return value;
}
function relativeFile(value) {
  if (typeof value !== 'string' || !value || isAbsolute(value) || value.includes('\\') || value.includes(':') || value.split('/').some(p => !p || p === '.' || p === '..') || /[\0\r\n]/.test(value)) fail('文件须为仓库内相对路径');
  return value;
}
function within(root, candidate) { const r = relative(root, candidate); return r === '' || (!isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep)); }
function confirm(value) { if (value !== true) fail('写操作需要独立显式确认'); }

export class GitWorkbench {
  #root; #repos; #remotes; #git; #hooks; #closed = false; #active = new Map(); #worktrees = new Map();
  constructor({ root, repositories, localRemotes = [], gitExecutable = 'git' }) {
    if (!isAbsolute(root) || !Array.isArray(repositories) || repositories.some(p => !isAbsolute(p)) || localRemotes.some(p => !isAbsolute(p))) fail('显式绝对工作区、仓库与本地远端必填');
    this.#root = root; this.#repos = new Set(repositories); this.#remotes = new Set(localRemotes); this.#git = gitExecutable;
  }
  async #directory(path, { remote = false, missing = false } = {}) {
    if (!isAbsolute(path)) fail('需要绝对路径');
    let actual;
    if (missing) {
      const parent = await realpath(resolve(path, '..'));
      actual = join(parent, relative(resolve(path, '..'), resolve(path)));
      try { await lstat(actual); fail('目标已经存在，禁止覆盖'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    } else {
      if ((await lstat(path)).isSymbolicLink()) fail('不接受仓库/远端符号链接');
      actual = await realpath(path);
    }
    if (!within(await realpath(this.#root), actual)) fail('目标超出工作区授权');
    const allowed = remote ? this.#remotes : this.#repos;
    if (!allowed.has(path) && !missing) fail('仓库或远端未明确授权');
    return actual;
  }
  async #execute(cwd, args, { signal, maxBytes = 262144, timeoutMs = 15000 } = {}) {
    if (this.#closed) throw Error('BACKEND_CLOSED');
    signal?.throwIfAborted();
    if (!this.#hooks) this.#hooks = await mkdtemp(join(tmpdir(), 'maoqiu-repo-workbench-hooks-'));
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PATH|SystemRoot|SystemDrive|WINDIR|TEMP|TMP|LANG|LC_ALL)$/i.test(k)));
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: '', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: 'file' });
    return await new Promise((resolveResult, reject) => {
      const child = spawn(this.#git, ['--no-pager', '-c', 'core.hooksPath=' + this.#hooks, '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgSign=false', '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', ...args], { cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
      const stdout = [], stderr = []; let bytes = 0, failure;
      const kill = () => {
        if (!child.pid) return;
        if (process.platform === 'win32') child.kill();
        else { try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') failure ??= e; } }
      };
      const abort = () => { failure = signal?.reason ?? Error('ABORTED'); kill(); };
      this.#active.set(child, abort);
      const timer = setTimeout(() => { failure = Error('GIT_TIMEOUT'); kill(); }, timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      child.once('spawn', () => { if (this.#closed) abort(); });
      const receive = (target, data) => { bytes += data.length; if (bytes > maxBytes) { failure = Error('RESULT_LIMIT'); kill(); } else target.push(data); };
      child.stdout.on('data', b => receive(stdout, b)); child.stderr.on('data', b => receive(stderr, b));
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); this.#active.delete(child); };
      child.once('error', error => { cleanup(); reject(Error(error.code === 'ENOENT' ? 'DEPENDENCY_MISSING: Git CLI 未安装或路径错误' : 'GIT_START_FAILED')); });
      child.once('close', code => {
        cleanup(); if (failure) return reject(failure);
        const receipt = { exitCode: code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') };
        if (code !== 0) return reject(Object.assign(Error('GIT_FAILED: ' + receipt.stderr.slice(0, 2000)), { receipt }));
        resolveResult(receipt);
      });
      if (signal?.aborted) abort();
    });
  }
  async #repo(path, options = {}) {
    const cwd = await this.#directory(path);
    const common = this.#worktrees.get(path) ?? cwd;
    if ((await lstat(join(common, '.git'))).isSymbolicLink()) fail('不接受链接 .git 目录');
    try { if ((await readdir(join(common, '.git/hooks'))).some(name => !name.endsWith('.sample'))) fail('存在仓库 hooks；后端不会执行或静默绕过，请经正式宿主/Agent 工作流处理'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const text = await readFile(join(common, '.git/config'), 'utf8');
    let section = '';
    for (const line of text.split(/\r?\n/)) {
      const heading = /^\s*\[\s*([a-zA-Z0-9.-]+)/.exec(line);
      if (heading) { section = heading[1].toLowerCase(); if (/^(filter|include|includeif|url|protocol|credential)$/.test(section)) fail('仓库含需宿主审查的执行/网络配置：' + section); }
      const field = /^\s*([a-zA-Z][a-zA-Z0-9-]*)\s*(?:=|$)/.exec(line);
      if (field && (section === 'core' && /^(sshcommand|gitproxy|pager|fsmonitor|hookspath)$/i.test(field[1]) || section === 'remote' && /^(uploadpack|receivepack|proxy)$/i.test(field[1]) || section === 'diff' && /^(command|textconv)$/i.test(field[1]))) fail('仓库含需宿主审查的执行/网络配置：' + section + '.' + field[1]);
    }
    const config = await this.#execute(cwd, ['config', '--no-includes', '--local', '--list'], options);
    for (const line of config.stdout.split('\n')) {
      const key = line.split('=', 1)[0].toLowerCase();
      if (/^(include\.|includeif\.|filter\.|credential\.|url\.|protocol\.)/.test(key) || /^(core\.(sshcommand|gitproxy|pager|fsmonitor|hookspath)|remote\..*\.(uploadpack|receivepack|proxy)|diff\..*\.(command|textconv))$/.test(key)) fail('仓库含需宿主审查的执行/网络配置：' + key);
    }
    const value = await this.#execute(cwd, ['rev-parse', '--show-toplevel'], options);
    if (await realpath(value.stdout.trim()) !== cwd) fail('目标不是授权仓库根目录');
    return cwd;
  }
  async #noHooks(cwd, options) {
    const result = await this.#execute(cwd, ['rev-parse', '--git-common-dir'], options);
    const hooks = resolve(cwd, result.stdout.trim(), 'hooks');
    let entries;
    try { entries = await readdir(hooks); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (entries.some(name => !name.endsWith('.sample'))) fail('存在仓库 hooks；后端不会执行或静默绕过，请经正式宿主/Agent 工作流处理');
  }
  async status(repo, options) { return this.#execute(await this.#repo(repo, options), ['status', '--porcelain=v1', '--branch', '--untracked-files=normal'], options); }
  async changedPaths(repo, { staged = false, ...options } = {}) {
    const result = await this.#execute(await this.#repo(repo, options), ['diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', ...(staged ? ['--cached'] : []), '--'], options);
    return result.stdout.split('\0').filter(Boolean);
  }
  async diff(repo, { staged = false, paths, ...options } = {}) {
    if (paths !== undefined && (!Array.isArray(paths) || paths.length > 1000)) throw Error('INVALID_PATHS');
    const selected = paths?.map(relativeFile);
    if (selected?.length === 0) return { exitCode: 0, stdout: '', stderr: '' };
    return this.#execute(await this.#repo(repo, options), ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', ...(staged ? ['--cached'] : []), '--', ...(selected ?? [])], options);
  }
  async log(repo, { limit = 20, ...options } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error('INVALID_LIMIT');
    return this.#execute(await this.#repo(repo, options), ['log', '--no-show-signature', '--format=%H%x09%aI%x09%s', '-n', String(limit), '--'], options);
  }
  async branches(repo, options) { return this.#execute(await this.#repo(repo, options), ['branch', '--list', '--no-color'], options); }
  async remotes(repo, options) {
    const cwd = await this.#repo(repo, options);
    const result = await this.#execute(cwd, ['remote'], options);
    const remotes = [];
    for (const name of result.stdout.trim().split('\n').filter(Boolean)) {
      const url = (await this.#execute(cwd, ['remote', 'get-url', '--', name], options)).stdout.trim();
      remotes.push({ name, url: this.#remotes.has(url) ? url : '[not-authorized-or-network-remote]' });
    }
    return remotes;
  }
  async createBranch(repo, name, { confirmed, ...options } = {}) { confirm(confirmed); return this.#execute(await this.#repo(repo, options), ['branch', branch(name)], options); }
  async stage(repo, paths, { confirmed, ...options } = {}) {
    confirm(confirmed); if (!Array.isArray(paths) || !paths.length || paths.length > 100) throw Error('INVALID_PATHS');
    const cwd = await this.#repo(repo, options);
    for (const path of paths) {
      relativeFile(path); const target = await realpath(join(cwd, path));
      if (!within(cwd, target)) fail('暂存文件越界');
    }
    await this.#noHooks(cwd, options);
    return this.#execute(cwd, ['add', '--', ...paths], options);
  }
  async commit(repo, message, { confirmed, ...options } = {}) {
    confirm(confirmed); if (typeof message !== 'string' || !message.trim() || message.length > 4000 || message.includes('\0')) throw Error('INVALID_MESSAGE');
    const cwd = await this.#repo(repo, options); await this.#noHooks(cwd, options);
    return this.#execute(cwd, ['-c', 'user.name=MaoQiu isolated operator', '-c', 'user.email=isolated@example.invalid', 'commit', '-m', message, '--'], options);
  }
  async clone(localRemote, target, { confirmed, ...options } = {}) {
    confirm(confirmed); const source = await this.#directory(localRemote, { remote: true });
    const destination = await this.#directory(target, { missing: true });
    const receipt = await this.#execute(await realpath(this.#root), ['clone', '--no-local', '--no-hardlinks', '--', source, destination], options);
    this.#repos.add(target); return receipt;
  }
  async fetch(repo, localRemote, { confirmed, ...options } = {}) {
    confirm(confirmed); const source = await this.#directory(localRemote, { remote: true });
    return this.#execute(await this.#repo(repo, options), ['fetch', '--no-tags', '--no-recurse-submodules', '--', source], options);
  }
  async push(repo, localRemote, name, { confirmed, ...options } = {}) {
    confirm(confirmed); const target = await this.#directory(localRemote, { remote: true }); const ref = branch(name);
    const cwd = await this.#repo(repo, options); await this.#noHooks(cwd, options);
    return this.#execute(cwd, ['push', '--', target, ref + ':refs/heads/' + ref], options);
  }
  async addWorktree(repo, target, name, { confirmed, ...options } = {}) {
    confirm(confirmed); const cwd = await this.#repo(repo, options), destination = await this.#directory(target, { missing: true });
    const receipt = await this.#execute(cwd, ['worktree', 'add', '-b', branch(name), '--', destination, 'HEAD'], options);
    this.#worktrees.set(target, repo); this.#repos.add(target); return receipt;
  }
  async removeWorktree(target, { confirmed, ...options } = {}) {
    confirm(confirmed); const repo = this.#worktrees.get(target); if (!repo) fail('只能释放本实例创建的工作树');
    await this.#directory(target);
    const receipt = await this.#execute(await this.#repo(repo, options), ['worktree', 'remove', '--', target], options);
    this.#worktrees.delete(target); this.#repos.delete(target); return receipt;
  }
  async close() {
    this.#closed = true;
    const pending = [...this.#active].map(([child, abort]) => new Promise(resolveDone => { child.once('close', resolveDone); abort(); }));
    await Promise.all(pending);
    if (this.#hooks) await rm(this.#hooks, { recursive: true, force: true });
    // Worktrees and commits are user data. Explicit removeWorktree preserves dirty trees.
  }
}
