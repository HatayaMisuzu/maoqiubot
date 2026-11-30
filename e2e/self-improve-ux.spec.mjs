import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect } from '@playwright/test';
import { startServer } from '../server/index.ts';
import { message } from '../server/tasks/index.ts';
import { transaction } from '../server/db/index.ts';

const test = base.extend({
  workbench: async ({ page }, use) => {
    const dir = await mkdtemp(join(tmpdir(), 'maoqiu-ux-e2e-'));
    const provider = {
      name: 'ux-fixture-provider',
      async generate() {
        return { action: 'reply', text: '小毛球收到啦！' };
      }
    };
    const app = startServer({ port: 0, dataDir: dir, chat: true, chatProvider: provider });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await once(app.server, 'listening');
      const baseUrl = 'http://127.0.0.1:' + app.server.address().port;
      const api = async (path, body) => {
        const res = await fetch(baseUrl + '/api/v1' + path, {
          method: body ? 'POST' : 'GET',
          headers: { Authorization: 'Bearer ' + app.auth.cfg.ownerToken, 'Content-Type': 'application/json' },
          body: body && JSON.stringify({ requestId: crypto.randomUUID(), ...body })
        });
        const value = await res.json();
        expect(res.ok, JSON.stringify(value)).toBe(true);
        return value;
      };
      await use({ api, app, baseUrl, login: () => page.goto(baseUrl + '/login?ticket=' + app.ticket) });
      expect(errors).toEqual([]);
    } finally {
      const close = app.close();
      app.server.closeAllConnections();
      await close;
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

test('首屏右侧栏默认收起，欢迎提示芯片可填词且输入栏显示可点击模型药丸', async ({ page, workbench }) => {
  await workbench.login();
  await expect(page.locator('#inspector')).toBeHidden();
  await expect(page.locator('.starter-chips button').first()).toBeVisible();

  await page.locator('.starter-chips button').first().click();
  await expect(page.locator('#input')).not.toHaveValue('');

  const pill = page.locator('.composer-pill');
  await expect(pill).toBeVisible();
  await pill.click();
  await expect(page.locator('#dialog')).toBeVisible();
  await expect(page.locator('#dialog')).toContainText('主聊模型');
  await page.locator('#dialog').getByRole('button', { name: '关闭' }).last().click();

  await page.locator('#tools').getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.locator('#dialog .agent-assist-tip')).toBeVisible();
  await expect(page.locator('#dialog')).toContainText('直接交给小毛球');
});

test('自检与自优化中心支持诊断、一键应用与精确撤销回滚', async ({ page, workbench }) => {
  const { api, app, login } = workbench;
  await api('/context/settings', { dreamingEnabled: false });
  const main = await api('/threads/main');
  transaction(app.db, () => {
    for (let i = 0; i < 8; i++) {
      message(app.db, main.id, 'user', 'message', `自检样本消息 ${i}`);
    }
  });

  await login();
  await page.locator('#session button[title="自检与自优化"]').click();
  const dialog = page.locator('#dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('工作台健康度');

  const dreamCard = dialog.locator('.opt-card', { hasText: '开启后台记忆自动整理' });
  await expect(dreamCard).toBeVisible();
  await dreamCard.getByRole('button', { name: '一键应用' }).click();
  await expect.poll(async () => (await api('/context/settings')).dreamingEnabled).toBe(true);

  const historyFold = dialog.locator('details.tech-fold', { hasText: '历史优化与回滚记录' });
  await historyFold.locator('summary').click();
  await historyFold.getByRole('button', { name: '撤销回滚' }).click();
  await expect.poll(async () => (await api('/context/settings')).dreamingEnabled).toBe(false);
});

test('自动化计划表单按触发类型动态显隐无关字段', async ({ page, workbench }) => {
  await workbench.login();
  await page.locator('#nav').getByRole('button', { name: '自动化' }).click();
  await page.locator('#tools').getByRole('button', { name: '新建自动计划' }).click();

  const dialog = page.locator('#dialog');
  const triggerSelect = dialog.getByLabel('触发类型');
  await expect(triggerSelect).toHaveValue('once');
  await expect(dialog.getByLabel(/Cron 表达式/)).toBeHidden();
  await expect(dialog.getByLabel(/间隔秒数/)).toBeHidden();

  await triggerSelect.selectOption('cron');
  await expect(dialog.getByLabel(/Cron 表达式/)).toBeVisible();
  await expect(dialog.getByLabel('单次触发时间')).toBeHidden();
  await expect(dialog.locator('details.form-advanced')).toBeVisible();
});

test('桌面端 Agent 设置采用分段标签并实时向宿主同步亮暗主题', async ({ page, workbench }) => {
  const { login } = workbench;
  await page.addInitScript(() => {
    window.__themeCalls = [];
    window.maoqiuDesktop = {
      settings: async () => ({
        file: 'C:\\fixture\\desktop-settings.json',
        editable: true,
        connectorGeneration: 1,
        instances: [{
          id: 'codex-1',
          name: 'Codex 助手',
          adapterKey: 'codex',
          workspace: 'C:\\fixture\\work',
          configurationHome: 'C:\\fixture\\codex-home',
          codexProviderMode: 'official',
          codexLocal: { modelProvider: 'openai', model: 'gpt-5' },
          codexManagerProviders: []
        }]
      }),
      agentManagerStatus: async () => ({ active: false, available: true, targetLabel: '本机默认配置' }),
      openAgentManager: async () => ({ ok: true }),
      setTheme: async mode => { window.__themeCalls.push(mode); return { ok: true }; }
    };
  });

  await login();
  await page.locator('#session').getByRole('button', { name: 'Agent 设置', exact: true }).click();
  const dialog = page.locator('#dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.agent-hub-hero')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '概览与管理' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '用量与统计' })).toBeVisible();

  await dialog.getByRole('button', { name: '用量与统计' }).click();
  await expect(dialog.locator('.kpi-strip')).toBeVisible();
  await dialog.getByRole('button', { name: '关闭' }).last().click();

  await page.locator('#theme-btn').click();
  const themes = await page.evaluate(() => window.__themeCalls);
  expect(themes.length).toBeGreaterThanOrEqual(2);
  expect(['light', 'dark']).toContain(themes.at(-1));
});
