import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect } from '@playwright/test';
import { startServer } from '../server/index.ts';
import { message } from '../server/tasks/index.ts';
import { transaction } from '../server/db/index.ts';

const test = base.extend({
  workbench: async ({ page }, use) => {
    const dir = await mkdtemp(join(tmpdir(), 'maoqiu-nextgen-e2e-'));
    const workspace = await mkdtemp(join(tmpdir(), 'maoqiu-nextgen-workspace-e2e-'));
    const modelCalls = [];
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
        modelCalls.push(ctx.currentEvent);
        if (ctx.currentEvent?.kind === 'goal_turn') {
          if (ctx.currentEvent.title === '拒绝虚构测试证据') {
            return {
              action: 'propose_complete', text: '模型声称测试已通过',
              phase: 'reported-complete',
              evidence: [{ summary: '不存在的测试结果', evidenceKind: 'test_exit', refId: 'e2e-missing-test', exitCode: 0 }]
            };
          }
          if (ctx.currentEvent.title === '自动核对真实交付文件') {
            if (!ctx.toolResults?.length) return {
              action: 'tool', tool: 'local_files_read', arguments: JSON.stringify({ root: 0, path: 'deliverable.txt' })
            };
            return { action: 'propose_complete', text: '本机交付文件已读取。' };
          }
          if (!ctx.toolResults?.length) {
            return { action: 'tool', tool: 'home_record_save', arguments: JSON.stringify({ type: 'note', body: '阶段基线已建立：本轮已保存实际观察记录，P95 指标仍待测量。' }) };
          }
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
      await use({ api, app, baseUrl, modelCalls, workspace, login: () => page.goto(baseUrl + '/login?ticket=' + app.ticket) });
      expect(errors).toEqual([]);
    } finally {
      const close = app.close();
      app.server.closeAllConnections();
      await close;
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
  // Inspector defaults closed for a clean chat canvas, and opens smoothly on click
  await expect(page.locator('#inspector')).toBeHidden();
  await page.locator('#inspector-btn').click();
  await expect(page.locator('#inspector')).toBeVisible();
  await expect(page.locator('#inspector')).toContainText('上下文预算与压缩');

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

  // Expand folded technical details to verify manual telemetry & context settings remain accessible
  await page.locator('#inspector').getByText('技术详情与手动配置').click();
  await expect(page.locator('#inspector')).toContainText('本地保守估算');
  await page.locator('#inspector').getByRole('button', { name: '上下文配置' }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '保存配置' }).click();
  await expect(dialog).toBeHidden();
});

test('自动化中心完整闭环：创建/立即执行/暂停/恢复/查看记录/删除计划，及持续目标详情控制', async ({ page, workbench }) => {
  const project = await workbench.api('/projects', { name: '持续目标观察项目' });
  await workbench.api('/chat/policy', { homeContent: true });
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
  await dialog.getByLabel('所属项目范围').selectOption(project.id);
  await dialog.getByRole('textbox', { name: '验收条件（每行一条）' }).fill('P95 延迟低于 50ms');
  await dialog.getByRole('button', { name: '创建并启动目标' }).click();
  await expect(dialog).toBeHidden();

  // Automatically navigates to Goal Detail view
  await expect(page.locator('#heading')).toHaveText('持续优化接口延迟');
  await expect(page.locator('#content')).toContainText('P95 延迟低于 50ms');
  // The host must verify a real saved record; the model's nonexistent reference
  // remains an unverified claim and cannot stand in for that record.
  const evidenceCard = page.locator('#content section.record').filter({ hasText: '已核对成果与证据' });
  await expect(evidenceCard).toContainText('工具 home_record_save 返回可核对回执', { timeout: 6000 });
  const goalId = new URLSearchParams((await page.evaluate(() => location.hash)).split('?')[1]).get('goal');
  const goal = await workbench.api('/goals/' + goalId);
  const recordEvidence = goal.evidenceRefs.find(ev => ev.evidenceKind === 'home_record');
  expect(recordEvidence).toBeTruthy();
  const savedRecord = await workbench.api('/records/' + recordEvidence.refId);
  expect(savedRecord.body).toContain('阶段基线已建立');
  expect(savedRecord.projectId).toBe(project.id);
  expect(goal.evidenceRefs.some(ev => ev.refId === 'e2e-ev-1')).toBe(false);
  expect(goal.handoffs.some(h => h.unverifiedClaims.some(c => c.summary === '阶段基线已建立'))).toBe(true);
  expect(goal.status).toBe('waiting_schedule');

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

test('目标详情拒绝将不存在的模型测试引用显示为已核对成果或完成目标', async ({ page, workbench }) => {
  await workbench.login();
  await page.locator('#nav').getByRole('button', { name: '自动化', exact: true }).click();
  await page.locator('#tools').getByRole('button', { name: '新建持续目标' }).click();
  const dialog = page.locator('#dialog');
  await dialog.getByLabel('目标标题').fill('拒绝虚构测试证据');
  await dialog.getByLabel('原始目标与背景').fill('只有真实测试回执才能通过验收');
  await dialog.getByRole('textbox', { name: '验收条件（每行一条）' }).fill('测试通过');
  await dialog.getByRole('button', { name: '创建并启动目标' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#heading')).toHaveText('拒绝虚构测试证据');
  await expect(page.locator('#content')).toContainText('尚未收集到可核对的验收证据');
  await expect(page.locator('#content')).toContainText('已核对成果与证据（0）');
  const goalId = new URLSearchParams((await page.evaluate(() => location.hash)).split('?')[1]).get('goal');
  const goal = await workbench.api('/goals/' + goalId);
  expect(goal.status).toBe('blocked');
  expect(goal.evidenceRefs).toEqual([]);
  expect(goal.linkedTasks).toEqual([]);
  expect(goal.handoffs.some(h => h.unverifiedClaims.some(c => c.summary === '不存在的测试结果'))).toBe(true);
});

test('目标自动核对用户指定的真实文件并显示完成，无须人工验收', async ({ page, workbench }) => {
  await writeFile(join(workbench.workspace, 'deliverable.txt'), 'User-authorized real delivery\n');
  await workbench.api('/chat/policy', { readRoots: [workbench.workspace] });
  await workbench.login();
  await page.locator('#nav').getByRole('button', { name: '自动化', exact: true }).click();
  await page.locator('#tools').getByRole('button', { name: '新建持续目标' }).click();
  const dialog = page.locator('#dialog');
  await dialog.getByLabel('目标标题').fill('自动核对真实交付文件');
  await dialog.getByLabel('原始目标与背景').fill('读取用户指定的交付文件');
  await dialog.getByRole('textbox', { name: '验收条件（每行一条）' }).fill('交付文本可读');
  await dialog.locator('details.form-advanced > summary').click();
  await dialog.getByLabel('自动验收规则（可选 JSON）').fill(JSON.stringify([
    { criterion: '交付文本可读', kind: 'file', path: 'deliverable.txt' }
  ]));
  await dialog.getByRole('button', { name: '创建并启动目标' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#heading')).toHaveText('自动核对真实交付文件');
  await expect(page.locator('#content')).toContainText('宿主核对 · 满足');
  const goalId = new URLSearchParams((await page.evaluate(() => location.hash)).split('?')[1]).get('goal');
  const goal = await workbench.api('/goals/' + goalId);
  expect(goal.status).toBe('completed');
  expect(goal.acceptanceResults[0]).toMatchObject({ criterion: '交付文本可读', status: 'verified', met: true });
  expect(goal.evidenceRefs).toEqual(expect.arrayContaining([expect.objectContaining({ evidenceKind: 'file_read', refId: goal.acceptanceResults[0].refId })]));
  const thread = await workbench.api('/threads/' + goal.workThreadId);
  expect(thread.messages.some(message => message.id === goal.acceptanceResults[0].refId && message.role === 'system' && message.kind === 'tool')).toBe(true);
  expect(thread.messages.some(message => message.kind === 'review')).toBe(false);
});

test('编辑自动计划执行方式双向生效：改提醒后不调用模型，改执行后建立工作话题', async ({ page, workbench }) => {
  await workbench.login();
  await page.locator('#nav').getByRole('button', { name: '自动化', exact: true }).click();
  await page.locator('#tools').getByRole('button', { name: '新建自动计划' }).click();
  const dialog = page.locator('#dialog');
  await dialog.getByLabel('计划名称').fill('执行方式切换回归');
  await dialog.getByLabel('任务指令或提醒内容').fill('验证实际执行方式');
  await dialog.getByLabel('执行方式').selectOption('agent_turn');
  await dialog.getByRole('button', { name: '创建计划' }).click();
  await expect(dialog).toBeHidden();
  const scheduleCard = page.locator('#content article.record').filter({ hasText: '执行方式切换回归' });
  const created = (await workbench.api('/automations/schedules')).items.find(s => s.name === '执行方式切换回归');
  expect(created.actionKind).toBe('agent_turn');
  expect(created.workThreadId).toBeTruthy();

  await scheduleCard.getByRole('button', { name: '编辑', exact: true }).click();
  await dialog.getByLabel('执行方式').selectOption('reminder');
  await dialog.getByRole('button', { name: '保存修改' }).click();
  await expect(dialog).toBeHidden();
  const reminder = await workbench.api('/automations/schedules/' + created.id);
  expect(reminder.actionKind).toBe('reminder');
  expect(reminder.workThreadId).toBeNull();
  const callsBeforeReminder = workbench.modelCalls.length;
  await scheduleCard.getByRole('button', { name: '立即执行', exact: true }).click();
  await expect.poll(async () => (await workbench.api('/automations/schedules/' + created.id + '/occurrences')).items.filter(o => o.status === 'completed').length).toBe(1);
  expect(workbench.modelCalls.length).toBe(callsBeforeReminder);

  await scheduleCard.getByRole('button', { name: '编辑', exact: true }).click();
  await dialog.getByLabel('执行方式').selectOption('agent_turn');
  await dialog.getByRole('button', { name: '保存修改' }).click();
  await expect(dialog).toBeHidden();
  const agent = await workbench.api('/automations/schedules/' + created.id);
  expect(agent.actionKind).toBe('agent_turn');
  expect(agent.workThreadId).toBeTruthy();
  expect(agent.workThreadId).not.toBe(created.workThreadId);
  await scheduleCard.getByRole('button', { name: '立即执行', exact: true }).click();
  await expect.poll(async () => (await workbench.api('/automations/schedules/' + created.id + '/occurrences')).items.filter(o => o.status === 'completed').length).toBe(2);
  expect(workbench.modelCalls.filter(ev => ev?.kind === 'automation_turn')).toHaveLength(1);
  const execution = await workbench.api('/threads/' + agent.workThreadId);
  expect(execution.messages.some(m => m.text === '测试回复成功')).toBe(true);
});

test('托管详情只读显示阶段、依赖与授权终点，交回后不再推进', async ({page,workbench})=>{
  const origin = await workbench.api('/threads',{title:'托管来源'})
  const g = await workbench.api('/goals',{
    title:'分工现场',originThreadId:origin.id,modelId:'fixture',startImmediately:false,
    allowedInstances:['worker'],acceptanceCriteria:['可读成果'],
    management:{ endpoint:'仅交付预览',checkpoints:[{decision:'确认兼容路线',impact:'决定文件格式'}],
      assignments:[{id:'source',stage:0,instanceId:'worker',objective:'收集',deliverable:'来源清单'},
        {id:'output',stage:1,instanceId:'worker',objective:'汇总',deliverable:'预览',dependsOn:['source']}] }
  })
  await workbench.login()
  await page.goto(workbench.baseUrl+'/#automation?goal='+g.id)
  await expect(page.locator('#heading')).toHaveText('分工现场')
  for (const text of ['仅交付预览','确认兼容路线','依赖 source']) await expect(page.locator('#content')).toContainText(text)
  expect((await workbench.api('/goals/'+g.id)).status).toBe('draft')
  await page.locator('#tools').getByText('交回普通委派').click()
  await page.getByRole('dialog').getByRole('button',{name:'交回普通委派'}).click()
  await expect(page.locator('#content')).toContainText('已交回普通委派')
  await expect(page.locator('#tools').getByText('恢复')).toHaveCount(0)
  expect(workbench.modelCalls.length).toBe(0)
})
