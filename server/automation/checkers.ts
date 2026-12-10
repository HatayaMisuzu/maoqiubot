import { createHash } from 'node:crypto'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { one } from '../db/primitives.ts'
import { chatPolicy } from '../chat/policy.ts'
import { allowedRoot, localFiles } from '../chat/files.ts'
import { listBots } from '../tasks/bots.ts'
import { homeApi } from '../home/index.ts'
import { owner } from '../db/primitives.ts'
import type { PluginHost } from '../plugins/host.ts'
import { readHttp } from '../plugins/http.ts'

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
  { id: 'workspace_snapshot', name: '授权目录快照检查', description: '轻量无模型检查已授权目录中的文件增删改变化（防抖/定期校验）' },
  { id: 'github_events', name: 'GitHub 仓库事件检查', description: '使用 If-None-Match ETag 条件轮询 GitHub Issues / CI / Releases（304 零配额消耗）' },
  { id: 'task_status', name: '任务状态检查', description: '检查授权范围内指定任务或最新运行的状态' },
  { id: 'home_query', name: '毛球之家记录检查', description: '检查授权范围内毛球之家记录数量或关键词命中' },
  { id: 'bot_online', name: '工作 Bot 在线状态检查', description: '检查指定工作 Bot 是否处于在线可用状态' }
] as const

export const GITHUB_OFFICIAL_API_ORIGIN = 'https://api.github.com'
export const GITHUB_CREDENTIAL_ENV = 'MAOQIU_MCP_KEY_GITHUB'
const GITHUB_ALLOWED_KINDS = new Set(['issues', 'releases', 'runs'])
const GITHUB_ALLOWED_ARG_KEYS = new Set(['repo', 'kind'])

export type GithubHttpResponse = {
  status: number
  location?: string
  type?: string
  etag?: string
  bytes: Buffer
  url?: string
}

export type GithubHttpTransport = (
  url: string,
  options: {
    network: 'api'
    signal: AbortSignal
    timeoutMs: number
    maxBytes: number
    redirects: 0
    headers: Record<string, string>
  }
) => Promise<GithubHttpResponse>

export function validateConditionCheckerArgs(
  checkerId: string,
  args: Record<string, unknown>
): { ok: true; repo?: string; kind?: 'issues' | 'releases' | 'runs' } | { ok: false; error: string } {
  if (checkerId !== 'github_events') return { ok: true }
  const disallowedKeys = Object.keys(args).filter(k => !GITHUB_ALLOWED_ARG_KEYS.has(k))
  if (disallowedKeys.length) {
    return {
      ok: false,
      error: `GitHub 条件检查仅允许官方 API（${GITHUB_OFFICIAL_API_ORIGIN}）与专用凭据（${GITHUB_CREDENTIAL_ENV}），拒绝未获准参数：${disallowedKeys.join(', ')}`
    }
  }
  const repo = typeof args.repo === 'string' ? args.repo.trim() : ''
  const parts = repo.split('/')
  if (
    repo.length > 200 ||
    parts.length !== 2 ||
    !/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(repo) ||
    parts[0] === '.' || parts[0] === '..' || parts[1] === '.' || parts[1] === '..'
  ) {
    return { ok: false, error: '无效 GitHub 仓库名，须为合法 owner/repo' }
  }
  const rawKind = args.kind === undefined ? 'issues' : args.kind
  if (typeof rawKind !== 'string' || !GITHUB_ALLOWED_KINDS.has(rawKind)) {
    return { ok: false, error: '无效 GitHub 事件类型，仅支持 issues、releases、runs' }
  }
  return { ok: true, repo, kind: rawKind as 'issues' | 'releases' | 'runs' }
}

const githubEtagCache = new Map<string, { etag: string; digest: string; summary: string; evidence: unknown }>()
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.cache', '.next', 'target', '__pycache__'])

