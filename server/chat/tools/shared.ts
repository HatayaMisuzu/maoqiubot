import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { changed, fail, one, owner, required } from '../../db/index.ts'
import { getTask, getThread, taskView } from '../../tasks/index.ts'
import { tasksForThread } from '../../tasks/bots.ts'
import { homeApi } from '../../home/index.ts'
import type { Principal } from '../../home/common.ts'
import type { ChatToolDefinition } from '../provider.ts'
import { readLocal, writeLocal, type ModelConfig } from '../model-settings.ts'
import { allowedRoot, localFiles } from '../files.ts'
import type { ToolEntry } from '../../plugins/registry.ts'
import type { PluginHost } from '../../plugins/host.ts'
import type { NativeHistory, NativeSession, NativeUsage } from '../../../contracts/node.ts'
import type { HistorySource } from '../budget.ts'
import type { ExecutionPrincipal } from '../principal.ts'
import {
  canPreauthorizeFactCoordination,
  defaultSubbotManagementPolicy,
  isLegacyDefaultChatPolicy,
  normalizeSubbotManagementPolicy,
  subbotManagementPolicy,
  type SubbotManagementPolicy
} from '../../subbots/index.ts'
import { getDeliverable } from '../../deliverables/index.ts'
import { classifyScheduleChange, hydrateSchedule } from '../../automation/index.ts'
import { isHighRiskApprovalTool } from '../approval.ts'

import type { AgentModelRuntimeHooks } from '../../agent-models/index.ts'
import type { StopScopeInput, StopScopeReceipt } from '../../tasks/stop-scope.ts'

export type DesktopBridge = {
  status(): unknown
  restart(): Promise<unknown>
  save(settings: unknown): unknown
  syncInstanceMode?(input: {
    instanceId: string
    adapterKey: 'codex' | 'dsh' | 'hermes'
    codexProviderMode?: 'official' | 'native'
  }): Promise<{ ok: boolean; error?: string; previousMode?: 'official' | 'native' | null }>
  legacyAgentManagerRoots?(): string[]
  worktreeSource?(instance: { id: string; workspaceRef: string; adapterKey: string }): string | undefined
  openPath(path: string): Promise<string>
  notify?(body: string): void
}

export type ToolServices = {
  desktop?: DesktopBridge
  agentModelHooks?: AgentModelRuntimeHooks
  listSessions?(inst: any, cursor: string | null, projectId: string | null): Promise<{ items: NativeSession[]; nextCursor: string | null }>
  readUsage?(instanceId: string): Promise<NativeUsage>
  readNativeHistory?(thread: any, before?: string): Promise<NativeHistory>
  compactThread?(threadId: string, signal?: AbortSignal): Promise<unknown>
  rebuildContextIndex?(threadId: string, embeddings: boolean, signal?: AbortSignal): Promise<unknown>
  runDreaming?(opts: { threadId?: string; projectId?: string | null; signal?: AbortSignal }): Promise<unknown>
  testModel?(modelId: string, signal?: AbortSignal): Promise<unknown>
  discoverModelIds?(modelId: string, signal?: AbortSignal): Promise<unknown>
  probeModelCapability?(modelId: string, capability: string, signal?: AbortSignal): Promise<unknown>
  stopScopeWork?(input: StopScopeInput): StopScopeReceipt
}

export type Policy = {
  policySchemaVersion?: number
  task: boolean
  memory: boolean
  homeContent: boolean
  homeSpace: boolean
  personalInProject: boolean
  readRoots: string[]
  writeRoots: string[]
  pluginCreator?: boolean
  desktop?: boolean
  memoryCandidates?: boolean
  routineWrites?: boolean
  routineRouting?: boolean
  projectDirectories?: boolean
  toolBudget?: number
  toolHardLimit?: number
  approvalTtlMs?: number
  authorizationPreset?: 'conservative' | 'project_autonomous'
  subbotManagement?: SubbotManagementPolicy
  migratedFromLegacyDefault?: boolean
  legacyPolicyConflict?: boolean
}

