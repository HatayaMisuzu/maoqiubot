import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect } from '@playwright/test';
import WebSocket from 'ws';
import { startServer } from '../server/index.ts';

const test = base.extend({
  workbench: async ({ page }, use) => {
    const dir = await mkdtemp(join(tmpdir(), 'maoqiu-desktop-flows-'));
    const app = startServer({ port: 0, dataDir: dir, chat: false });
    const errors = [];
    let socket;
    page.on('pageerror', error => errors.push(error.message));
    try {
      await once(app.server, 'listening');
      const baseUrl = 'http://127.0.0.1:' + app.server.address().port;
      const api = async (path, body) => {
        const response = await fetch(baseUrl + '/api/v1' + path, {
          method: body ? 'POST' : 'GET',
          headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' },
          body: body && JSON.stringify({ requestId: crypto.randomUUID(), ...body })
        });
        const value = await response.json();
        expect(response.ok, JSON.stringify(value)).toBe(true);
        return value;
      };
      const instanceId = 'fixture-bot';
      socket = new WebSocket('ws://127.0.0.1:' + app.server.address().port + '/api/v1/node', {
        headers: { Authorization: 'Bearer ' + app.auth.cfg.nodes.local }
      });
      await once(socket, 'open');
      socket.send(JSON.stringify({ type: 'hello', nodeId: 'local', instances: [{
        id: instanceId,
        name: '合成工作 Bot',
        adapterKey: 'dsh',
        workspaceRef: dir,
        availableActions: ['run', 'cancel', 'answer'],
        models: [{ id: 'fixture-model', label: 'Fixture Model' }]
      }] }));
      await expect.poll(async () => (await api('/instances')).some(instance => instance.id === instanceId && instance.online)).toBe(true);
      await use({ api, app, baseUrl, instanceId, login: () => page.goto(baseUrl + '/login?ticket=' + app.ticket) });
      expect(errors).toEqual([]);
    } finally {
      if (socket && socket.readyState < WebSocket.CLOSING) {
        socket.close();
        await once(socket, 'close');
      }
      const close = app.close();
      app.server.closeAllConnections();
      await close;
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

test('任务卡打开对应工作话题', async ({ page, workbench }) => {
  const { api, instanceId, login } = workbench;
  const main = await api('/threads/main');
  const task = await api('/tasks', {
    originThreadId: main.id,
    instanceId,
    goal: '合成任务导航检查'
  });

  await login();
  const foldBtn = page.locator('.history-fold-btn');
  await expect(foldBtn).toBeVisible();
  await foldBtn.click();
  const taskCard = page.getByRole('button', { name: /查看工作话题/ });
  await expect(taskCard).toBeVisible();
  await taskCard.click();
  await expect(page).toHaveURL(new RegExp('thread=' + task.workThreadId + '$'));
  await expect(page.locator('#content')).toContainText('合成任务导航检查');
  expect((await api('/threads/' + task.workThreadId)).thread.taskId).toBe(task.taskId);
});

test('从侧聊归档并从归档目录恢复', async ({ page, workbench }) => {
  const { api, login } = workbench;
  const side = await api('/threads', { title: '归档往返样例' });

  await login();
  await page.getByRole('button', { name: '归档往返样例', exact: true }).click();
  await page.locator('#tools').getByRole('button', { name: '会话操作', exact: true }).click();
  await page.getByRole('button', { name: '归档会话', exact: true }).click();
  await expect.poll(async () => (await api('/threads/' + side.id)).thread.state).toBe('archived');

  const archive = page.locator('#side-list').getByRole('button', { name: '归档与回收站' });
  await archive.click();
  await page.locator('#side-list button[title="恢复会话"]').click();
  await expect.poll(async () => (await api('/threads/' + side.id)).thread.state).toBe('active');
  await expect(page.getByText('会话已恢复。')).toBeVisible();
});

test('Bot 设置可停用工作 Bot 并反映到聊天入口', async ({ page, workbench }) => {
  const { api, instanceId, login } = workbench;
  await login();
  const bot = page.locator('#side-list .bot-main-btn');
  await expect(bot).toContainText('合成工作 Bot');
  await page.locator('#side-list').getByRole('button', { name: 'Bot 设置' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Bot 状态').selectOption('false');
  await dialog.getByRole('button', { name: '保存设置' }).click();
  await expect.poll(async () => (await api('/instances')).find(instance => instance.id === instanceId).settings.enabled).toBe(false);

  await bot.click();
  await expect(page.locator('#compose')).toContainText('此 Bot 已停用');
});

test('原生 Agent 设置：无外部 CC Switch 入口，支持供应商增改、实例默认模型/推理强度绑定与迁移预览', async ({ page, workbench }) => {
  await page.addInitScript(() => {
    window.maoqiuDesktop = {
      settings: async () => ({
        file: 'C:/fixture/connector.json',
        workspace: 'C:/workspace',
        editable: true,
        instances: [
          { id: 'codex-local', name: '本机 Codex', adapterKey: 'codex', configurationHome: 'C:/native/codex' },
          { id: 'dsh-default', name: '默认 DSH', adapterKey: 'dsh', configurationHome: 'C:/native/dsh' }
        ]
      }),
      agentMonitor: async () => ({
        fetchedAt: new Date().toISOString(),
        usage: [],
        instances: [{
          id: 'dsh-default', name: '默认 DSH', adapterKey: 'dsh', canRun: true, online: true,
          settings: { enabled: true }, activeRuns: 0, uncertainRuns: 0
        }]
      })
    };
  });
  await workbench.login();
  await page.locator('#session').getByRole('button', { name: 'Agent 设置', exact: true }).click();
  const settings = page.getByRole('dialog');
  await expect(settings.locator('.agent-hub-hero')).toBeVisible();
  await expect(settings.getByRole('button', { name: '打开管理窗口' })).toHaveCount(0);
  await expect(settings).not.toContainText('build:agent-manager');
  await expect(settings.getByText('可接任务', { exact: true })).toBeVisible();

  // Switch to 供应商目录 and add a custom Codex provider with write-only API key
  await settings.getByRole('button', { name: '供应商目录' }).click();
  await settings.getByLabel('显示名称').fill('E2E 自定义 Codex');
  await settings.getByLabel('Base URL（自定义端点）').fill('https://e2e-relay.example.com/v1');
  await settings.getByLabel('API Key（只写不回显）').fill('sk-e2e-secret-never-echo');
  await settings.getByLabel('手动维护模型列表').fill('gpt-5-codex\ngpt-5-e2e');
  await settings.getByRole('button', { name: '添加供应商' }).click();

  await expect(settings).toContainText('E2E 自定义 Codex');
  await expect(settings).toContainText('凭据已配置');
  await expect(settings).not.toContainText('sk-e2e-secret-never-echo');

  // Switch to 诊断与迁移 and verify read-only legacy scan preview works cleanly
  await settings.getByRole('button', { name: '诊断与迁移' }).click();
  await expect(settings).toContainText('历史 CC Switch 数据平滑迁移');
  await settings.getByRole('button', { name: '扫描预览' }).click();
  await expect(settings).toContainText('发现数据库');
});

test('原生 Agent 设置：浏览器模式同样可管理供应商与模型，轮询不会覆盖未保存输入', async ({ page, workbench }) => {
  await workbench.login();
  await page.locator('#session').getByRole('button', { name: 'Bot 监控', exact: true }).click();
  const settings = page.getByRole('dialog');
  await expect(settings.getByRole('button', { name: '供应商目录' })).toBeVisible();
  await settings.getByRole('button', { name: '供应商目录' }).click();
  const nameInput = settings.getByLabel('显示名称');
  await nameInput.fill('未保存草稿供应商');
  // Trigger manual refresh while form is dirty — unsaved input must stay intact!
  await settings.getByRole('button', { name: '实例与模型' }).click();
  await settings.locator('.agent-hub-hero').getByRole('button', { name: '刷新', exact: true }).click();
  await settings.getByRole('button', { name: '供应商目录' }).click();
  await expect(settings.getByLabel('显示名称')).toHaveValue('未保存草稿供应商');
});

test('Hermes 重新扫描区分启动器与握手，可预填新实例但需手动保存', async ({ page, workbench }) => {
  await page.addInitScript(() => {
    let attempts = 0;
    window.savedHermes = [];
    const candidate = { command: 'C:/Hermes with spaces/hermes.exe', configurationHome: 'C:/Hermes profile', profileId: 'default', found: true };
    window.maoqiuDesktop = {
      settings: async () => ({ file: 'C:/fixture/connector.json', workspace: 'C:/workspace', editable: true, instances: [] }),
      agentManagerStatus: async () => ({ available: false, active: false }),
      discoverHermes: async () => ({ editable: true, candidates: attempts++ ? [candidate] : [] }),
      probeHermes: async () => ({ status: 'failed', detail: 'ACP 握手失败，请核对 Hermes 安装。' }),
      saveInstance: async value => { window.savedHermes.push(value); },
      agentMonitor: async () => ({ fetchedAt: new Date().toISOString(), usage: [], instances: [] })
    };
  });
  await workbench.login();
  await page.locator('#session').getByRole('button', { name: 'Agent 设置', exact: true }).click();
  const settings = page.getByRole('dialog');
  await settings.getByRole('button', { name: '执行实例与工作区' }).click();
  const scan = settings.getByRole('button', { name: '重新扫描 Hermes' });
  await scan.click();
  await expect(settings).toContainText('未找到 Hermes 启动器。');
  await scan.click();
  await expect(settings).toContainText('已找到启动器，等待 ACP 验证。');
  await settings.getByRole('button', { name: '测试 ACP 握手' }).click();
  await expect(settings).toContainText('ACP 握手失败，请核对 Hermes 安装。');
  await expect(settings.getByText('在线 · 已握手')).toHaveCount(0);
  await settings.getByRole('button', { name: '添加为新实例' }).click();
  await expect(settings.getByLabel('官方可执行程序名或完整路径')).toHaveValue('C:/Hermes with spaces/hermes.exe');
  await expect(settings.getByLabel('Agent 配置目录')).toHaveValue('C:/Hermes profile');
  expect(await page.evaluate(() => window.savedHermes)).toEqual([]);
  await settings.getByRole('button', { name: '保存实例' }).click();
  await expect.poll(async () => (await page.evaluate(() => window.savedHermes)).length).toBe(1);
});
