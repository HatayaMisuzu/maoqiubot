import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { DOMParser } from 'linkedom';
import { startServer } from '../server/index.ts';
import { pluginHost } from '../server/plugins/host.ts';
import { resolveWindowsBatchLaunch } from '../connector/win-launcher.ts';
import { appendSanitizedHtml, isSafeHttpUrl } from '../web-demo/html-sanitize.js';
import ipcSchemas from '../desktop/ipc-schemas.cjs';

const { validateIpcPayload } = ipcSchemas;

test('服务端静态路由对畸形百分号编码返回 400，/login 恒定时间校验票据且一次性失效', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'maoqiu-hardening-http-'));
  const app = startServer({ port: 0, dataDir, chat: false });
  t.after(async () => {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await once(app.server, 'listening');
  const base = 'http://127.0.0.1:' + app.server.address().port;

  const malformed = await fetch(base + '/%E0%A4%A');
  assert.equal(malformed.status, 400);
  const malformedBody = await malformed.json();
  assert.match(malformedBody.error, /编码无效/);

  const missingTicket = await fetch(base + '/login', { redirect: 'manual' });
  assert.equal(missingTicket.status, 403);

  const wrongTicket = await fetch(base + '/login?ticket=wrong-ticket', { redirect: 'manual' });
  assert.equal(wrongTicket.status, 403);

  const okLogin = await fetch(base + '/login?ticket=' + encodeURIComponent(app.ticket), { redirect: 'manual' });
  assert.equal(okLogin.status, 303);
  assert.match(okLogin.headers.get('set-cookie') ?? '', /maoqiu=[\w-]+; HttpOnly; SameSite=Strict; Path=\//);

  const replayed = await fetch(base + '/login?ticket=' + encodeURIComponent(app.ticket), { redirect: 'manual' });
  assert.equal(replayed.status, 403);
});

test('桌面端 IPC 主进程 Ajv schema 与 preload 冻结桥接层双层拦截越界参数', () => {
  // 1. Main-process Ajv schema checks
  assert.equal(validateIpcPayload('connector:settings', undefined), undefined);
  assert.throws(() => validateIpcPayload('connector:settings', { extra: true }), /不接受参数/);
  assert.throws(() => validateIpcPayload('unknown:channel', {}), /未注册/);
  assert.deepEqual(validateIpcPayload('workbench:theme', 'dark'), 'dark');
  assert.throws(() => validateIpcPayload('workbench:theme', 'sepia'), /参数校验失败/);
  assert.deepEqual(validateIpcPayload('agent-manager:monitor', { days: 30 }), { days: 30 });
  assert.throws(() => validateIpcPayload('agent-manager:monitor', { days: 9999 }), /参数校验失败/);
  assert.throws(() => validateIpcPayload('agent-manager:monitor', { days: 7, inject: 1 }), /参数校验失败/);
  assert.throws(
    () =>
      validateIpcPayload('connector:save', {
        adapterKey: 'codex',
        id: 'c1',
        name: 'Codex',
        command: 'codex\nrm -rf /',
        workspaceRef: 'C:\\ws',
        profileId: 'default'
      }),
    /参数校验失败/
  );
  assert.throws(
    () =>
      validateIpcPayload('connector:save', {
        adapterKey: 'codex',
        id: 'c1',
        name: 'Codex',
        command: 'codex',
        workspaceRef: 'C:\\ws',
        profileId: 'default',
        extraField: 'bad'
      }),
    /参数校验失败/
  );

  // 2. Preload sandbox bridge validation & Object.freeze
  const preloadSource = readFileSync(new URL('../desktop/preload.cjs', import.meta.url), 'utf8');
  const calls = [];
  let exposedName = null;
  let exposedApi = null;
  const sandboxRequire = name => {
    assert.equal(name, 'electron', 'sandboxed preload must only require electron');
    return {
      contextBridge: {
        exposeInMainWorld(key, api) {
          exposedName = key;
          exposedApi = api;
        }
      },
      ipcRenderer: {
        invoke(channel, payload) {
          calls.push({ channel, payload });
          return Promise.resolve({ ok: true });
        }
      }
    };
  };
  vm.runInNewContext(preloadSource, { require: sandboxRequire });
  assert.equal(exposedName, 'maoqiuDesktop');
  assert.equal(Object.isFrozen(exposedApi), true);

  assert.throws(() => exposedApi.setTheme('solarized'), { name: 'TypeError', message: /不在允许范围/ });
  assert.throws(() => exposedApi.agentQuota('../etc/passwd'), { name: 'TypeError', message: /格式无效/ });
  assert.throws(() => exposedApi.agentMonitor({ days: 0 }), { name: 'TypeError', message: /1 到 365/ });
  assert.throws(() => exposedApi.createWorktree({ sourceId: 'a', instanceId: 'b', evil: 1 }), { name: 'TypeError', message: /未授权字段/ });
  assert.equal(calls.length, 0);

  exposedApi.setTheme('light');
  exposedApi.createWorktree({ sourceId: 'codex', instanceId: 'codex-2' });
  assert.deepEqual(structuredClone(calls), [
    { channel: 'workbench:theme', payload: 'light' },
    { channel: 'connector:worktree', payload: { sourceId: 'codex', instanceId: 'codex-2' } }
  ]);
});

test('Windows .cmd 启动器优先直接解析为底层可执行文件绕过 cmd.exe，兜底使用严格白名单', { skip: process.platform !== 'win32' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-win-launcher-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Direct wrapper (.cmd -> node.exe script %*)
  const script = join(dir, 'agent.cjs');
  writeFileSync(script, 'console.log("ok")\n');
  const directCmd = join(dir, 'hermes.cmd');
  writeFileSync(directCmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  const resolvedDirect = resolveWindowsBatchLaunch(directCmd, ['acp']);
  assert.equal(resolvedDirect.viaCmd, false);
  assert.equal(resolvedDirect.executable, process.execPath);
  assert.deepEqual(resolvedDirect.args, [script, 'acp']);

  // Standard npm cmd-shim
  mkdirSync(join(dir, 'node_modules', 'demo-cli'), { recursive: true });
  const cliJs = join(dir, 'node_modules', 'demo-cli', 'cli.js');
  writeFileSync(cliJs, 'console.log("cli")\n');
  const npmCmd = join(dir, 'dsh.cmd');
  writeFileSync(
    npmCmd,
    [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      'IF EXIST "%dp0%\\node.exe" (SET "_prog=%dp0%\\node.exe") ELSE (SET "_prog=node")',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\demo-cli\\cli.js" %*'
    ].join('\r\n')
  );
  const resolvedNpm = resolveWindowsBatchLaunch(npmCmd, ['--profile', 'acp']);
  assert.equal(resolvedNpm.viaCmd, false);
  assert.match(resolvedNpm.executable, /node\.exe$/i);
  assert.deepEqual(resolvedNpm.args, [realpathSync.native(cliJs), '--profile', 'acp']);

  // Opaque fallback .cmd enforces strict allowlist (including paths with Windows 8.3 '~' segment)
  const tildeDir = join(dir, 'RUNNER~1');
  mkdirSync(tildeDir, { recursive: true });
  const opaqueCmd = join(tildeDir, 'custom.cmd');
  writeFileSync(opaqueCmd, '@echo off\r\nif "%1"=="acp" exit /b 0\r\nexit /b 1\r\n');
  const safeFallback = resolveWindowsBatchLaunch(opaqueCmd, ['acp']);
  assert.equal(safeFallback.viaCmd, true);
  assert.throws(() => resolveWindowsBatchLaunch(opaqueCmd, ['acp;whoami']), /不支持的字符/);
  assert.throws(() => resolveWindowsBatchLaunch(opaqueCmd, ['acp&calc']), /不支持的字符/);
  assert.throws(() => resolveWindowsBatchLaunch(opaqueCmd, ['%TEMP%']), /不支持的字符/);
});

test('非内置 JS 插件在独立裁剪环境子进程中运行，无法访问主进程内存与敏感密钥，且支持 AbortSignal 与无重启热停用', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-plugin-sandbox-'));
  const prevEnv = {
    OWNER_TOKEN: process.env.OWNER_TOKEN,
    NODE_TOKEN: process.env.NODE_TOKEN,
    MAOQIU_MODEL_KEY_SECRET: process.env.MAOQIU_MODEL_KEY_SECRET,
    MAOQIU_PLUGIN_KEY_SECRET: process.env.MAOQIU_PLUGIN_KEY_SECRET
  };
  process.env.OWNER_TOKEN = 'secret-owner-token-value';
  process.env.NODE_TOKEN = 'secret-node-token-value';
  process.env.MAOQIU_MODEL_KEY_SECRET = 'secret-model-key';
  process.env.MAOQIU_PLUGIN_KEY_SECRET = 'secret-plugin-key';

  const host = pluginHost(dir);
  t.after(async () => {
    await host.close();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await host.ready;

  const manifest = {
    id: 'sandbox-probe',
    name: 'Sandbox Probe',
    version: '1.0.0',
    hostApi: 1,
    description: 'Verifies isolated process execution and stripped env.',
    entry: 'index.mjs',
    capabilities: ['tools']
  };
  const staged = await host.stageDraft(
    new Map([
      ['plugin.json', Buffer.from(JSON.stringify(manifest))],
      [
        'index.mjs',
        Buffer.from(`
      globalThis.__MAOQIU_PLUGIN_POLLUTION__ = 'leaked'
      export function activate(ctx) {
        ctx.registerTool({
          name: 'inspect',
          description: 'inspect process',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          risk: 'read',
          execute(_args, toolCtx) {
            return {
              pid: process.pid,
              ownerToken: process.env.OWNER_TOKEN ?? null,
              nodeToken: process.env.NODE_TOKEN ?? null,
              modelKey: process.env.MAOQIU_MODEL_KEY_SECRET ?? null,
              pluginKey: process.env.MAOQIU_PLUGIN_KEY_SECRET ?? null,
              electronFlag: process.env.ELECTRON_RUN_AS_NODE ?? null,
              dataDir: ctx.dataDir,
              actor: toolCtx.actor
            }
          }
        })
        ctx.registerTool({
          name: 'slow',
          description: 'slow cancellable call',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          risk: 'read',
          execute(_args, toolCtx) {
            return new Promise((resolve, reject) => {
              const timer = setTimeout(() => resolve({ done: true }), 5000)
              toolCtx.signal.addEventListener('abort', () => {
                clearTimeout(timer)
                reject(new Error('plugin-aborted'))
              }, { once: true })
            })
          }
        })
      }
    `)
      ]
    ]),
    new AbortController().signal
  );

  await host.manage({ action: 'activate', id: staged.id, digest: staged.digest, trustCode: true }, new AbortController().signal);
  assert.equal(globalThis.__MAOQIU_PLUGIN_POLLUTION__, undefined);

  const inspectTool = host.tools.get('sandbox_probe__inspect');
  assert.ok(inspectTool);
  const result = await inspectTool.execute(
    {
      actor: 'user',
      thread: { id: 't1', projectId: null },
      current: { id: 'm1', text: 'inspect' },
      signal: new AbortController().signal
    },
    {}
  );

  assert.notEqual(result.pid, process.pid, 'non-bundled plugin must execute in a separate process');
  assert.equal(result.ownerToken, null);
  assert.equal(result.nodeToken, null);
  assert.equal(result.modelKey, null);
  assert.equal(result.pluginKey, null);
  assert.equal(result.electronFlag, null);
  assert.equal(result.actor, 'user');

  const slowTool = host.tools.get('sandbox_probe__slow');
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(new Error('caller-cancelled')), 60);
  await assert.rejects(
    () =>
      slowTool.execute(
        {
          actor: 'user',
          thread: { id: 't1', projectId: null },
          current: { id: 'm2', text: 'slow' },
          signal: ctrl.signal
        },
        {}
      ),
    /caller-cancelled|操作已取消/
  );

  const disabled = await host.manage({ action: 'disable', id: staged.id }, new AbortController().signal);
  const item = disabled.plugins.find(p => p.id === staged.id);
  assert.equal(item.loaded, false);
  assert.equal(item.restartRequired, false);
});

test('Markdown DOM 白名单消毒层彻底移除脚本、内联事件、危险协议与非白名单标签', () => {
  assert.equal(isSafeHttpUrl('https://example.com/a?b=1'), true);
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpUrl('https://user:pass@example.com'), false);

  const parser = new DOMParser();
  const hostDoc = parser.parseFromString('<!doctype html><html><body><div id="root"></div></body></html>', 'text/html');
  const root = hostDoc.getElementById('root');

  const maliciousHtml = [
    '<p onclick="alert(1)" style="color:red">安全文本</p>',
    '<script>window.pwned = 1</script>',
    '<img src="x" onerror="alert(1)">',
    '<svg onload="alert(1)"><circle /></svg>',
    '<iframe src="https://evil.test"></iframe>',
    '<a href="javascript:alert(1)" onclick="evil()">坏链接</a>',
    '<a href="https://example.com/doc" title="文档" onclick="evil()">好链接</a>',
    '<pre><code class="language-ts injected-class">const a = 1</code></pre>'
  ].join('');

  appendSanitizedHtml(root, maliciousHtml, { DOMParserImpl: DOMParser, targetDoc: hostDoc });

  assert.equal(root.querySelector('script'), null);
  assert.equal(root.querySelector('img'), null);
  assert.equal(root.querySelector('svg'), null);
  assert.equal(root.querySelector('iframe'), null);

  const p = root.querySelector('p');
  assert.equal(p?.textContent, '安全文本');
  assert.equal(p?.getAttribute('onclick'), null);
  assert.equal(p?.getAttribute('style'), null);

  const links = [...root.querySelectorAll('a')];
  assert.equal(links.length, 2);
  assert.equal(links[0].getAttribute('href'), null);
  assert.equal(links[0].getAttribute('onclick'), null);
  assert.equal(links[1].getAttribute('href'), 'https://example.com/doc');
  assert.equal(links[1].getAttribute('target'), '_blank');
  assert.equal(links[1].getAttribute('rel'), 'noopener noreferrer');
  assert.equal(links[1].getAttribute('onclick'), null);

  const code = root.querySelector('code');
  assert.equal(code?.getAttribute('class'), 'language-ts');
});
