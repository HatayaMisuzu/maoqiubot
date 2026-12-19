import type { DatabaseSync } from 'node:sqlite'
import { fail } from '../db/primitives.ts'
import {
  applyInstanceBinding,
  deleteAgentProvider,
  discoverAgentModels,
  listAgentInstancesOverview,
  listAgentProviders,
  listLegacyImports,
  manageProviderModels,
  previewLegacyMigration,
  resetAgentSelectionOrBinding,
  resolveAgentExecutionPlan,
  reuseLegacyImport,
  rollbackInstanceBinding,
  routeAgentTaskTarget,
  runLegacyMigration,
  saveAgentProvider,
  selectThreadOrRunModel,
  testAgentInstance,
  updateInstanceDefaults,
  type AgentModelRuntimeHooks
} from '../agent-models/index.ts'

export async function handleAgentModelsRoute(ctx: {
  db: DatabaseSync
  dataDir: string
  method: string
  path: string
  query: URLSearchParams
  body: any
  hooks: AgentModelRuntimeHooks
  broadcast: () => void
}): Promise<unknown> {
  const { db, dataDir, method, path, query, body: b, hooks, broadcast } = ctx

  if (method === 'GET' && path === '/agent-models/overview') {
    return listAgentInstancesOverview(db, dataDir)
  }
  if (method === 'GET' && path === '/agent-models/providers') {
    return { items: listAgentProviders(db, dataDir) }
  }
  if (method === 'POST' && path === '/agent-models/providers') {
    const saved = saveAgentProvider(db, dataDir, b)
    broadcast()
    return saved
  }
  const provDeleteMatch = path.match(/^\/agent-models\/providers\/([\w.-]{1,64})$/)
  if (method === 'DELETE' && provDeleteMatch) {
    const out = deleteAgentProvider(db, dataDir, provDeleteMatch[1])
    broadcast()
    return out
  }
  const provModelsMatch = path.match(/^\/agent-models\/providers\/([\w.-]{1,64})\/models$/)
  if (method === 'POST' && provModelsMatch) {
    const action = String(b.action || 'add') as 'add' | 'remove' | 'disable' | 'enable' | 'replace'
    if (!['add', 'remove', 'disable', 'enable', 'replace'].includes(action)) fail('无效的模型列表操作')
    const out = manageProviderModels(db, dataDir, provModelsMatch[1], action, b)
    broadcast()
    return { provider: out }
  }
  if (method === 'POST' && path === '/agent-models/discover') {
    const out = await discoverAgentModels(db, dataDir, {
      instanceId: typeof b.instanceId === 'string' && b.instanceId ? b.instanceId : undefined,
      providerId: typeof b.providerId === 'string' && b.providerId ? b.providerId : undefined
    }, hooks)
    broadcast()
    return out
  }
  if (method === 'GET' && path === '/agent-models/legacy-imports') {
    const kind = query.get('kind')
    const validKind = kind === 'mcp' || kind === 'skill' || kind === 'prompt' ? kind : undefined
    return { items: listLegacyImports(db, validKind) }
  }
  const legacyReuseMatch = path.match(/^\/agent-models\/legacy-imports\/([\w-]{1,64})\/reuse$/)
  if (method === 'POST' && legacyReuseMatch) {
    const action = String(b.action || 'export') as 'enable' | 'disable' | 'apply_native' | 'export'
    if (!['enable', 'disable', 'apply_native', 'export'].includes(action)) fail('无效的历史条目操作')
    const out = reuseLegacyImport(db, dataDir, {
      id: legacyReuseMatch[1],
      action,
      targetInstanceId: typeof b.targetInstanceId === 'string' && b.targetInstanceId ? b.targetInstanceId : null
    })
    broadcast()
    return out
  }
  if (method === 'POST' && path === '/agent-models/route') {
    const allLocal = db.prepare("SELECT id FROM instances WHERE id!='main' AND adapterKey IN ('codex','dsh','hermes','antigravity')").all().map((r: any) => String(r.id))
    const out = await routeAgentTaskTarget(db, dataDir, {
      allowedInstanceIds: allLocal,
      adapterKey: b.adapterKey === 'codex' || b.adapterKey === 'dsh' || b.adapterKey === 'hermes' || b.adapterKey === 'antigravity' ? b.adapterKey : null,
      providerId: typeof b.providerId === 'string' && b.providerId ? b.providerId : null,
      modelId: typeof b.modelId === 'string' && b.modelId ? b.modelId : null,
      reasoningEffort: typeof b.reasoningEffort === 'string' && b.reasoningEffort ? b.reasoningEffort : null,
      preferredInstanceId: typeof b.preferredInstanceId === 'string' && b.preferredInstanceId ? b.preferredInstanceId : null,
      allowLocalSwitch: b.allowLocalSwitch !== false
    }, hooks)
    broadcast()
    return out
  }
  if (method === 'GET' && path === '/agent-models/migration/preview') {
    const custom = query.get('root')
    return previewLegacyMigration(db, dataDir, custom ? [custom] : undefined, hooks)
  }
  if (method === 'POST' && path === '/agent-models/migration/import') {
    const roots = Array.isArray(b.roots) ? b.roots.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0) : undefined
    const selectedFingerprints = Array.isArray(b.selectedFingerprints) ? b.selectedFingerprints.filter((x: unknown): x is string => typeof x === 'string') : undefined
    const out = runLegacyMigration(db, dataDir, { roots, selectedFingerprints }, hooks)
    broadcast()
    return out
  }
  const instMatch = path.match(/^\/agent-models\/instances\/([\w-]{1,128})(?:\/(resolve|defaults|select|apply|rollback|reset|test))?$/)
  if (instMatch) {
    const [, instanceId, subAction] = instMatch
    if (method === 'GET' && !subAction) {
      return resolveAgentExecutionPlan(db, dataDir, { instanceId, threadId: query.get('threadId') || null })
    }
    if (method === 'POST' && subAction === 'resolve') {
      return resolveAgentExecutionPlan(db, dataDir, {
        instanceId,
        threadId: typeof b.threadId === 'string' && b.threadId ? b.threadId : null,
        requestedProviderId: typeof b.providerId === 'string' && b.providerId ? b.providerId : null,
        requestedModelId: typeof b.modelId === 'string' && b.modelId ? b.modelId : null,
        requestedEffort: typeof b.reasoningEffort === 'string' && b.reasoningEffort ? b.reasoningEffort : null
      })
    }
    if (method === 'POST' && subAction === 'defaults') {
      const out = updateInstanceDefaults(db, dataDir, {
        instanceId,
        adapterKey: b.adapterKey,
        providerId: b.providerId !== undefined ? (b.providerId || null) : undefined,
        defaultModel: b.defaultModel !== undefined ? (b.defaultModel || null) : undefined,
        defaultEffort: b.defaultEffort !== undefined ? (b.defaultEffort || null) : undefined
      })
      broadcast()
      return out
    }
    if (method === 'POST' && subAction === 'select') {
      const out = selectThreadOrRunModel(db, dataDir, {
        instanceId,
        threadId: typeof b.threadId === 'string' && b.threadId ? b.threadId : null,
        providerId: b.providerId !== undefined ? (b.providerId || null) : undefined,
        modelId: b.modelId !== undefined ? (b.modelId || null) : undefined,
        reasoningEffort: b.reasoningEffort !== undefined ? (b.reasoningEffort || null) : undefined,
        scope: b.scope === 'thread' ? 'thread' : 'run'
      })
      broadcast()
      return out
    }
    if (method === 'POST' && subAction === 'apply') {
      const out = await applyInstanceBinding(db, dataDir, instanceId, hooks)
      broadcast()
      return out
    }
    if (method === 'POST' && subAction === 'rollback') {
      const out = await rollbackInstanceBinding(db, dataDir, instanceId, hooks)
      broadcast()
      return out
    }
    if (method === 'POST' && subAction === 'reset') {
      const out = resetAgentSelectionOrBinding(db, dataDir, {
        instanceId,
        threadId: typeof b.threadId === 'string' && b.threadId ? b.threadId : null,
        scope: b.scope === 'instance' ? 'instance' : 'thread'
      })
      broadcast()
      return out
    }
    if (method === 'POST' && subAction === 'test') {
      const kind = ['config', 'handshake', 'discover', 'inference'].includes(String(b.kind))
        ? (String(b.kind) as 'config' | 'handshake' | 'discover' | 'inference')
        : 'config'
      const out = await testAgentInstance(db, dataDir, {
        instanceId,
        kind,
        threadId: typeof b.threadId === 'string' && b.threadId ? b.threadId : null,
        providerId: typeof b.providerId === 'string' && b.providerId ? b.providerId : null,
        modelId: typeof b.modelId === 'string' && b.modelId ? b.modelId : null,
        reasoningEffort: typeof b.reasoningEffort === 'string' && b.reasoningEffort ? b.reasoningEffort : null
      }, hooks)
      broadcast()
      return out
    }
  }
  fail('未知的 Agent 模型管理接口', 404)
}
