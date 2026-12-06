import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect } from '@playwright/test';
import WebSocket from 'ws';
import { startServer } from '../server/index.ts';

const test = base.extend({
  workbench: async ({ page }, use) => {
    const dir = await mkdtemp(join(tmpdir(), 'maoqiu-arch-ux-'));
    const app = startServer({ port: 0, dataDir: dir, chat: false });
    const errors = [];
    let socket;
    page.on('pageerror', error => errors.push(error.message));
    try {
      await once(app.server, 'listening');
      const baseUrl = 'http://127.0.0.1:' + app.server.address().port;
      const api = async (path, body, method = body ? 'POST' : 'GET') => {
        const response = await fetch(baseUrl + '/api/v1' + path, {
          method,
          headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' },
          body: body && JSON.stringify({ requestId: crypto.randomUUID(), ...body })
        });
        const value = await response.json();
        expect(response.ok, JSON.stringify(value)).toBe(true);
        return value;
      };
      const instanceId = 'ux-fixture-bot';
      socket = new WebSocket('ws://127.0.0.1:' + app.server.address().port + '/api/v1/node', {
        headers: { Authorization: 'Bearer ' + app.auth.cfg.nodes.local }
      });
      await once(socket, 'open');
      socket.send(JSON.stringify({
        type: 'hello',
        nodeId: 'local',
        instances: [{
          id: instanceId,
          name: '架构核查助手',
          adapterKey: 'dsh',
          workspaceRef: dir,
          availableActions: ['run', 'cancel', 'answer'],
          models: [{ id: 'fixture-model', label: 'Fixture Model' }]
        }]
      }));
      await expect.poll(async () => (await api('/instances')).some(i => i.id === instanceId && i.online)).toBe(true);
      await use({
        api,
        baseUrl,
        instanceId,
        login: () => page.goto(baseUrl + '/login?ticket=' + app.ticket)
      });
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

test('上下文面板无 null 文本，任务卡展示摘要与语义状态并可一键返回原会话，Bot 面板中文化协调模式', async ({ page, workbench }) => {
  const { api, instanceId, login } = workbench;
  const main = await api('/threads/main');
  await api('/tasks', {
    originThreadId: main.id,
    instanceId,
    goal: '核对工作台前后端边界并输出验证摘要'
  });

  await page.setViewportSize({ width: 1366, height: 860 });
  await login();

  // Expand inspector and verify zero literal "null" text + explicit estimation label
  await page.locator('#inspector-btn').click();
  const inspector = page.locator('#inspector');
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText('上下文占用');
  await expect(inspector).toContainText('估算');
  await expect(inspector).not.toContainText('null');

  // Expand history on minimal initial screen to reveal the task card
  const expandBtn = page.getByRole('button', { name: /显示之前的对话/ });
  if (await expandBtn.isVisible()) await expandBtn.click();

  // Task card displays executor name, goal summary, and semantic badge
  const taskCard = page.locator('#content .task-card').first();
  await expect(taskCard).toBeVisible();
  await expect(taskCard).toContainText('架构核查助手');
  await expect(taskCard).toContainText('核对工作台前后端边界并输出验证摘要');
  await expect(taskCard.locator('.badge')).toBeVisible();

  // Jump to task work thread -> verify localized coordination label and "返回原会话" round-trip
  await taskCard.click();
  await expect(page.locator('#tools').getByRole('button', { name: '返回原会话' })).toBeVisible();
  await expect(inspector).toContainText('协调模式');
  await expect(inspector).toContainText('关闭');
  await expect(inspector.locator('.kv-val')).not.toContainText(['off']);

  await page.locator('#tools').getByRole('button', { name: '返回原会话' }).click();
  await expect(page.locator('#heading')).toHaveText('小毛球');
});

test('命令面板暴露跨区入口，扩展中心与自动化中心展示 KPI、元信息与执行话题直达', async ({ page, workbench }) => {
  const { api, login } = workbench;
  const main = await api('/threads/main');
  const schedule = await api('/automations/schedules', {
    name: '定时执行话题直达回归',
    prompt: '汇总项目最新状态',
    triggerKind: 'interval',
    triggerConfig: { intervalMs: 3600_000 },
    actionKind: 'agent_turn',
    originThreadId: main.id
  });
  expect(schedule.workThreadId).toBeTruthy();

  await page.setViewportSize({ width: 1366, height: 860 });
  await login();

  // Command palette includes cross-domain entries and opens Extensions dialog
  await page.keyboard.press('Control+k');
  const palette = page.locator('#palette');
  await expect(palette).toBeVisible();
  await palette.getByRole('combobox', { name: '搜索工作台' }).fill('扩展中心');
  await palette.getByRole('option', { name: /插件与 Skill 扩展中心/ }).click();

  const dialog = page.locator('#dialog');
  await expect(dialog.getByRole('heading', { name: '插件与 Skill' })).toBeVisible();
  await expect(dialog.locator('.kpi-strip .kpi-card')).toHaveCount(4);
  await expect(dialog.locator('.dialog-toolbar')).toBeVisible();
  await expect(dialog.locator('.dialog-foot button')).toHaveCount(2);
  await dialog.locator('.dialog-foot').getByRole('button', { name: '关闭', exact: true }).click();
  await expect(dialog).toBeHidden();

  // Automation Center renders KPI strip, meta-pills, and direct "执行话题" jump for agent_turn schedules
  await page.locator('#nav').getByRole('button', { name: '自动化', exact: true }).click();
  await expect(page.locator('#content .kpi-strip .kpi-card')).toHaveCount(4);
  const scheduleCard = page.locator('#content article.record').filter({ hasText: '定时执行话题直达回归' });
  await expect(scheduleCard.locator('.meta-pills .meta-pill').first()).toBeVisible();
  const jumpBtn = scheduleCard.getByRole('button', { name: '执行话题', exact: true });
  await expect(jumpBtn).toBeVisible();
  await jumpBtn.click();
  await expect(page.locator('#content')).toBeVisible();
  await expect.poll(() => page.evaluate(() => location.hash)).toContain(schedule.workThreadId);
});