const policyFile = 'chat-policy.json'
const legacyBackupFile = 'chat-policy.legacy.bak.json'

export function defaultHighAutonomyPolicy(): Policy {
  return {
    policySchemaVersion: 2,
    authorizationPreset: 'project_autonomous',
    task: true,
    memory: true,
    homeContent: true,
    homeSpace: true,
    personalInProject: false,
    readRoots: [],
    writeRoots: [],
    routineWrites: true,
    routineRouting: true,
    toolBudget: 25,
    toolHardLimit: 120,
    subbotManagement: defaultSubbotManagementPolicy('project_autonomous')
  }
}

export function migrateLegacyChatPolicy(dir: string): {
  status: 'fresh_default' | 'already_v2' | 'migrated' | 'preserved_custom'
  policy: Policy
  backupPath?: string
} {
  const fullPath = join(dir, policyFile)
  if (!existsSync(fullPath)) {
    return { status: 'fresh_default', policy: defaultHighAutonomyPolicy() }
  }
  const raw = readLocal<Policy>(dir, policyFile, defaultHighAutonomyPolicy())
  if (Number(raw.policySchemaVersion ?? 0) >= 2 || raw.authorizationPreset !== undefined) {
    return { status: 'already_v2', policy: { ...raw, subbotManagement: subbotManagementPolicy(dir) } }
  }
  if (!isLegacyDefaultChatPolicy(raw as Record<string, unknown>)) {
    return {
      status: 'preserved_custom',
      policy: {
        ...raw,
        legacyPolicyConflict: true,
        subbotManagement: subbotManagementPolicy(dir)
      }
    }
  }
  const backupPath = join(dir, legacyBackupFile)
  if (!existsSync(backupPath)) {
    try {
      writeFileSync(backupPath, readFileSync(fullPath, 'utf8'), { mode: 0o600 })
    } catch {}
  }
  const migrated: Policy = {
    ...defaultHighAutonomyPolicy(),
    ...raw,
    policySchemaVersion: 2,
    authorizationPreset: 'project_autonomous',
    homeContent: true,
    homeSpace: true,
    routineWrites: true,
    routineRouting: true,
    toolBudget: raw.toolBudget ?? 25,
    toolHardLimit: raw.toolHardLimit ?? 120,
    migratedFromLegacyDefault: true,
    subbotManagement: subbotManagementPolicy(dir)
  }
  writeLocal(dir, policyFile, migrated)
  return { status: 'migrated', policy: migrated, backupPath }
}

export function rollbackLegacyChatPolicy(dir: string): { restored: boolean; policy: Policy } {
  const backupPath = join(dir, legacyBackupFile)
  if (!existsSync(backupPath)) {
    return { restored: false, policy: chatPolicy(dir) }
  }
  const backup = JSON.parse(readFileSync(backupPath, 'utf8')) as Policy
  writeLocal(dir, policyFile, {
    ...backup,
    routineWrites: backup.routineWrites ?? false,
    routineRouting: backup.routineRouting ?? false,
    policySchemaVersion: 2,
    authorizationPreset: 'conservative'
  })
  return { restored: true, policy: chatPolicy(dir) }
}

export const chatPolicy = (dir: string): Policy => {
  const raw = readLocal<Policy | null>(dir, policyFile, null)
  if (!raw) return defaultHighAutonomyPolicy()
  if (Number(raw.policySchemaVersion ?? 0) < 2 && raw.authorizationPreset === undefined) {
    if (isLegacyDefaultChatPolicy(raw as Record<string, unknown>)) {
      return {
        ...defaultHighAutonomyPolicy(),
        ...raw,
        policySchemaVersion: 2,
        authorizationPreset: 'project_autonomous',
        homeContent: true,
        homeSpace: true,
        routineWrites: true,
        routineRouting: true,
        toolBudget: raw.toolBudget ?? 25,
        toolHardLimit: raw.toolHardLimit ?? 120,
        migratedFromLegacyDefault: true,
        subbotManagement: subbotManagementPolicy(dir)
      }
    }
    return {
      ...raw,
      legacyPolicyConflict: true,
      subbotManagement: subbotManagementPolicy(dir)
    }
  }
  return { ...raw, subbotManagement: subbotManagementPolicy(dir) }
}

