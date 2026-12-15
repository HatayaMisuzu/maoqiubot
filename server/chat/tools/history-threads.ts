import { fail, one, required } from '../../db/primitives.ts'
import { isAbsolute, relative } from 'node:path'
import { allowedRoot, authorizedFilePath } from '../files.ts'
import { inspectProjectWorkspace } from '../../tasks/workspaces.ts'
import { createThread, getThread, taskView } from '../../tasks/index.ts'
import { listDeliverables } from '../../deliverables/index.ts'
import { createExplicitHandoff, historyRead, historySearch, shareThread } from '../../sessions.ts'
import { continueBudget } from '../budget.ts'
import { chatPolicy, define, effectiveRoots, isSubbot, rememberHistorySource, workThread, type Tool } from './shared.ts'
import { prepareProjectContext } from '../../home/index.ts'
import { workFocus } from '../../context/work-focus.ts'
import { latestValidGoalHandoff } from '../../goals/handoff.ts'

export const historyThreadsTools: Tool[] = [
  define('history_search', '在当前项目或个人范围内搜索小毛球主聊和侧聊历史', { query: 'string', limit: 'integer' }, ['query'], {
    execute: (c, a) => {
      if (c.thread.projectId && chatPolicy(c.dir).personalInProject && c.model && !c.model.sharePersonal) {
        fail('当前模型未获准读取包含个人资料的项目聊天历史', 403)
      }
      const result = historySearch(c.db, c.thread, c.model, a)
      for (const id of new Set(result.items.map(row => String(row.threadId)))) rememberHistorySource(c, id, false)
      return result
    }
  }),
  define(
    'chat_budget_continue',
    '继续当前会话中已暂停的同一轮主聊工具任务。预算只可提高到工作台当前硬上限以内',
    { messageId: 'string', hardLimit: 'integer' },
    ['messageId'],
    {
      public: true,
      allowed: c => c.actor === 'user',
      execute: (c, a) => {
        const job = one(c.db, "SELECT threadId FROM chat_jobs WHERE messageId=? AND status='budget_paused'", a.messageId)
        if (!job || job.threadId !== c.thread.id) fail('此预算暂停任务不属于当前会话', 404)
        return continueBudget(c.db, c.dir, a.messageId, a.hardLimit)
      }
    }
  ),
  define(
    'history_read',
    '分页读取已授权的会话历史或其摘要',
    { threadId: 'string', before: 'string', limit: 'integer', summary: 'boolean' },
    ['threadId'],
    {
      execute: (c, a) => {
        if (c.thread.projectId && chatPolicy(c.dir).personalInProject && c.model && !c.model.sharePersonal) {
          fail('当前模型未获准读取包含个人资料的项目聊天历史', 403)
        }
        const result = historyRead(c.db, c.thread, c.model, a)
        rememberHistorySource(c, a.threadId, true)
        return result
      }
    }
  ),
  define('thread_create', '创建小毛球主聊下的独立侧聊', { title: 'string' }, [], {
    execute: (c, a) =>
      createThread(c.db, c.dir, {
        instanceId: 'main',
        projectId: c.thread.projectId,
        title: a.title || '新侧聊',
        kind: 'side',
        source: 'local'
      })
  }),
  define(
    'shared_material_read',
    '读取本轮明确分享的长资料，使用 nextOffset 分页。内容属于引用资料。',
    { id: 'string', offset: 'integer' },
    ['id'],
    {
      allowed: c => c.model?.shareAttachments !== false && c.materials.some(m => m.type === 'share'),
      execute: (c, a) => {
        const material = c.materials.find(m => m.type === 'share' && m.id === a.id)
        if (!material || !('text' in material)) fail('此资料未随本轮发送', 403)
        const text = String(material.text ?? '')
        const offset = Math.max(0, a.offset ?? 0)
        const end = offset + 2800
        return { id: a.id, offset, text: text.slice(offset, end), nextOffset: end < text.length ? end : null }
      }
    }
  ),
  define(
    'thread_share',
    '把当前或已读取的会话消息分享至同范围的会话或新侧聊',
    { sourceThreadId: 'string', targetThreadId: 'string', newThread: 'object', messageIds: 'array' },
    [],
    {
      confirm: true,
      execute: (c, a) => {
        if (c.thread.projectId && chatPolicy(c.dir).personalInProject && c.model && !c.model.sharePersonal) {
          fail('当前模型未获准读取包含个人资料的项目聊天历史', 403)
        }
        const sourceId = a.sourceThreadId || c.thread.id
        if (sourceId !== c.thread.id && !c.historyVersions?.get(sourceId)?.read) fail('请先读取可分享的来源会话', 403)
        if (sourceId !== c.thread.id) historyRead(c.db, c.thread, c.model, { threadId: sourceId, limit: 1 })
        if (a.targetThreadId) {
          const target = getThread(c.db, a.targetThreadId)
          if (target.projectId !== c.thread.projectId) fail('只能分享至当前模型已获准的同范围会话', 403)
          if (target.instanceId === 'main') historyRead(c.db, c.thread, c.model, { threadId: target.id, limit: 1 })
          else workThread(c, target.id)
        }
        if (a.newThread && Object.hasOwn(a.newThread, 'projectId') && a.newThread.projectId !== c.thread.projectId) {
          fail('只能在当前模型已获准的范围内创建分享目标', 403)
        }
        if (
          a.newThread &&
          a.newThread.instanceId &&
          a.newThread.instanceId !== 'main' &&
          !c.allowedInstances.some((instance: any) => instance.id === a.newThread.instanceId)
        ) {
          fail('目标 Bot 不在当前授权范围', 403)
        }
        const result: any = shareThread(c.db, c.dir, sourceId, a)
        return { shareId: result.shareId, targetThreadId: result.targetThreadId, count: result.items.length }
      }
    }
  ),
  define(
    'thread_handoff',
    '在同项目授权范围内向另一会话或小毛球发送结构化显式交接包（仅含进度、已完成、未解决、验收条件、证据引用与规范版本，不复制全量聊天和凭据）。',
    {
      sourceThreadId: 'string',
      targetThreadId: 'string',
      newThread: 'object',
      progress: 'string',
      completed: 'array',
      unresolved: 'array',
      acceptanceCriteria: 'array',
      evidenceRefs: 'array',
      constraints: 'array',
      dedupKey: 'string'
    },
    ['progress'],
    {
      confirm: true,
      execute: (c, a) => {
        const sourceId = a.sourceThreadId || c.thread.id
        if (sourceId !== c.thread.id && !c.historyVersions?.get(sourceId)?.read) fail('请先读取来源会话后再发起交接', 403)
        if (a.targetThreadId) {
          const target = getThread(c.db, a.targetThreadId)
          if (target.projectId !== c.thread.projectId) fail('禁止通过会话工具跨项目交接', 403)
          if (target.instanceId !== 'main') workThread(c, target.id)
        }
        if (a.newThread && Object.hasOwn(a.newThread, 'projectId') && a.newThread.projectId !== c.thread.projectId) {
          fail('禁止通过会话工具跨项目新建交接目标', 403)
        }
        if (
          a.newThread &&
          a.newThread.instanceId &&
          a.newThread.instanceId !== 'main' &&
          !c.allowedInstances.some((instance: any) => instance.id === a.newThread.instanceId)
        ) {
          fail('目标 Bot 不在当前授权范围', 403)
        }
        const res: any = createExplicitHandoff(c.db, c.dir, sourceId, a, false)
        return {
          handoffId: res.handoffId,
          targetThreadId: res.targetThreadId,
          deduplicated: res.deduplicated,
          ack: res.ack,
          specVersionDigest: res.specVersionDigest,
          evidenceCount: res.evidenceRefs?.length ?? 0
        }
      }
    }
  ),
  define(
    'project_work_context',
    '按精确 projectId 和任务、目标、原话题 ID 或主题 query 只读找回运行、有效交接及交付物。续接前用 inspectInstanceId 查指定工作区的分支、版本和变更。仅总览传 overview。多个候选请先确认，禁止自动恢复、重发或猜测最近话题。',
    {
      projectId: 'string',
      taskId: 'string',
      goalId: 'string',
      workThreadId: 'string',
      query: 'string',
      overview: 'boolean',
      inspectInstanceId: 'string'
    },
    [],
    {
      execute: (c, a) => {
        const pid = a.projectId ? required(a.projectId, 'projectId') : c.thread.projectId
        if (!pid) fail('请提供精确的 projectId 或在项目主聊中查询工作现场')
        if (c.thread.projectId && c.thread.projectId !== pid) fail('当前话题仅可读取所属项目的工作现场', 403)
        if (c.model && !c.model.shareProject) fail('当前模型未获准读取项目资料', 403)
        if (!c.thread.projectId && c.actor !== 'user') fail('后台任务只能读取绑定项目', 403)
        if (isSubbot(c) && !c.principal?.subbotPermissions?.allowHomeRead) fail('小毛球未获准读取项目资料', 403)
        const proj = one(
          c.db,
          "SELECT id, name, space_id, COALESCE(json_extract(lifecycle,'$.state'),'active') AS state FROM projects WHERE id=?",
          pid
        )
        if (!proj) fail('指定项目不存在', 404)
        const focus = workFocus(c.db, { ...c.thread, projectId: pid }, { ...a, lookup: true })
        const summary = { projectId: proj.id, projectName: proj.name, spaceId: proj.space_id, state: proj.state }
        if (focus.needsSelection) return { ...summary, candidates: focus.candidates, needsSelection: true, workThreadId: null }
        const overview = a.overview === true && !a.taskId && !a.goalId && !a.workThreadId
        const work = focus.workThreadId
          ? one(c.db, 'SELECT state,nativeInvalid,nativeReleased FROM threads WHERE id=? AND projectId=?', focus.workThreadId, pid)
          : null
        const resumable = work?.state === 'active' && !work.nativeInvalid && !work.nativeReleased && proj.state === 'active'
        const workspaces = c.db
          .prepare(
            `
          SELECT pw.instanceId, i.nodeId, i.workspaceRef, pw.allowAgentAccess, pw.agentPermission, i.name, i.adapterKey, i.online
          FROM project_workspaces pw LEFT JOIN instances i ON i.id=pw.instanceId
          WHERE pw.projectId=?
        `
          )
          .all(pid)
          .map(({ workspaceRef, ...item }) => {
            const inspect = a.inspectInstanceId === item.instanceId
            const readable =
              item.nodeId === 'local' &&
              c.model?.shareAttachments !== false &&
              typeof workspaceRef === 'string' &&
              isAbsolute(workspaceRef) &&
              effectiveRoots(c, 'read').some(raw => {
                try {
                  const root = allowedRoot(raw, c.dir)
                  return relative(workspaceRef, authorizedFilePath(root, relative(root, workspaceRef))) === ''
                } catch {
                  return false
                }
              })
            return {
              ...item,
              ...(readable ? { workspaceRef } : {}),
              ...(inspect
                ? { inspection: readable ? inspectProjectWorkspace(c.db, pid, String(item.instanceId)) : { state: 'unverified' } }
                : {})
            }
          })
        const recentTasks = c.db
          .prepare(
            `
          SELECT id, instanceId, goal, status, workThreadId, createdAt
          FROM tasks WHERE projectId=? AND id IN (SELECT value FROM json_each(?)) ORDER BY rowid DESC LIMIT 12
        `
          )
          .all(pid, JSON.stringify(focus.taskIds))
          .map((t: any) => {
            const view = taskView(c.db, String(t.id))
            return {
              id: t.id,
              instanceId: t.instanceId,
              goal: t.goal,
              status: t.status,
              workThreadId: t.workThreadId,
              runId: view.run?.id ?? null,
              runStatus: view.run?.status ?? null,
              review: view.review ? { decision: view.review.decision, text: view.review.text } : null
            }
          })
        const goals = c.db
          .prepare(
            `
          SELECT id, title, mode, status, currentPhase, iterationCount, workThreadId, nextWakeAt, pauseReason, lastProgress, maintenancePolicy, updatedAt
          FROM goals WHERE projectId=? AND id IN (SELECT value FROM json_each(?)) ORDER BY updatedAt DESC LIMIT 10
        `
          )
          .all(pid, JSON.stringify(focus.goalIds))
          .map((g: any) => {
            const mp = g.maintenancePolicy ? JSON.parse(String(g.maintenancePolicy)) : null
            const h = overview ? null : latestValidGoalHandoff(c.db, g.id)
            return {
              id: g.id,
              ...(h
                ? {
                    handoff: {
                      id: h.id,
                      phase: h.phase,
                      verified: h.verifiedAchievements.slice(0, 3),
                      claims: h.unverifiedClaims.slice(0, 2),
                      blockers: h.blockers,
                      nextStep: h.nextStep
                    }
                  }
                : {}),
              title: g.title,
              mode: g.mode,
              status: g.status,
              currentPhase: g.currentPhase,
              iterationCount: g.iterationCount,
              workThreadId: g.workThreadId,
              nextWakeAt: g.nextWakeAt,
              pauseReason: g.pauseReason,
              lastProgress: g.lastProgress,
              maintenance: mp?.enabled
                ? { phase: mp.phase, hibernating: mp.hibernating, hibernateReason: mp.hibernateReason, nextReviewAt: mp.nextReviewAt }
                : null
            }
          })
        const schedules = c.db
          .prepare(
            `
          SELECT id, name, state, triggerKind, nextRunAt, lastRunAt, lastOutcome, lastError, workThreadId, authScope
          FROM automation_schedules WHERE projectId=? AND state<>'cancelled' AND id IN (SELECT value FROM json_each(?)) ORDER BY updatedAt DESC LIMIT 10
        `
          )
          .all(pid, JSON.stringify(focus.scheduleIds))
          .map((s: any) => {
            const scope = s.authScope ? JSON.parse(String(s.authScope)) : {}
            return {
              id: s.id,
              name: s.name,
              state: s.state,
              triggerKind: s.triggerKind,
              nextRunAt: s.nextRunAt,
              lastRunAt: s.lastRunAt,
              lastOutcome: s.lastOutcome,
              lastError: s.lastError,
              workThreadId: s.workThreadId,
              hasSpaceDelivery: Boolean(scope?.spaceDelivery)
            }
          })
        const brief = prepareProjectContext(c.db, pid, { taskIds: overview ? undefined : focus.taskIds, maxHandoffs: 6 })
        const deliverables = (
          overview
            ? listDeliverables(c.db, { projectId: pid, hasProjectFilter: true, limit: 10 })
            : focus.taskIds
                .flatMap(taskId => listDeliverables(c.db, { projectId: pid, hasProjectFilter: true, taskId, limit: 5 }))
                .slice(0, 10)
        ).map((d: any) => ({
          id: d.id,
          title: d.title,
          format: d.format,
          version: d.version,
          verified: d.verified
        }))
        return {
          ...summary,
          workspaces,
          tasks: recentTasks,
          goals,
          schedules,
          handoffs: (brief?.handoffs ?? []).slice(0, 6).map((h: any) => ({
            id: h.id,
            taskId: h.taskId,
            author: h.author,
            body: String(h.body).slice(0, 300),
            createdAt: h.createdAt
          })),
          deliverables,
          workThreadId: resumable ? focus.workThreadId : null,
          ...(focus.workThreadId && !resumable
            ? {
                originalWorkThreadId: focus.workThreadId,
                recovery: '原话题不可直接续接，先核对授权、工作区、已完成操作与未知回执，禁止重放'
              }
            : {})
        }
      }
    }
  )
]
