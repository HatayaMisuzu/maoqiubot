import { fail, required } from '../../db/index.ts'
import { calculate, dailyAction } from '../daily.ts'
import {
  cancelSchedule,
  createSchedule,
  deleteSchedule,
  getSchedule,
  listOccurrences,
  listSchedules,
  pauseSchedule,
  resumeSchedule,
  updateSchedule
} from '../../automation/index.ts'
import { createGoal, deleteGoal, getGoal, listGoals, pauseGoal, resumeGoal, stopGoal, updateGoal } from '../../goals/index.ts'
import { define, scopeId, type Tool } from './shared.ts'

export const automationGoalsTools: Tool[] = [
  define('utility_clock', '查询工作台当前时间（含 UTC 和上海时区）', {}, [], {
    execute: () => ({
      utc: new Date().toISOString(),
      shanghai: new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', timeZone: 'Asia/Shanghai' }).format(new Date())
    }),
    public: true
  }),
  define('utility_calculate', '精确计算四则运算和括号内小数，返回小数及精确分数', { expression: 'string' }, ['expression'], {
    public: true,
    execute: (_c, a) => calculate(a.expression)
  }),
  define(
    'utility_daily',
    '查询、创建、修改或处理当前范围的待办和提醒。dueAt 使用含时区的 ISO 时间。',
    { action: 'string', id: 'string', kind: 'string', body: 'string', dueAt: 'string', expectedRevision: 'integer' },
    ['action'],
    {
      confirm: a => a.action !== 'list',
      execute: (c, a) => dailyAction(c.db, c.thread, a)
    }
  ),
  define(
    'automation_manage',
    '查询、创建、修改、暂停、恢复、取消、删除或查看自动任务计划（单次、Cron周期、间隔、条件、事件；可指定 executorBotId 由毛球或小毛球执行）。创建与修改需用户确认。',
    {
      action: 'string',
      id: 'string',
      name: 'string',
      actionKind: 'string',
      instruction: 'string',
      triggerKind: 'string',
      triggerConfig: 'object',
      actionConfig: 'object',
      timezone: 'string',
      misfirePolicy: 'string',
      overlapPolicy: 'string',
      notifyPolicy: 'string',
      maxCatchUp: 'integer',
      maxQueued: 'integer',
      workThreadId: 'string',
      budgetConfig: 'object',
      budgetPreset: 'string',
      expectedRevision: 'integer',
      allowDelegate: 'boolean',
      allowedTools: 'array',
      modelId: 'string',
      expiresAt: 'string',
      executorBotId: 'string',
      confirm: 'boolean'
    },
    ['action'],
    {
      allowed: c => c.actor === 'user',
      confirm: a => !['list', 'get', 'history'].includes(String(a.action)),
      execute: (c, a) => {
        const action = String(a.action)
        if (action === 'list') return { items: listSchedules(c.db, { projectId: c.thread.projectId ?? null, hasProjectFilter: true }) }
        if (action === 'create')
          return createSchedule(
            c.db,
            c.dir,
            { ...a, originThreadId: c.thread.id, projectId: c.thread.projectId ?? null, sourceMessageId: c.current.id },
            { actor: c.actor === 'user' ? 'user' : 'system', plugins: c.plugins }
          )
        const scheduleId = required(a.id, '计划 ID')
        const schedule = getSchedule(c.db, scheduleId)
        if (schedule.projectId !== (c.thread.projectId ?? null)) fail('自动任务计划不在当前话题范围内', 403)
        if (action === 'get') return schedule
        if (action === 'history') return listOccurrences(c.db, scheduleId)
        if (action === 'update') return updateSchedule(c.db, scheduleId, a, { dir: c.dir, plugins: c.plugins })
        if (action === 'pause') return pauseSchedule(c.db, scheduleId, a.expectedRevision)
        if (action === 'resume') return resumeSchedule(c.db, scheduleId, a.expectedRevision)
        if (action === 'cancel') return cancelSchedule(c.db, scheduleId, { expectedRevision: a.expectedRevision })
        if (action === 'delete') return deleteSchedule(c.db, scheduleId, a.confirm === true)
        fail('不支持的自动任务操作')
      }
    }
  ),
  define(
    'goal_manage',
    '查询、创建、调整、暂停、恢复或停止持续推进目标（支持 goal/iteration/watch 模式，可指定 executorBotId 与 teamId）。变更操作需用户确认。',
    {
      action: 'string',
      id: 'string',
      title: 'string',
      goalText: 'string',
      mode: 'string',
      acceptanceCriteria: 'array',
      acceptanceChecks: 'array',
      constraints: 'array',
      allowedInstances: 'array',
      budgetConfig: 'object',
      notifyPolicy: 'string',
      maxNoProgress: 'integer',
      appendInstruction: 'string',
      watchTrigger: 'object',
      executorBotId: 'string',
      teamId: 'string',
      expectedRevision: 'integer',
      confirm: 'boolean'
    },
    ['action'],
    {
      allowed: c => c.actor === 'user',
      confirm: a => !['list', 'get'].includes(String(a.action)),
      execute: (c, a) => {
        const action = String(a.action)
        if (action === 'list') return { items: listGoals(c.db, { projectId: c.thread.projectId ?? null, hasProjectFilter: true }) }
        if (!['list', 'create'].includes(action) && getGoal(c.db, required(a.id, '目标 ID')).projectId !== scopeId(c)) {
          fail('持续目标不在当前范围内', 403)
        }
        if (action === 'get') return getGoal(c.db, required(a.id, '目标 ID'))
        if (action === 'create')
          return createGoal(
            c.db,
            c.dir,
            { ...a, originThreadId: c.thread.id, projectId: c.thread.projectId ?? null, sourceMessageId: c.current.id },
            { actor: c.actor === 'user' ? 'user' : 'system' }
          )
        if (action === 'update') return updateGoal(c.db, required(a.id, '目标 ID'), a, { actor: c.actor === 'user' ? 'user' : 'system' })
        if (action === 'pause') return pauseGoal(c.db, required(a.id, '目标 ID'), a.expectedRevision)
        if (action === 'resume') return resumeGoal(c.db, required(a.id, '目标 ID'), a.expectedRevision)
        if (action === 'stop') return stopGoal(c.db, required(a.id, '目标 ID'), a.expectedRevision)
        if (action === 'delete') return deleteGoal(c.db, required(a.id, '目标 ID'), a.confirm === true)
        fail('不支持的持续目标操作')
      }
    }
  )
]