export function saveChatPolicy(dir: string, b: any) {
  const p = chatPolicy(dir)
  p.policySchemaVersion = 2
  delete p.legacyPolicyConflict
  for (const key of [
    'task',
    'memory',
    'homeContent',
    'homeSpace',
    'personalInProject',
    'pluginCreator',
    'desktop',
    'memoryCandidates',
    'routineWrites',
    'routineRouting',
    'projectDirectories'
  ] as const) {
    if (b[key] === undefined) continue
    if (typeof b[key] !== 'boolean') fail('工具授权须为布尔值')
    p[key] = b[key]
  }
  for (const key of ['readRoots', 'writeRoots'] as const) {
    if (b[key] === undefined) continue
    if (!Array.isArray(b[key]) || b[key].length > 10) fail('每组最多配置十个资料目录')
    p[key] = [...new Set<string>(b[key].map((v: unknown) => allowedRoot(required(v, '资料目录'), dir)))]
  }
  if (b.authorizationPreset !== undefined) {
    if (!['conservative', 'project_autonomous'].includes(String(b.authorizationPreset))) {
      fail('authorizationPreset 须为 conservative 或 project_autonomous')
    }
    p.authorizationPreset = b.authorizationPreset
    if (b.authorizationPreset === 'project_autonomous') {
      p.task = true
      p.memory = true
      p.homeContent = true
      p.homeSpace = true
      p.routineRouting = true
      p.routineWrites = true
      p.subbotManagement = normalizeSubbotManagementPolicy(
        {
          ...(p.subbotManagement ?? {}),
          enabled: true,
          allowCreate: true,
          allowFactCoordination: true,
          allowUpdateRole: true,
          allowAssignTools: true,
          allowSelectModel: true,
          allowManageTeams: true,
          allowPauseArchive: true,
          allowDeleteArchived: false,
          ...(b.subbotManagement && typeof b.subbotManagement === 'object' ? b.subbotManagement : {})
        },
        p.subbotManagement ?? defaultSubbotManagementPolicy('project_autonomous')
      )
    } else if (b.authorizationPreset === 'conservative') {
      p.routineRouting = false
      p.routineWrites = false
      p.subbotManagement = normalizeSubbotManagementPolicy(
        {
          ...(p.subbotManagement ?? {}),
          enabled: false,
          ...(b.subbotManagement && typeof b.subbotManagement === 'object' ? b.subbotManagement : {})
        },
        p.subbotManagement ?? defaultSubbotManagementPolicy('conservative')
      )
    }
  }
  if (b.approvalTtlMs !== undefined) {
    if (!Number.isSafeInteger(b.approvalTtlMs) || b.approvalTtlMs < 60_000 || b.approvalTtlMs > 86_400_000) {
      fail('approvalTtlMs 须为 60000 到 86400000 毫秒的整数')
    }
    p.approvalTtlMs = b.approvalTtlMs
  }
  for (const [key, min, max] of [
    ['toolBudget', 5, 500],
    ['toolHardLimit', 10, 500]
  ] as const) {
    if (b[key] === undefined) continue
    if (!Number.isSafeInteger(b[key]) || b[key] < min || b[key] > max) fail(key + ' 须为 ' + min + ' 到 ' + max + ' 的整数')
    p[key] = b[key]
  }
  if ((p.toolBudget ?? 25) > (p.toolHardLimit ?? 120)) fail('软工具预算不能高于硬上限')
  if (b.subbotManagement !== undefined && b.authorizationPreset === undefined) {
    p.subbotManagement = normalizeSubbotManagementPolicy(
      b.subbotManagement,
      p.subbotManagement ?? defaultSubbotManagementPolicy('project_autonomous')
    )
  }
  writeLocal(dir, policyFile, p)
  return p
}

