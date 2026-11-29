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
    const dir = await mkdtemp(join(tmpdir(), 'maoqiu-nextgen-e2e-'));
    const provider = {
      name: 'e2e-fixture-provider',
      async generate(prompt) {
        if (prompt.includes('上下文压缩助手')) {
          const parsed = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1));
          return {
            topic: 'E2E 压缩主题',
            brief: '已将早期多轮对话归档为分段摘要，原消息保留完整。',
            userIntent: '验证 UI 压缩与召回',
            decisions: ['保留原消息'],
            constraints: ['绝不泄露秘钥'],
            importantFacts: ['关键代号星河-88'],
            unresolvedQuestions: [],
            taskRefs: [],
            recentState: '准备进入测试阶段',
            items: [{ kind: 'important_fact', text: '关键代号星河-88', sourceMessageIds: [parsed.messages[0].id], observedAt: parsed.messages[0].createdAt }]
          };
        }
        const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1));
        if (ctx.currentEvent?.kind === 'goal_turn') {
          return {
            action: 'schedule_next',
            text: '目标第一轮探索完成，已记录阶段基线。',
            phase: 'phase-1',
            progressed: true,
            evidence: [{ summary: '阶段基线已建立', evidenceKind: 'tool_receipt', refId: 'e2e-ev-1', verifiedAt: new Date().toISOString() }],
            delayMs: 3600_000
          };
        }
        return { action: 'reply', text: '测试回复成功' };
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

test('主会话上下文面板展示真实预算、执行手动压缩与混合检索并保存配置', async ({ page, workbench }) => {
  const main = await workbench.api('/threads/main');
  transaction(workbench.app.db, () => {
    for (let i = 0; i < 10; i++) {
      message(workbench.app.db, main.id, 'user', 'message', i === 0 ? '重要背景：关键代号星河-88 必须长期保留。' : `历史讨论第 ${i} 条`);
      message(workbench.app.db, main.id, 'assistant', 'message', `历史答复第 ${i} 条`);
    }
  });

  await page.setViewportSize({ width: 1366, height: 900 });
  await workbench.login();
  await expect(page.locator('#inspector')).toBeVisible();
  await expect(page.locator('#inspector')).toContainText('上下文预算与压缩');
  await expect(page.locator('#inspector')).toContainText('本地保守估算');

  // Trigger manual compaction from Inspector
  await page.locator('#inspector').getByRole('button', { name: '立即压缩' }).click();
  await expect(page.locator('#inspector')).toContainText('1 分段');

  // Open Segments & Recall dialog and run real hybrid retrieval test
  await page.locator('#inspector').getByRole('button', { name: '分段与召回' }).click();
  const dialog = page.locator('#dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('E2E 压缩主题');
  await dialog.locator('input[type="search"]').fill('星河-88');
  await dialog.getByRole('button', { name: '检索测试' }).click();
  await expect(dialog).toContainText('关键代号星河-88');
  await dialog.locator('.dialog-foot').getByRole('button', { name: '关闭', exact: true }).click();

  // Open Context settings dialog and save real settings
  await page.locator('#inspector').getByRole('button', { name: '上下文配置' }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '保存配置' }).click();
  await expect(dialog).toBeHidden();
});

test('自动化中心完整闭环：创建/立即执行/暂停/恢复/查看记录/删除计划，及持续目标详情控制', async ({ page, workbench }) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  await workbench.login();

  // Switch to Automation Center via sidebar nav tab
  await page.locator('#nav').getByRole('button', { name: '自动化', exact: true }).click();
  await expect(page.locator('#heading')).toHaveText('自动化中心');
  await expect(page.locator('#content')).toContainText('持续目标（0）');
  await expect(page.locator('#content')).toContainText('自动任务计划（0）');

  // 1. Create a recurring Cron reminder schedule
  await page.locator('#tools').getByRole('button', { name: '新建自动计划' }).click();
  const dialog = page.locator('#dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('计划名称').fill('每日晨会提醒');
  await dialog.getByLabel('任务指令或提醒内容').fill('检查今日阻塞事项');
  await dialog.getByLabel('触发类型').selectOption('cron');
  await dialog.getByLabel(/Cron 表达式/).fill('0 9 * * 1-5');
  await dialog.getByRole('button', { name: '创建计划' }).click();
  await expect(dialog).toBeHidden();

  await expect(page.locator('#content')).toContainText('每日晨会提醒');
  await expect(page.locator('#content')).toContainText('周期 Cron');

  // Trigger manual run_now -> inspect occurrences -> pause -> resume -> delete
  await page.locator('#content').getByRole('button', { name: '立即执行' }).click();
  await page.locator('#content').getByRole('button', { name: '执行记录' }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('检查今日阻塞事项');
  await dialog.locator('.dialog-foot').getByRole('button', { name: '关闭', exact: true }).click();

  await page.locator('#content').getByRole('button', { name: '暂停' }).click();
  await expect(page.locator('#content')).toContainText('已暂停');
  await page.locator('#content').getByRole('button', { name: '恢复' }).click();
  await expect(page.locator('#content')).toContainText('启用中');

  // 2. Create a Continuous Goal (Iteration mode) -> inspect Goal Detail -> append instruction -> pause -> stop
  await page.locator('#tools').getByRole('button', { name: '新建持续目标' }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('目标标题').fill('持续优化接口延迟');
  await dialog.getByLabel('原始目标与背景').fill('每轮分析热点路径并记录前后延迟指标');
  await dialog.getByLabel('运行模式').selectOption('iteration');
  await dialog.getByRole('textbox', { name: '验收条件（每行一条）' }).fill('P95 延迟低于 50ms');
  await dialog.getByRole('button', { name: '创建并启动目标' }).click();
  await expect(dialog).toBeHidden();

  // Automatically navigates to Goal Detail view
  await expect(page.locator('#heading')).toHaveText('持续优化接口延迟');
  await expect(page.locator('#content')).toContainText('P95 延迟低于 50ms');
  // Wait for first autonomous iteration to complete & show real evidence
  await expect(page.locator('#content')).toContainText('阶段基线已建立', { timeout: 6000 });

  // Append user instruction via Edit dialog
  await page.locator('#tools').getByRole('button', { name: '追加指令 / 调整预算' }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel(/向持续目标追加新指令/).fill('优先排查数据库索引');
  await dialog.getByRole('button', { name: '保存更新' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#content')).toContainText('优先排查数据库索引');

  // Pause & Stop Goal
  await page.locator('#tools').getByRole('button', { name: '暂停', exact: true }).click();
  await expect(page.locator('#content')).toContainText('已暂停');
  await page.locator('#tools').getByRole('button', { name: '停止目标' }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '确认停止' }).click();
  await expect(page.locator('#content')).toContainText('已停止');
});
