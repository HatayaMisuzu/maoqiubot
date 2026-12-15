import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect } from '@playwright/test';
import { startServer } from '../server/index.ts';

const test = base.extend({
  workbench: async ({ page }, use) => {
    const dir = await mkdtemp(join(tmpdir(), 'maoqiu-home-ui-e2e-'));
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

test('T16 项目首页隐藏空栏目，封存后可按别名查阅，只有明确重启才恢复', async ({ page, workbench }) => {
  const { api, login, baseUrl } = workbench;
  const p = await api('/projects', { name: '长期活动空间', aliases: ['模型权益'] });
  const projectUrl = '/projects/' + p.id;
  await login();
  await page.goto(baseUrl + '/#home?project=' + p.id);
  const button = name => page.getByRole('button', { name, exact: true });
  await expect(button('封存项目')).toBeVisible();
  for (const name of ['资料', '最近进度', '当前要求']) {
    await expect(page.getByRole('heading', { name, exact: true })).toHaveCount(0);
  }
  const perform = async name => {
    await button(name).click();
    await page.locator('dialog[open]').getByRole('button', { name, exact: true }).click();
  };
  await perform('封存项目');
  await expect(button('重新启动项目')).toBeVisible();
  await page.goto(baseUrl + '/#home');
  await page.getByRole('searchbox', { name: '查找项目' }).fill('模型权益');
  await page.locator('.project-list').getByText(p.name).click();
  await expect(button('重新启动项目')).toBeVisible();
  await page.reload();
  await expect(button('重新启动项目')).toBeVisible();
  expect((await api(projectUrl)).state).toBe('archived');
  await perform('重新启动项目');
  await expect(button('暂停项目')).toBeVisible();
  const resumed = await api(projectUrl);
  expect(resumed.state).toBe('active');
  expect(resumed.spaceId).toBe(p.spaceId);
});

test('毛球之家升级 UI：个人空间真实模块、项目知识/来源/Bot视图、长集合分页、状态徽章与全类型检索', async ({ page, workbench }) => {
  const { api, login } = workbench;

  // Seed personal source & record
  await api('/submissions', {
    source: { title: '个人读书笔记原件', text: '数据库内核原理摘录', platform: 'notion' },
    records: [{ type: 'preference', factKey: 'personal-style', body: '总结保持简明要点优先', confirmation: 'user' }]
  });

  // Seed project with custom modules + 40 collection entries (tests pagination > 30) + conflicting records + source
  const proj = await api('/projects', { name: 'UI 验收知识空间' });
  const space = await api('/spaces/' + proj.spaceId);
  const colId = space.structure.collections[0].id;
  const pageId = space.structure.pages[0].id;
  await api('/spaces/' + proj.spaceId + '/changes', {
    expectedRevision: space.revision,
    mode: 'apply',
    operations: [
      { op: 'addBlock', pageId, block: { title: '知识与经验', type: 'knowledge', config: {} } },
      { op: 'addBlock', pageId, block: { title: '资料与来源', type: 'sources', config: {} } },
      { op: 'addBlock', pageId, block: { title: '关联 Bot 与任务', type: 'work-status', config: {} } }
    ]
  });
  await api('/submissions', {
    projectId: proj.id,
    source: { title: '架构评审纪要', text: '确认前后端分层与只读投影边界', platform: 'docs' },
    records: [{ type: 'decision', factKey: 'ui-paging', body: '集合长列表默认每页展示 30 条', confirmation: 'user' }]
  });
  for (let i = 1; i <= 35; i++) {
    await api(`/collections/${colId}/entries/upsert`, {
      sourceKey: `item:${i}`,
      values: { title: `情报条目 #${String(i).padStart(2, '0')}`, category: i % 2 === 0 ? 'AI' : '研发' },
      recordUserEdits: i === 1
    });
  }

  await page.setViewportSize({ width: 1366, height: 860 });
  await login();

  // 1. Open Personal Space and verify real knowledge & sources modules render (no empty project brief!)
  await page.goto(workbench.baseUrl + '/#home?project=personal');
  await expect(page.getByRole('heading', { name: '个人知识与记录' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '个人资料与来源' })).toBeVisible();
  await expect(page.getByText('总结保持简明要点优先')).toBeVisible();
  await expect(page.getByText('个人读书笔记原件')).toBeVisible();

  // 2. Open Project Space and verify new modules + collection pagination (35 items -> 2 pages)
  await page.goto(workbench.baseUrl + '/#home?project=' + encodeURIComponent(proj.id));
  await expect(page.getByRole('heading', { name: '知识与经验' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '资料与来源' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '关联 Bot 与任务' })).toBeVisible();
  await expect(page.getByText('架构评审纪要')).toBeVisible();
  await expect(page.getByText('第 1 / 2 页 · 共 35 条')).toBeVisible();

  // Click Next Page in collection table
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.getByText('第 2 / 2 页 · 共 35 条')).toBeVisible();

  // 3. Verify Search Dialog works across entries/records/sources with badges
  await page.getByRole('button', { name: '检索资料' }).click();
  await page.locator('dialog').getByLabel('关键词').fill('情报条目 #35');
  await page.locator('dialog').getByRole('button', { name: '查找' }).click();
  await expect(page.locator('dialog').getByText('情报条目 #35')).toBeVisible();
  await expect(page.locator('dialog').getByText('集合条目').first()).toBeVisible();
  await page.locator('dialog').getByRole('button', { name: '关闭' }).last().click();

  // 4. Verify Space Settings menu includes 编辑空间信息 and 导出空间分享索引（JSON，不含附件本体）
  await page.getByRole('button', { name: '空间设置' }).click();
  await expect(page.locator('dialog').getByRole('button', { name: '编辑空间信息' })).toBeVisible();
  await expect(page.locator('dialog').getByRole('button', { name: '导出空间分享索引（JSON，不含附件本体）' })).toBeVisible();
  await page.locator('dialog').getByRole('button', { name: '关闭' }).last().click();
});