export type Core = {
  db: DatabaseSync
  dir: string
  thread: any
  current: any
  model?: Pick<ModelConfig, 'shareProject' | 'sharePersonal' | 'shareAttachments'>
  allowedInstances: any[]
  materials: any[]
  attachmentIds: string[]
  signal: AbortSignal
  actor: 'user' | 'work_bot' | 'system' | 'subbot'
  principal?: ExecutionPrincipal
  onWakeSubbot?: (subbotId: string, msg: any) => boolean | void
  discoveredTools?: Set<string>
  /** Immutable scope retained by system turns while tool routing changes the working view. */
  backgroundProjectId?: string | null
  backgroundAllowedInstanceIds?: ReadonlySet<string>
  captureFileDigest?: boolean
  historyVersions?: Map<string, HistorySource>
  coordination?: { taskId: string; runId: string }
  plugins?: PluginHost
  webDestinations?: Set<string>
  webSources?: Map<string, { url: string; title: string; retrievedAt: string; body?: string }>
  clock?: () => number
} & ToolServices

export const projectRouteTools = new Set([
  'bot_list',
  'bot_get',
  'bot_sessions',
  'bot_native_catalog',
  'bot_native_import',
  'bot_open_topic',
  'bot_history',
  'bot_fork_session',
  'task_list',
  'task_progress',
  'task_communications',
  'task_check_delivery',
  'task_delegate',
  'task_control',
  'bot_send_message',
  'home_get',
  'home_search',
  'home_record_save',
  'home_record_update',
  'home_collection_entries',
  'home_space_change',
  'project_spec_manage',
  'deliverable_create',
  'deliverable_update',
  'deliverable_list',
  'deliverable_verify',
  'goal_manage',
  'automation_manage',
  'project_work_stop',
  'bot_message_send',
  'bot_messages_list'
])

export type Shape = 'string' | 'integer' | 'array' | 'boolean' | 'object'

export type Tool = ToolEntry<Core> & {
  group?: keyof Pick<Policy, 'task' | 'memory' | 'homeContent' | 'homeSpace' | 'desktop'>
  project?: boolean
  file?: 'read' | 'write'
  public?: boolean
  creator?: boolean
}

export function define(
  name: string,
  description: string,
  shape: Record<string, Shape>,
  requiredFields: string[],
  opts: Omit<Tool, keyof ChatToolDefinition>
): Tool {
  if (projectRouteTools.has(name)) shape = { ...shape, projectId: 'string' }
  const parameters = {
    type: 'object',
    properties: Object.fromEntries(
      Object.entries(shape).map(([k, type]) => [
        k,
        {
          type,
          ...(type === 'array' ? { items: {}, maxItems: 30 } : {})
        }
      ])
    ),
    required: requiredFields,
    additionalProperties: false
  }
  return { name, description, parameters, ...opts }
}

export function home(c: Core, method: string, path: string, body: object = {}, query: Record<string, string> = {}, asOwner = false) {
  const project = c.thread.projectId
  const principal: Principal = asOwner || !project ? owner : { id: c.principal?.executorId ?? 'main', owner: false, projects: [project] }
  const result = homeApi(c.db, { method, path, body, dataDir: c.dir, principal, query: new URLSearchParams(query) })
  if (result === undefined) fail('资料工具接口不存在', 404)
  if (method !== 'GET' && (!('mode' in body) || (body as { mode?: unknown }).mode !== 'preview'))
    changed(c.db, 'home', { path, projectId: project })
  return result
}

export const isSubbot = (c: Core) => c.principal?.executorKind === 'subbot' || c.actor === 'subbot'
export const scopeId = (c: Core): string | null => c.thread.projectId ?? null
export const canShareScope = (c: Core) => !c.model || (scopeId(c) ? c.model.shareProject : c.model.sharePersonal)
export const canShareDocuments = (c: Core) => canShareScope(c) && c.model?.shareAttachments !== false
export const executorId = (c: Core) => c.principal?.executorId ?? (c.actor === 'user' ? 'main' : c.actor)
export const directOwner = (c: Core) =>
  c.backgroundProjectId === undefined &&
  c.actor === 'user' &&
  (!c.principal ||
    (c.principal.initiator === 'owner' && c.principal.executorKind === 'main_bot' && c.principal.instructionOrigin === 'user_direct'))

