import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { one } from '../db/index.ts'
import { chatPolicy } from '../chat/tools.ts'
import { allowedRoot, localFiles } from '../chat/files.ts'
import { listBots } from '../tasks/bots.ts'
import { homeApi } from '../home/index.ts'
import { owner } from '../db/index.ts'
import type { PluginHost } from '../plugins/host.ts'

export type ConditionCheckResult = {
  matched: boolean
  summary: string
  evidence?: unknown
  digest: string
  unavailable?: boolean
  error?: string
}

export const builtinCheckers = [
  { id: 'file_changed', name: '授权文件变化检查', description: '只读检查已授权目录中指定文件的内容或匹配条件' },
  { id: 'task_status', name: '任务状态检查', description: '检查授权范围内指定任务或最新运行的状态' },
  { id: 'home_query', name: '毛球之家记录检查', description: '检查授权范围内毛球之家记录数量或关键词命中' },
  { id: 'bot_online', name: '工作 Bot 在线状态检查', description: '检查指定工作 Bot 是否处于在线可用状态' }
] as const

export function listConditionCheckers(plugins?: PluginHost) {
  return [
    ...builtinCheckers.map(c => ({ ...c, source: 'builtin' as const })),
    ...(plugins?.conditionCheckers?.().map(c => ({ id: c.id, name: c.name, description: c.description ?? '插件提供的只读条件检查器', source: 'plugin' as const })) ?? [])
  ]
}

function digestOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 24)
}

export async function runConditionChecker(params: {
  db: DatabaseSync
  dir: string
  checkerId: string
  args: Record<string, unknown>
  projectId: string | null
  threadId: string
  plugins?: PluginHost
  signal?: AbortSignal
}): Promise<ConditionCheckResult> {
  const { db, dir, checkerId, args, projectId, threadId, plugins, signal } = params

  if (checkerId.startsWith('plugin:')) {
    const checker = plugins?.conditionChecker?.(checkerId)
    if (!checker) {
      return {
        matched: false,
        summary: '插件条件检查器已停用或卸载',
        digest: 'unavailable',
        unavailable: true,
        error: `插件条件检查器 ${checkerId} 已卸载或停用`
      }
    }
    try {
      const res = await checker.check({ args, projectId, threadId, signal })
      return {
        matched: res.matched === true,
        summary: String(res.summary || '').slice(0, 400),
        evidence: res.evidence,
        digest: res.digest || digestOf({ matched: res.matched, evidence: res.evidence })
      }
    } catch (e) {
      return {
        matched: false,
        summary: '插件条件检查执行失败',
        digest: 'error',
        error: (e as Error).message || '条件检查失败'
      }
    }
  }

  if (checkerId === 'file_changed') {
    const policy = chatPolicy(dir)
    const rootIdx = Number(args.root ?? 0)
    const root = policy.readRoots[rootIdx]
    const relPath = typeof args.path === 'string' ? args.path.trim() : ''
    if (!root || !relPath) {
      return { matched: false, summary: '缺少已授权读取目录或相对路径', digest: 'invalid', error: '文件不在已授权读取目录中' }
    }
    try {
      const file = localFiles(allowedRoot(root, dir), relPath, 'read')
      const content = String(file.text ?? '')
      const contentHash = createHash('sha256').update(content).digest('hex').slice(0, 24)
      const contains = typeof args.contains === 'string' && args.contains ? args.contains : null
      const matched = contains ? content.includes(contains) : true
      return {
        matched,
        summary: contains
          ? (matched ? `文件 ${relPath} 包含目标内容「${contains}」` : `文件 ${relPath} 尚未包含「${contains}」`)
          : `已读取文件 ${relPath}（${content.length} 字符）`,
        evidence: { path: relPath, size: content.length, contentHash, containsMatched: matched },
        digest: digestOf({ matched, contentHash })
      }
    } catch (e) {
      return { matched: false, summary: `文件 ${relPath} 暂不可读`, digest: 'missing', evidence: { path: relPath, error: (e as Error).message } }
    }
  }

  if (checkerId === 'task_status') {
    const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : ''
    const wanted = Array.isArray(args.statusIn) && args.statusIn.length
      ? args.statusIn.map(String)
      : ['completed', 'awaiting_review', 'failed', 'blocked']
    if (!taskId) return { matched: false, summary: '未指定任务 ID', digest: 'invalid', error: '缺少 taskId' }
    const task = one(db, 'SELECT id, projectId, originThreadId, status, workThreadId FROM tasks WHERE id=?', taskId)
    if (!task || (projectId !== null && task.projectId !== projectId)) {
      return { matched: false, summary: '任务不存在或不在当前授权范围内', digest: 'missing' }
    }
    const run = one(db, 'SELECT id, status FROM runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1', taskId)
    const liveStatus = String(run?.status ?? task.status)
    const matched = wanted.includes(String(task.status)) || wanted.includes(liveStatus)
    return {
      matched,
      summary: `任务 ${taskId.slice(0, 8)} 当前状态：${task.status} / 运行：${liveStatus}`,
      evidence: { taskId, taskStatus: task.status, runId: run?.id ?? null, runStatus: liveStatus },
      digest: digestOf({ taskStatus: task.status, runId: run?.id ?? null, runStatus: liveStatus })
    }
  }

  if (checkerId === 'home_query') {
    const q = typeof args.query === 'string' ? args.query.trim() : ''
    const minCount = Math.max(1, Number(args.minCount ?? 1))
    const queryParams = new URLSearchParams({
      ...(projectId ? { projectId } : { scope: 'personal' }),
      ...(q ? { q } : {}),
      kind: 'record',
      limit: '20'
    })
    const res = homeApi(db, {
      method: 'GET',
      path: '/search',
      body: {},
      dataDir: dir,
      principal: projectId ? { id: 'main', owner: false, projects: [projectId] } : owner,
      query: queryParams
    })
    const items = Array.isArray(res?.items) ? res.items : []
    const matched = items.length >= minCount
    return {
      matched,
      summary: `毛球之家检索命中 ${items.length} 条记录（阈值 ${minCount}）`,
      evidence: { count: items.length, topIds: items.slice(0, 5).map((i: any) => i.id) },
      digest: digestOf({ count: items.length, topIds: items.slice(0, 5).map((i: any) => i.id) })
    }
  }

  if (checkerId === 'bot_online') {
    const instanceId = typeof args.instanceId === 'string' ? args.instanceId.trim() : ''
    if (!instanceId) return { matched: false, summary: '未指定工作 Bot ID', digest: 'invalid', error: '缺少 instanceId' }
    const bot = listBots(db, dir).find(b => b.id === instanceId)
    const wantOnline = args.online !== false
    const isOnline = Boolean(bot?.online && bot?.settings?.enabled !== false)
    const matched = isOnline === wantOnline
    return {
      matched,
      summary: `工作 Bot ${bot?.name ?? instanceId} 当前${isOnline ? '在线' : '离线'}`,
      evidence: { instanceId, online: isOnline, enabled: bot?.settings?.enabled !== false },
      digest: digestOf({ instanceId, online: isOnline })
    }
  }

  return {
    matched: false,
    summary: `未知条件检查器：${checkerId}`,
    digest: 'unknown',
    unavailable: true,
    error: `未注册的条件检查器：${checkerId}`
  }
}
