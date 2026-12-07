import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect } from '@playwright/test';
import { startServer } from '../server/index.ts';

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