export function scopedDelivery(c: Core, id: string) {
  const item = getDeliverable(c.db, id)
  if (item.projectId !== scopeId(c) || (!item.projectId && isSubbot(c) && item.botId !== c.principal?.executorId)) {
    fail('交付物不属于当前获准的范围', 403)
  }
  return item
}

export const trail = (c: Core) => ({ threadId: c.thread.id, messageId: c.current.id })

export function scopedTask(c: Core, id: string) {
  if (c.coordination && c.coordination.taskId !== id) fail('协调只允许检查当前任务', 403)
  const task = getTask(c.db, id)
  if (
    task.projectId !== c.thread.projectId ||
    (!task.projectId && !tasksForThread(c.db, c.thread.id).some((item: any) => item.id === task.id))
  ) {
    fail('任务不在当前话题或项目范围内', 403)
  }
  return task
}

export function progress(c: Core, id: string) {
  const task = scopedTask(c, id)
  const { run, commands, review } = taskView(c.db, task.id)
  const updates = c.db
    .prepare(
      `SELECT id,kind,text,createdAt FROM messages WHERE threadId=? AND role<>'user' AND text<>''
    AND (? IS NULL OR json_extract(data,'$.runId')=? OR kind='review') ORDER BY rowid DESC LIMIT 8`
    )
    .all(task.workThreadId, run?.id ?? null, run?.id ?? null)
    .map(v => ({ ...v, text: String(v.text).slice(0, 500) }))
  return {
    task: { id: task.id, goal: task.goal, status: task.status, workThreadId: task.workThreadId, instanceId: task.instanceId },
    run,
    commands: commands.slice(-12).map(({ id: cmdId, kind, status, detail }: any) => ({ id: cmdId, kind, status, detail })),
    updates,
    review
  }
}

export function recordForScope(c: Core, id: string, asOwner = false) {
  const record = home(c, 'GET', '/records/' + encodeURIComponent(id), {}, {}, asOwner)
  if (record.projectId !== c.thread.projectId) fail('记录不在当前范围内', 403)
  return record
}

export const scopeQuery = (c: Core): Record<string, string> =>
  c.thread.projectId ? { projectId: c.thread.projectId } : { scope: 'personal' }
export const idPath = (v: unknown) => encodeURIComponent(required(v, '标识'))

export function desktop(c: Core) {
  if (!c.desktop) fail('此工作台没有桌面宿主', 409)
  return c.desktop
}

export function rememberHistorySource(c: Core, id: string, read: boolean) {
  const source = getThread(c.db, id)
  const reset = one(c.db, 'SELECT version FROM thread_context_resets WHERE threadId=?', source.id)
  c.historyVersions ??= new Map()
  c.historyVersions.set(id, {
    contextRevision: Number(source.contextRevision ?? 0),
    resetVersion: Number(reset?.version ?? 0),
    state: source.state,
    read: read || c.historyVersions.get(id)?.read === true
  })
}

export function botAllowed(c: Core, id: string) {
  if (!c.allowedInstances.some(i => i.id === id)) fail('实例不在当前授权范围', 403)
}

export function workThread(c: Core, id: string) {
  const thread = getThread(c.db, id)
  if (thread.instanceId === 'main' || thread.projectId !== c.thread.projectId) fail('工作话题不在当前范围', 403)
  botAllowed(c, thread.instanceId)
  return thread
}

