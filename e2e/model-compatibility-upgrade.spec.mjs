import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { startServer } from '../server/index.ts';

test('前端模型高级兼容设置：预设填入、敏感头不回显、真实未知/已验证能力徽章及恢复默认', async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), 'maoqiu-e2e-compat-'));
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    res.writeHead(200, { 'Content-Type': 'application/json' });
    // Intentionally omit cached_tokens field so cache probe reports honest 'unknown'
    res.end(JSON.stringify({
      model: body.model || 'deepseek-reasoner',
      choices: [{ finish_reason: 'stop', message: { content: 'OK' } }],
      usage: { prompt_tokens: 1200, completion_tokens: 5, total_tokens: 1205 }
    }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const app = startServer({ port: 0, dataDir: dir, chat: false });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  try {
    await once(app.server, 'listening');
    const baseUrl = 'http://127.0.0.1:' + app.server.address().port;
    const modelBase = 'http://127.0.0.1:' + upstream.address().port + '/v1';

    await page.setViewportSize({ width: 1366, height: 860 });
    await page.goto(baseUrl + '/login?ticket=' + app.ticket);

    // Open Main Chat Model dialog via composer model pill
    await page.locator('button[title="切换主聊模型"]').click();
    const dialog = page.locator('#dialog');
    await expect(dialog).toContainText('主聊模型');

    await dialog.getByRole('button', { name: '添加模型' }).click();
    await expect(dialog).toContainText('添加主聊模型');

    // Apply DeepSeek preset -> fills suggested defaults, user overrides baseUrl/model
    await dialog.getByLabel(/供应商预设/).selectOption('deepseek');
    await dialog.getByLabel('显示名').fill('E2E兼容测试模型');
    await dialog.getByLabel('API Base URL').fill(modelBase);
    await dialog.getByLabel('模型 ID').fill('deepseek-reasoner');
    await dialog.getByLabel(/^API 密钥/).fill('sk-e2e-primary-secret-999');

    // Open advanced settings and configure custom header, secret header, reasoning, extraBody
    await dialog.locator('details.form-advanced summary').click();
    await dialog.getByLabel(/自定义非敏感请求头/).fill('{"User-Agent":"MaoQiuE2E/1.0"}');
    await dialog.getByLabel(/受保护认证请求头/).fill('{"X-Tenant-Secret":"e2e-secret-hdr-777"}');
    await dialog.getByLabel(/推理强度档位/).selectOption('high');
    await dialog.getByLabel(/受控扩展请求体/).fill('{"vendor_mode":"fast"}');
    await dialog.getByRole('button', { name: '保存' }).click();

    // Card shows honest unverified status and secret count, never secret values
    const card = dialog.locator('article.record', { hasText: 'E2E兼容测试模型' });
    await expect(card).toBeVisible();
    await expect(card).toContainText('能力实测：尚未探测（配置开关不等于已验证）');
    await expect(card).toContainText('受保护请求头 1 项');
    await expect(dialog).not.toContainText('sk-e2e-primary-secret-999');
    await expect(dialog).not.toContainText('e2e-secret-hdr-777');

    // Run connectivity probe -> shows 文本 · 已验证
    await card.getByRole('button', { name: '测试连接' }).click();
    await expect(card).toContainText('文本 · 已验证');

    // Run cache probe against upstream without cache fields -> shows honest 缓存 · 未知 (NOT 已验证!)
    await card.locator('details.inline-more summary').click();
    await card.getByRole('button', { name: '测试能力' }).click();
    await dialog.getByLabel(/实际探测/).selectOption('cache');
    await dialog.getByRole('button', { name: '发送测试' }).click();
    await expect(card).toContainText('缓存 · 未知');
    await expect(card).not.toContainText('缓存 · 已验证');

    // Reopen edit -> verify non-sensitive settings reloaded, secret values NOT echoed, reset & clear works
    await card.getByRole('button', { name: '编辑' }).click();
    await dialog.locator('details.form-advanced summary').click();
    await expect(dialog.getByLabel(/^API 密钥/)).toHaveValue('');
    await expect(dialog.getByLabel(/受保护认证请求头/)).toHaveValue('');
    await expect(dialog).toContainText('已保存：x-tenant-secret');
    await expect(dialog.getByLabel(/自定义非敏感请求头/)).toHaveValue(/user-agent/i);
    await expect(dialog.getByLabel(/推理强度档位/)).toHaveValue('high');
    await expect(dialog.getByLabel(/受控扩展请求体/)).toHaveValue(/vendor_mode/);

    // Reset advanced fields + clear secret headers
    await dialog.getByRole('button', { name: '恢复默认高级项' }).click();
    await dialog.getByLabel(/清除全部已保存受保护请求头/).selectOption('on');
    await dialog.getByRole('button', { name: '保存' }).click();

    await expect(card).not.toContainText('受保护请求头');
    expect(errors).toEqual([]);
  } finally {
    const close = app.close();
    app.server.closeAllConnections();
    await close;
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