function snapshotDir(rootPath: string, maxFiles = 400): { fileCount: number; fingerprint: string; recent: string[] } {
  const entries: string[] = []
  const stack: string[] = ['']
  while (stack.length && entries.length < maxFiles) {
    const rel = stack.pop()!
    const full = rel ? join(rootPath, rel) : rootPath
    let items: any[]
    try { items = readdirSync(full, { withFileTypes: true }) } catch { continue }
    for (const item of items) {
      if (entries.length >= maxFiles) break
      if (item.isSymbolicLink()) continue
      if (item.isDirectory()) {
        if (!IGNORED_DIRS.has(item.name)) stack.push(rel ? `${rel}/${item.name}` : item.name)
        continue
      }
      if (!item.isFile()) continue
      const itemRel = rel ? `${rel}/${item.name}` : item.name
      try {
        const st = statSync(join(rootPath, itemRel))
        entries.push(`${itemRel}:${st.size}:${Math.floor(st.mtimeMs)}`)
      } catch {}
    }
  }
  entries.sort()
  const fingerprint = createHash('sha256').update(entries.join('\n')).digest('hex').slice(0, 24)
  return { fileCount: entries.length, fingerprint, recent: entries.slice(0, 10) }
}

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
  httpTransport?: GithubHttpTransport
}): Promise<ConditionCheckResult> {
  const { db, dir, checkerId, args, projectId, threadId, plugins, signal, httpTransport } = params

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

  if (checkerId === 'workspace_snapshot') {
    const policy = chatPolicy(dir)
    const rootIdx = Number(args.root ?? 0)
    const root = policy.readRoots[rootIdx]
    if (!root) {
      return { matched: false, summary: '缺少已授权读取目录', digest: 'invalid', error: '目录不在已授权读取目录中' }
    }
    try {
      const resolvedRoot = allowedRoot(root, dir)
      const subPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim().replace(/^[/\\]+/, '') : ''
      const target = subPath ? join(resolvedRoot, subPath) : resolvedRoot
      if (!target.startsWith(resolvedRoot)) {
        return { matched: false, summary: '目录越界', digest: 'invalid', error: '子路径超出授权目录' }
      }
      const snap = snapshotDir(target, Math.max(20, Math.min(1000, Number(args.maxFiles ?? 400))))
      return {
        matched: true,
        summary: `授权目录快照：共 ${snap.fileCount} 个文件（指纹 ${snap.fingerprint.slice(0, 10)}）`,
        evidence: { rootIdx, subPath, fileCount: snap.fileCount, fingerprint: snap.fingerprint },
        digest: snap.fingerprint
      }
    } catch (e) {
      return { matched: false, summary: '目录快照读取失败', digest: 'error', error: (e as Error).message || '目录不可读' }
    }
  }

  if (checkerId === 'github_events') {
    const validated = validateConditionCheckerArgs('github_events', args)
    if (!validated.ok) {
      return {
        matched: false,
        summary: 'GitHub 条件检查配置无效或包含未获准参数',
        digest: 'invalid',
        unavailable: true,
        error: validated.error
      }
    }
    const repo = validated.repo!
    const kind = validated.kind!
    const endpointPath = kind === 'releases'
      ? `/repos/${repo}/releases?per_page=5`
      : kind === 'runs'
        ? `/repos/${repo}/actions/runs?per_page=5`
        : `/repos/${repo}/issues?state=open&sort=updated&per_page=5`
    const parsedEndpoint = new URL(endpointPath, GITHUB_OFFICIAL_API_ORIGIN)
    if (
      parsedEndpoint.origin !== GITHUB_OFFICIAL_API_ORIGIN ||
      parsedEndpoint.protocol !== 'https:' ||
      parsedEndpoint.hostname !== 'api.github.com' ||
      parsedEndpoint.port !== '' ||
      parsedEndpoint.username !== '' ||
      parsedEndpoint.password !== '' ||
      !parsedEndpoint.pathname.startsWith(`/repos/${repo}/`)
    ) {
      return {
        matched: false,
        summary: 'GitHub 目标地址未通过官方端点边界校验',
        digest: 'invalid',
        unavailable: true,
        error: `仅允许请求官方 GitHub API 端点（${GITHUB_OFFICIAL_API_ORIGIN}）`
      }
    }
    const endpoint = parsedEndpoint.href
    const cacheKey = `${repo}:${kind}:${endpoint}`
    const cached = githubEtagCache.get(cacheKey)
    const token = process.env[GITHUB_CREDENTIAL_ENV]?.trim()
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'user-agent': 'xiaomaoqiu-workbench'
    }
    if (token) headers.authorization = `Bearer ${token}`
    if (cached?.etag) headers['if-none-match'] = cached.etag
    const transport: GithubHttpTransport = httpTransport ?? ((url, options) => readHttp(url, options))
    try {
      const res = await transport(endpoint, {
        network: 'api',
        signal: signal ?? AbortSignal.timeout(10_000),
        timeoutMs: 10_000,
        maxBytes: 512 * 1024,
        redirects: 0,
        headers
      })
      if (res.status === 304 && cached) {
        return { matched: false, summary: `GitHub ${repo} (${kind}) 无新变化 (304 ETag)`, evidence: cached.evidence, digest: cached.digest }
      }
      if (res.status >= 300 && res.status < 400) {
        return {
          matched: false,
          summary: `GitHub ${repo} 返回重定向（HTTP ${res.status}），已拒绝跟随`,
          digest: 'redirect_blocked',
          error: `GitHub API 尝试重定向（HTTP ${res.status}），已拒绝以保护凭据`
        }
      }
      if (res.status === 401 || res.status === 403) {
        return { matched: false, summary: `GitHub ${repo} 需要配置只读访问令牌（${GITHUB_CREDENTIAL_ENV}）`, digest: 'auth_required', error: `GitHub 返回 HTTP ${res.status}` }
      }
      if (res.status !== 200) {
        return { matched: false, summary: `GitHub 查询返回 HTTP ${res.status}`, digest: 'http_error', error: `HTTP ${res.status}` }
      }
      const parsed = JSON.parse(res.bytes.toString('utf8'))
      const list = kind === 'runs' ? (Array.isArray(parsed?.workflow_runs) ? parsed.workflow_runs : []) : (Array.isArray(parsed) ? parsed : [])
      const items = list.slice(0, 5).map((item: any) => ({
        id: String(item.id ?? item.number ?? ''),
        title: String(item.title ?? item.name ?? item.tag_name ?? '').slice(0, 140),
        state: String(item.status ?? item.conclusion ?? item.state ?? ''),
        updatedAt: String(item.updated_at ?? item.published_at ?? item.created_at ?? '')
      }))
      const digest = digestOf({ repo, kind, items })
      const summary = `GitHub ${repo} (${kind}) 获取到 ${items.length} 条最新记录`
      const evidence = { repo, kind, items }
      const etag = res.etag
      if (typeof etag === 'string' && etag) {
        githubEtagCache.delete(cacheKey)
        if (githubEtagCache.size >= 256) githubEtagCache.delete(githubEtagCache.keys().next().value!)
        githubEtagCache.set(cacheKey, { etag, digest, summary, evidence })
      }
      return { matched: items.length > 0, summary, evidence, digest }
    } catch (e) {
      const rawMsg = (e as Error).message || '网络请求失败'
      const safeError = token ? rawMsg.split(token).join('[REDACTED]') : rawMsg
      return { matched: false, summary: `GitHub ${repo} 轮询失败`, digest: 'error', error: safeError }
    }
  }

  if (checkerId === 'task_status') {
    const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : ''
    const wanted = Array.isArray(args.statusIn) && args.statusIn.length
      ? args.statusIn.map(String)
      : ['completed', 'awaiting_review', 'failed', 'blocked']
    if (!taskId) return { matched: false, summary: '未指定任务 ID', digest: 'invalid', error: '缺少 taskId' }
    const task = one(db, 'SELECT id, projectId, originThreadId, status, workThreadId FROM tasks WHERE id=?', taskId)
    if (!task || task.projectId !== projectId) {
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