export function effectiveRoots(c: Core, kind: 'read' | 'write'): string[] {
  const p = chatPolicy(c.dir)
  const ownerRoots = kind === 'write' ? p.writeRoots : p.readRoots
  if (c.actor === 'subbot' || c.principal?.executorKind === 'subbot') {
    const perms = c.principal?.subbotPermissions
    if (!perms) return []
    const subRoots = kind === 'write' ? perms.writeRoots : perms.readRoots
    const ownerSet = new Set(ownerRoots)
    return subRoots.filter(r => ownerSet.has(r))
  }
  return ownerRoots
}

export function file(c: Core, a: any, operation: 'list' | 'read' | 'write' | 'open' | 'archive') {
  const roots = effectiveRoots(c, operation === 'write' ? 'write' : 'read')
  const root = roots[a.root]
  if (!root) fail('没有授权该资料目录', 403)
  try {
    return localFiles(allowedRoot(root, c.dir), a.path ?? '', operation, a.body, Boolean(c.captureFileDigest && operation === 'read'))
  } catch (e) {
    if ((e as { status?: number }).status) throw e
    fail('本机文件不可用、不可读取或同名文件已存在', 409)
  }
}

export function routineWrite(c: Core, name: string, args: Record<string, unknown>) {
  if (c.actor !== 'user') return false
  // This bit is assigned by the host's fixed adapters, never copied from worker registrations.
  if (c.plugins?.tools.get(name)?.controlledRoutineWrite === true) {
    return chatPolicy(c.dir).routineWrites === true && effectiveRoots(c, 'write').length > 0 && canShareDocuments(c)
  }
  // High-risk actions NEVER bypass approval via routineWrite.
  if (isHighRiskApprovalTool(name, args)) return false
  const policy = chatPolicy(c.dir)
  const highAutonomy = policy.authorizationPreset !== 'conservative'
  if (
    name === 'task_delegate' &&
    policy.task &&
    args.coordination === 'assist' &&
    !args.taskId &&
    !args.workThreadId &&
    (!args.handoffTargets || (Array.isArray(args.handoffTargets) && args.handoffTargets.length === 0)) &&
    canPreauthorizeFactCoordination(c.db, c.dir, c.thread.projectId ?? null, String(args.instanceId))
  )
    return true
  if (policy.routineRouting && policy.task) {
    if (name === 'task_delegate' && [undefined, 'off', 'notify'].includes(args.coordination as any) && !args.handoffTargets) return true
    if (highAutonomy && name === 'task_delegate' && args.coordination === 'assist') return true
    if (name === 'task_control' && ['message', 'steer', 'cancel'].includes(String(args.action))) return true
    if (name === 'bot_native_import') return true
    // Safety downgrade actions (pause/stop/cancel) should never be harder than routine orchestration.
    if (name === 'automation_manage' && ['pause', 'cancel'].includes(String(args.action))) return true
    if (highAutonomy && name === 'automation_manage' && ['create', 'resume'].includes(String(args.action))) return true
    if (name === 'automation_manage' && args.action === 'update' && typeof args.id === 'string') {
      const row = one(c.db, 'SELECT * FROM automation_schedules WHERE id=? AND projectId IS ?', args.id, c.thread.projectId ?? null)
      if (row) {
        const current = hydrateSchedule(row)
        const nextBudget = {
          ...current.budgetConfig,
          ...(args.budgetConfig && typeof args.budgetConfig === 'object' ? args.budgetConfig : {})
        }
        const nextAuth = {
          ...current.authScope,
          ...(args.allowDelegate !== undefined ? { allowDelegate: args.allowDelegate } : {}),
          ...(args.allowedTools !== undefined ? { allowedTools: args.allowedTools } : {}),
          ...(args.modelId !== undefined ? { modelId: args.modelId } : {}),
          ...(args.expiresAt !== undefined ? { expiresAt: args.expiresAt } : {}),
          ...(args.spaceDelivery !== undefined ? { spaceDelivery: args.spaceDelivery } : {}),
          ...(args.webSearch !== undefined ? { webSearch: args.webSearch } : {})
        }
        const change = classifyScheduleChange(current, {
          actionKind: String(args.actionKind ?? current.actionKind),
          triggerKind: String(args.triggerKind ?? current.triggerKind),
          triggerConfig: args.triggerConfig ?? current.triggerConfig,
          executorBotId: String(args.executorBotId ?? current.executorBotId ?? 'main'),
          budgetConfig: nextBudget,
          authScope: nextAuth
        })
        if (!change.expanded) return true
      }
    }
    if (name === 'goal_manage' && ['pause', 'stop'].includes(String(args.action))) return true
    if (highAutonomy && name === 'goal_manage' && ['create', 'update', 'resume'].includes(String(args.action))) {
      if (args.action !== 'update') return true
      if (args.maintenancePolicy !== undefined || args.budgetConfig !== undefined || args.teamId !== undefined) return false
      if (args.allowedTools === undefined) return true
      const row =
        typeof args.id === 'string'
          ? one(c.db, 'SELECT allowedTools FROM goals WHERE id=? AND projectId IS ?', args.id, c.thread.projectId ?? null)
          : null
      const prior: string[] | null = row?.allowedTools ? JSON.parse(String(row.allowedTools)) : null
      return (
        !!row &&
        Array.isArray(args.allowedTools) &&
        args.allowedTools.every(tool => typeof tool === 'string' && (prior ? prior.includes(tool) : !tool.includes('__')))
      )
    }
  }
  if (!policy.routineWrites) return false
  if (highAutonomy && policy.homeContent && name === 'home_project_create') return true
  if (highAutonomy && policy.homeContent && name === 'home_dynamic_space_setup' && ['setup', 'update'].includes(String(args.action)))
    return true
  if (highAutonomy && policy.homeSpace && name === 'home_space_change' && args.mode === 'apply') return true
  if (highAutonomy && policy.homeContent && (name === 'deliverable_create' || name === 'deliverable_update')) return true
  if (highAutonomy && policy.homeContent && name === 'web_archive') return true
  if (name === 'automation_manage' && args.action === 'create' && args.actionKind === 'reminder') return true
  if (name === 'home_record_save') {
    if (['note', 'todo'].includes(String(args.type)) && !args.sourceId && !args.refs) return true
    if (args.type === 'handoff' && c.thread.projectId != null) return true
    if (
      highAutonomy &&
      policy.homeContent &&
      c.thread.projectId != null &&
      ['note', 'todo', 'handoff', 'requirement', 'decision'].includes(String(args.type))
    ) {
      return true
    }
    return false
  }
  if (name === 'home_record_update') {
    if (typeof args.id !== 'string' || !c.thread.projectId) return false
    return !!one(
      c.db,
      highAutonomy
        ? "SELECT 1 FROM records WHERE id=? AND project_id=? AND kind IN ('note','todo','handoff','requirement','decision') AND archived=0"
        : "SELECT 1 FROM records WHERE id=? AND project_id=? AND kind IN ('note','todo','handoff') AND archived=0",
      args.id,
      c.thread.projectId
    )
  }
  if (name === 'home_collection_entries')
    return args.action === 'create' || args.action === 'upsert' || (highAutonomy && args.action === 'update')
  if (name === 'thread_share' || name === 'thread_handoff') return c.thread.projectId != null
  if (name === 'project_spec_manage') {
    const mgmt = policy.subbotManagement
    if (!c.thread.projectId || !mgmt?.enabled) return false
    if (mgmt.allowedProjectIds && !mgmt.allowedProjectIds.includes(c.thread.projectId)) return false
    return ['create', 'update'].includes(String(args.action))
  }
  if (name !== 'utility_daily') return false
  if (args.action === 'create') return ['todo', 'reminder'].includes(String(args.kind))
  return (
    ['complete', 'cancel'].includes(String(args.action)) &&
    typeof args.id === 'string' &&
    args.body === undefined &&
    args.dueAt === undefined &&
    !!one(
      c.db,
      "SELECT 1 FROM daily_items WHERE id=? AND projectId IS ? AND kind IN ('todo','reminder') AND state='open'",
      args.id,
      c.thread.projectId
    )
  )
}
