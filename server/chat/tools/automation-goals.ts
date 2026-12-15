import { fail, required } from '../../db/primitives.ts'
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
import {
  createGoal,
  deleteGoal,
  getGoal,
  listGoals,
  pauseGoal,
  resumeGoal,
  releaseGoal,
  spawnSubgoalFromMaintenance,
  stopGoal,
  updateGoal
} from '../../goals/index.ts'
import { one } from '../../db/primitives.ts'
import { resumeProject, stopScopeWork } from '../../tasks/stop-scope.ts'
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
      spaceDelivery: 'object',
      webSearch: 'object',
      paused: 'boolean',
      deferSchedule: 'boolean',
      deferUntilGoalAccepted: 'string',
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
        if (action === 'resume') return resumeSchedule(c.db, scheduleId, a.expectedRevision, Date.now(), { dir: c.dir, plugins: c.plugins })
        if (action === 'cancel') return cancelSchedule(c.db, scheduleId, { expectedRevision: a.expectedRevision })
        if (action === 'delete') return deleteSchedule(c.db, scheduleId, a.confirm === true)
        fail('不支持的自动任务操作')
      }
    }
  ),
  define(
    'goal_manage',
    '查询、创建、调整、暂停、恢复或停止持续推进目标（支持 goal/iteration/watch 模式，可指定 executorBotId 与 teamId）。变更操作需用户确认。一次性托管 create 需独立工作 modelId、allowedInstances、acceptanceCriteria 与相应 acceptanceChecks (file/path、test/command、metric、model)，management={endpoint,exclusions,materials,checkpoints:[{decision,impact}],assignments:[{id,instanceId,taskType,capabilities,requiredTools,objective,deliverable,path,targetVersion,stage,writeScope,dependsOn}]}。未指定实例时从授权集合按资源中心实测路由。先核对工作区与版本，按依赖顺序，path 为产物相对路径，writeScope 为互斥目录或 readonly。阶段从0开始，默认无中途判断，至多2个，更多需 exception=greenfield/research/user_stages。接管原任务只传 taskId 和 management.endpoint，不重复派发。release 交还控制并保留运行，pause 暂停推进。',
    {
      action: 'string',
      id: 'string',
      title: 'string',
      goalText: 'string',
      modelId: 'string',
      management: 'object',
      taskId: 'string',
      mode: 'string',
      acceptanceCriteria: 'array',
      acceptanceChecks: 'array',
      constraints: 'array',
      allowedInstances: 'array',
      allowedTools: 'array',
      budgetConfig: 'object',
      notifyPolicy: 'string',
      maxNoProgress: 'integer',
      startImmediately: 'boolean',
      appendInstruction: 'string',
      watchTrigger: 'object',
      maintenancePolicy: 'object',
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
        if (action === 'release') return releaseGoal(c.db, required(a.id, '目标 ID'), a.expectedRevision)
        if (
          action === 'create' &&
          a.management &&
          (!Array.isArray(a.allowedInstances) || a.allowedInstances.some((id: string) => !c.allowedInstances.some(i => i.id === id)))
        )
          fail('托管执行者必须在当前话题授权范围内', 403)
        if (action === 'get') return getGoal(c.db, required(a.id, '目标 ID'))
        if (action === 'create')
          return createGoal(
            c.db,
            c.dir,
            { ...a, originThreadId: c.thread.id, projectId: c.thread.projectId ?? null, sourceMessageId: c.current.id },
            { actor: c.actor === 'user' ? 'user' : 'system', plugins: c.plugins }
          )
        if (action === 'update')
          return updateGoal(
            c.db,
            required(a.id, '目标 ID'),
            { ...a, sourceMessageId: c.current.id },
            { actor: c.actor === 'user' ? 'user' : 'system' }
          )
        if (action === 'pause') return pauseGoal(c.db, required(a.id, '目标 ID'), a.expectedRevision)
        if (action === 'resume') return resumeGoal(c.db, required(a.id, '目标 ID'), a.expectedRevision)
        if (action === 'stop') return stopGoal(c.db, required(a.id, '目标 ID'), a.expectedRevision)
        if (action === 'delete') return deleteGoal(c.db, required(a.id, '目标 ID'), a.confirm === true)
        fail('不支持的持续目标操作')
      }
    }
  ),
  define(
    'goal_maintenance_action',
    '供已授权长期维护目标在父委托权限子集内派生有限子目标或调整下次复查唤醒时间。禁止扩权、跨项目或创建高频轮询。',
    {
      action: 'string',
      title: 'string',
      goalText: 'string',
      acceptanceCriteria: 'array',
      constraints: 'array',
      allowedInstances: 'array',
      allowedTools: 'array',
      budgetConfig: 'object',
      wakeAt: 'string',
      delayMs: 'integer'
    },
    ['action'],
    {
      allowed: c => c.actor === 'system' && c.principal?.backgroundAuth?.sourceKind === 'goal',
      confirm: false,
      execute: (c, a) => {
        const bg = c.principal?.backgroundAuth
        if (!bg || bg.sourceKind !== 'goal') fail('仅长期维护目标可在后台执行内部受托操作', 403)
        const action = String(a.action)
        const nowMs = c.clock ? c.clock() : Date.now()
        if (action === 'spawn_subgoal') {
          return spawnSubgoalFromMaintenance(
            c.db,
            c.dir,
            bg.sourceId,
            {
              title: required(a.title, '子目标标题'),
              goalText: required(a.goalText, '子目标内容'),
              acceptanceCriteria: Array.isArray(a.acceptanceCriteria) ? (a.acceptanceCriteria as string[]) : undefined,
              constraints: Array.isArray(a.constraints) ? (a.constraints as string[]) : undefined,
              allowedInstances: Array.isArray(a.allowedInstances) ? (a.allowedInstances as string[]) : undefined,
              allowedTools: Array.isArray(a.allowedTools) ? (a.allowedTools as string[]) : undefined,
              budgetConfig: a.budgetConfig && typeof a.budgetConfig === 'object' ? a.budgetConfig : undefined
            },
            { nowMs, plugins: c.plugins }
          )
        }
        if (action === 'schedule_wake') {
          const live = one(c.db, 'SELECT status, revision, maintenancePolicy FROM goals WHERE id=?', bg.sourceId)
          if (!live || live.status !== 'running' || Number(live.revision) !== bg.sourceRevision) {
            fail('父目标状态或版本已变化', 409)
          }
          const mp = live.maintenancePolicy ? JSON.parse(String(live.maintenancePolicy)) : null
          if (!mp?.enabled) fail('当前目标未启用长期维护策略', 403)
          let targetMs: number
          if (typeof a.wakeAt === 'string' && a.wakeAt.trim()) {
            targetMs = Date.parse(a.wakeAt)
            if (!Number.isFinite(targetMs)) fail('wakeAt 须为合法 ISO 时间')
          } else if (typeof a.delayMs === 'number' && Number.isFinite(a.delayMs)) {
            if (a.delayMs < 60_000 || a.delayMs > 30 * 24 * 60 * 60_000) {
              fail('后台自主复查间隔须在 60 秒到 30 天之间（禁止高频轮询）', 403)
            }
            targetMs = nowMs + a.delayMs
          } else {
            fail('需要指定 wakeAt 或 delayMs')
          }
          const nextIso = new Date(Math.max(nowMs + 60_000, targetMs)).toISOString()
          mp.nextReviewAt = nextIso
          c.db
            .prepare('UPDATE goals SET maintenancePolicy=?, updatedAt=? WHERE id=?')
            .run(JSON.stringify(mp), new Date(nowMs).toISOString(), bg.sourceId)
          return { goalId: bg.sourceId, nextReviewAt: nextIso }
        }
        fail('不支持的长期维护受托操作')
      }
    }
  ),
  define(
    'project_work_stop',
    '按范围停止。先放着用 pause，明确停止长期项目用 archive 封存，保留资料。只停子任务、目标或计划用 stop 并给出对应 ID。仅用户明确重启整个项目时用 resume，查阅无需恢复。回执 verifiedClear=false 表示停止待核对。',
    {
      mode: 'string',
      goalId: 'string',
      taskId: 'string',
      runId: 'string',
      scheduleId: 'string',
      reason: 'string'
    },
    [],
    {
      public: true,
      allowed: c => c.actor === 'user',
      confirm: a => a.mode === 'resume',
      execute: (c, a) => {
        const mode = a.mode ?? 'stop'
        if (!['stop', 'pause', 'archive', 'resume'].includes(mode)) fail('请选择 stop、pause、archive 或 resume')
        if (mode === 'resume') {
          if (a.goalId || a.taskId || a.scheduleId || a.runId) fail('请使用对应对象的恢复工具，不能借此重启整个项目')
          return resumeProject(c.db, c.dir, required(c.thread.projectId, '项目 ID'), { plugins: c.plugins, nowMs: c.clock?.() })
        }
        const input = {
          projectId: c.thread.projectId ?? null,
          goalId: typeof a.goalId === 'string' && a.goalId.trim() ? a.goalId.trim() : null,
          taskId: typeof a.taskId === 'string' && a.taskId.trim() ? a.taskId.trim() : null,
          runId: typeof a.runId === 'string' && a.runId.trim() ? a.runId.trim() : null,
          scheduleId: typeof a.scheduleId === 'string' && a.scheduleId.trim() ? a.scheduleId.trim() : null,
          mode: mode as 'stop' | 'pause' | 'archive',
          reason: typeof a.reason === 'string' ? a.reason : undefined,
          excludeMessageId: c.current?.id ? String(c.current.id) : null
        }
        if (c.stopScopeWork) return c.stopScopeWork(input)
        return stopScopeWork(c.db, c.dir, input)
      }
    }
  )
]
