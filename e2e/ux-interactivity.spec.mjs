import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect } from '@playwright/test';
import { startServer } from '../server/index.ts';
import { message } from '../server/tasks/thread-store.ts';

const test = base.extend({
  workbench: async ({ page }, use) => {
    const dir = await mkdtemp(join(tmpdir(), 'maoqiu-ux-interact-'));
    const app = startServer({ port: 0, dataDir: dir, chat: false });
    const errors = [];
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
      await use({
        app,
        api,
        baseUrl,
        login: () => page.goto(baseUrl + '/login?ticket=' + app.ticket)
      });
      expect(errors).toEqual([]);
    } finally {
      const close = app.close();
      app.server.closeAllConnections();
      await close;
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

test('欢迎快捷入口、斜杠命令与 @ 提及联想、自动化自然语言栏与 Cron 快捷胶囊可正常工作', async ({ page, workbench }) => {
  const { api, login } = workbench;
  await api('/projects', { name: '交互体验项目' });

  await page.setViewportSize({ width: 1366, height: 860 });
  await login();

  // Minimal banner preserves zero clutter buttons in #content while showing pulse pills & composer quick chips
  await expect(page.locator('#content .welcome-pulse')).toContainText('项目空间 1');
  await expect(page.locator('#content button')).toHaveCount(0);
  await expect(page.locator('#compose .composer-quick-chip')).toHaveCount(4);

  // Composer `/` slash command autocomplete inserts `/remember` prompt via keyboard Enter
  const input = page.locator('#input');
  await input.click();
  await input.fill('/rem');
  const assist = page.locator('.composer-assist');
  await expect(assist).toBeVisible();
  await expect(assist.getByRole('option', { name: /\/remember/ })).toBeVisible();
  await input.press('Enter');
  await expect(input).toHaveValue('请帮我记住：');
  await expect(assist).toBeHidden();

  // Composer `@` mention autocomplete lists project and inserts tag on Tab
  await input.type('@交互');
  await expect(assist).toBeVisible();
  await expect(assist.getByRole('option', { name: /交互体验项目/ })).toBeVisible();
  await input.press('Tab');
  await expect(input).toHaveValue('请帮我记住：@项目「交互体验项目」 ');
  await expect(assist).toBeHidden();

  // Inspector focuses on session-scoped memory/items with global shortcuts tucked in fold
  await page.locator('#inspector-btn').click();
  const inspector = page.locator('#inspector');
  await expect(inspector).toContainText('本会话记忆与事项');
  await expect(inspector.locator('details.tech-fold summary', { hasText: '工作台设置快捷入口' })).toBeVisible();

  // Automation Center shows NL quick-create bar & Cron presets + duration preview in schedule modal
  await page.locator('#nav').getByRole('button', { name: '自动化', exact: true }).click();
  const nlInput = page.locator('.auto-nl-input');
  await expect(nlInput).toBeVisible();
  await page.locator('#tools').getByRole('button', { name: '新建自动计划', exact: true }).click();
  const dialog = page.locator('#dialog');
  await dialog.getByLabel('触发类型').selectOption('cron');
  await expect(dialog.locator('.cron-presets')).toBeVisible();
  await dialog.locator('.cron-presets').getByRole('button', { name: '工作日 9:00' }).click();
  await expect(dialog.getByLabel(/Cron 表达式/)).toHaveValue('0 9 * * 1-5');
  await dialog.locator('details.form-advanced summary').click();
  await expect(dialog.locator('.duration-preview')).toContainText('15 分钟');
  await dialog.locator('.dialog-head').getByRole('button', { name: '关闭' }).click();

  // NL quick-create hands prompt back to Main Chat composer
  await nlInput.fill('每天早上 9 点汇总交互体验项目进度');
  await page.locator('.auto-nl-bar').getByRole('button', { name: '让毛球代建' }).click();
  await expect(page.locator('#input')).toHaveValue(/每天早上 9 点汇总交互体验项目进度/);
});

test('工作台错误提示输出支持复制、引用、归档与删除，且 Agent 设置包含 Antigravity', async ({ page, workbench }) => {
  const { app, api, login } = workbench;
  const threads = await api('/threads');
  const main = threads.find(t => t.kind === 'main');
  const errText = '连接上游模型失败：HTTP 502 Bad Gateway';
  message(app.db, main.id, 'system', 'error', errText, { replyTo: 'u-err-1' });

  await page.setViewportSize({ width: 1366, height: 860 });
  await login();

  const unfoldBtn = page.getByRole('button', { name: /显示之前的对话/ });
  if (await unfoldBtn.isVisible()) await unfoldBtn.click();

  const errCard = page.locator('article.msg.msg-error');
  await expect(errCard).toBeVisible();
  await expect(errCard).toContainText(errText);

  await errCard.hover();
  const tools = errCard.locator('.message-tools');
  await expect(tools.getByRole('button', { name: '复制', exact: true })).toBeVisible();
  await expect(tools.getByRole('button', { name: '引用', exact: true })).toBeVisible();
  await expect(tools.getByRole('button', { name: '归档到资料', exact: true })).toBeVisible();
  await expect(tools.getByRole('button', { name: '删除', exact: true })).toBeVisible();

  // Quote adds ref chip to composer
  await tools.getByRole('button', { name: '引用', exact: true }).click();
  await expect(page.locator('#compose')).toContainText('引用 · 连接上游模型失败');

  // Archive opens dialog and saves to submissions
  await errCard.hover();
  await tools.getByRole('button', { name: '归档到资料', exact: true }).click();
  const dialog = page.locator('#dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toBeHidden();

  // Delete removes error message after confirmation
  await errCard.hover();
  await tools.getByRole('button', { name: '删除', exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '删除消息', exact: true }).click();
  await expect(errCard).toHaveCount(0);

  // Agent Management includes Antigravity provider & adapter option
  await page.getByRole('button', { name: 'Bot 监控' }).first().click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '供应商目录', exact: true }).click();
  await expect(dialog).toContainText('Antigravity 原生配置');
  await expect(dialog.locator('select option[value="antigravity"]')).toHaveCount(1);
});
