import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect } from '@playwright/test';
import { startServer } from '../server/index.ts';

const test = base.extend({
  workbench: async ({ page }, use) => {
    const dir = await mkdtemp(join(tmpdir(), 'maoqiu-mb-e2e-'));
    const provider = {
      name: 'mb-e2e-provider',
      async generate(prompt) {
        if (prompt.includes('文档小毛球')) {
          return { action: 'reply', text: '文档小毛球已按项目规范收到并回复！' };
        }
        return { action: 'reply', text: '毛球主控收到！' };
      }
    };
    const app = startServer({ port: 0, dataDir: dir, chat: true, chatProvider: provider });
    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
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
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      const close = app.close();
      app.server.closeAllConnections();
      await close;
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

test('多 Bot 完整 UI 端到端链路：创建小毛球、预授权、直聊、隔离记忆、共享规范、协作小组、交付物与归档删除', async ({ page, workbench }) => {
  const proj = await workbench.api('/projects', { name: 'E2E 多Bot项目' });
  await workbench.login();

  // Sidebar displays three clear sections: 毛球, 小毛球, Agent 毛球
  const sideList = page.locator('#side-list');
  await expect(sideList.locator('.main-bot-section .side-section-title')).toContainText('毛球');
  await expect(sideList.locator('.subbots-section .side-section-title')).toContainText('小毛球');
  await expect(sideList.locator('.work-bots-section .side-section-title')).toContainText('Agent 毛球');

  // 1. Configure Maoqiu pre-authorization for subbot management
  await sideList.locator('.subbots-section').getByRole('button', { name: '小毛球管理授权' }).click();
  const dialog = page.locator('#dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('毛球的小毛球管理授权');
  await dialog.getByLabel('总开关：允许毛球按以下边界自主管理小毛球').selectOption('on');
  await dialog.getByLabel('允许毛球按需创建新小毛球').selectOption('on');
  await dialog.getByRole('button', { name: '保存授权' }).click();
  await expect(dialog).toBeHidden();

  // 2. Create a subbot via UI authorized to the project + personal scope
  await sideList.locator('.subbots-section').getByRole('button', { name: '新建小毛球' }).first().click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('名称').fill('文档小毛球');
  await dialog.getByLabel('职责与角色设定').fill('负责整理和输出项目文档交付物');
  await dialog.getByLabel('E2E 多Bot项目').check();
  await dialog.getByRole('button', { name: '创建小毛球' }).click();
  await expect(dialog).toBeHidden();
  await expect(sideList.locator('.subbot-card')).toContainText('文档小毛球');

  // 3. Direct chat with subbot
  await expect(page.locator('#crumb')).toContainText('文档小毛球');
  await page.locator('#input').fill('你好，请确认你的文档职责');
  await page.locator('#input').press('Enter');
  await expect(page.locator('#content')).toContainText('文档小毛球已按项目规范收到并回复！');

  // 4. Add an isolated working memory for this subbot
  await page.locator('#tools').getByRole('button', { name: '工作记忆' }).click();
  await expect(dialog).toContainText('专属隔离工作记忆');
  await dialog.getByRole('button', { name: '新增记忆' }).click();
  await dialog.getByLabel('记忆内容').fill('E2E 文档标题统一用中文');
  await dialog.getByRole('button', { name: '保存' }).click();
  await expect(dialog).toContainText('E2E 文档标题统一用中文');
  await dialog.getByRole('button', { name: '关闭' }).last().click();

  // 5. Open project Home -> manage shared project specs, teams/supervision, and deliverables
  await page.goto(workbench.baseUrl + '/#home?project=' + encodeURIComponent(proj.id));
  await expect(page.locator('#heading')).toContainText('E2E 多Bot项目');

  // 5a. Shared project spec create & edit
  await page.locator('#tools').getByRole('button', { name: /共享规范/ }).click();
  await expect(dialog).toContainText('项目共享规范');
  await dialog.getByRole('button', { name: '新增共享规范' }).click();
  await dialog.getByLabel('标题').fill('发布质量规范');
  await dialog.getByLabel(/规范正文/).fill('所有交付物必须附带校验摘要。');
  await dialog.getByRole('button', { name: '创建规范' }).click();
  await expect(dialog).toContainText('发布质量规范');
  await expect(dialog).toContainText('v1');
  await dialog.getByRole('button', { name: '关闭' }).last().click();

  // 5b. Project team & supervision
  await page.locator('#tools').getByRole('button', { name: /协作小组/ }).click();
  await expect(dialog).toContainText('毛球监督总览');
  await dialog.getByRole('button', { name: '新建小组' }).click();
  await dialog.getByLabel('小组名称').fill('文档验收组');
  await dialog.getByLabel(/文档小毛球/).check();
  await dialog.getByRole('button', { name: '创建小组' }).click();
  await expect(dialog).toContainText('文档验收组');
  await dialog.getByRole('button', { name: '关闭' }).last().click();

  // 5c. Create, preview & verify real DOCX deliverable
  await page.locator('#tools').getByRole('button', { name: /交付物/ }).click();
  await expect(dialog).toContainText('项目交付物');
  await dialog.getByRole('button', { name: '新建交付物' }).click();
  await dialog.getByLabel('交付物标题').fill('E2E 阶段汇报');
  await dialog.getByLabel('文件格式').selectOption('docx');
  await dialog.getByLabel(/内容/).fill('# 阶段汇报\n\n已完成多 Bot 升级并通过验收。');
  await dialog.getByRole('button', { name: '生成并校验' }).click();
  await expect(dialog).toContainText('E2E 阶段汇报');
  await expect(dialog).toContainText('DOCX');
  await dialog.getByRole('button', { name: '预览' }).click();
  await expect(dialog).toContainText('已完成多 Bot 升级并通过验收');
  await dialog.getByRole('button', { name: '返回列表' }).click();
  await dialog.getByRole('button', { name: '关闭' }).last().click();

  // 6. Verify Automation center allows selecting subbot as executor
  await page.goto(workbench.baseUrl + '/#automation');
  await page.locator('#tools').getByRole('button', { name: '新建自动计划' }).click();
  await expect(dialog.locator('label.field', { has: page.locator('.field-label', { hasText: /^执行 Bot$/ }) }).locator('select')).toContainText('文档小毛球');
  await dialog.getByRole('button', { name: '取消' }).click();

  // 7. Archive -> Impact preview -> Delete subbot via UI
  await page.goto(workbench.baseUrl + '/#chat');
  await sideList.locator('.subbot-card').getByRole('button', { name: '小毛球设置' }).click();
  await expect(dialog).toContainText('小毛球设置 · 文档小毛球');
  await dialog.getByRole('button', { name: '归档' }).click();
  const confirm = page.locator('#confirm-dialog');
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: '确认归档' }).click();
  await expect(dialog).toContainText('已归档');

  await dialog.getByRole('button', { name: '删除小毛球' }).click();
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('1 条（保留不删）');
  await confirm.getByRole('button', { name: '确认删除' }).click();
  await expect(dialog).toBeHidden();
  await expect(sideList.locator('.subbot-card')).toHaveCount(0);
});
