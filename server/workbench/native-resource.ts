import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { resolveAgentExecutionPlan } from '../agent-models/resolver.ts'
import { applyInstanceBinding, updateInstanceDefaults, type AgentModelRuntimeHooks } from '../agent-models/index.ts'
import { getAgentProvider, normalizeModelEntries, updateProviderDiscoveryCache } from '../agent-models/store.ts'
import { fail, inTransaction, must, one, unpack } from '../db/primitives.ts'
import type { PluginHost } from '../plugins/host.ts'
import { assertBotAllowed } from '../tasks/bots.ts'
import { control, createThread, modelView, prepareModels, projectWorkspace, terminal } from '../tasks/index.ts'
import { body, str } from './inputs.ts'
import { modelHubAction } from './model-hub.ts'

// Discovery opens an empty native session through the existing Tasks/connector
// prepare command. Configuration reuses Agent Manager's atomic apply, busy
// deferral and rollback rather than implementing another native config writer.
export async function nativeHubResource(db: DatabaseSync, dir: string, plugins: PluginHost | undefined,
  projectId: string | null, input: Record<string, any>, allowed?: ReadonlySet<string>, signal?: AbortSignal,
  hooks?: AgentModelRuntimeHooks) {
  const details = body(input.details ?? {}, '原生资源')
  const instanceId = str(details.instanceId, '已授权的本地原生实例', 160)
  const configuring = input.action === 'configure_native'
  const provisioning = input.action === 'provision_native' || configuring
  if (!provisioning && input.action !== 'discover_native') fail('未知原生资源操作')
  const channelId = provisioning ? str(input.channelId, '已登记渠道 ID') : null
  if (channelId) must(db, 'SELECT id FROM model_hub_channels WHERE id=?', channelId)
  const inspect = (beforeConfiguration = false) => {
    if (!plugins?.hasFeature('model-hub')) fail('请先启用模型资源中心', 409)
    if (allowed && !allowed.has(instanceId)) fail('实例不在授权范围', 403)
    const instance = must(db, 'SELECT * FROM instances WHERE id=?', instanceId)
    if (instance.nodeId !== 'local' || !['codex', 'dsh', 'hermes', 'antigravity'].includes(String(instance.adapterKey)))
      fail('请选择已授权的本地原生 Agent 实例', 409)
    if (!instance.online) fail('原生执行实例离线', 409)
    assertBotAllowed(db, instanceId, 'delegate', projectId)
    projectWorkspace(db, projectId, instanceId)
    const plan = resolveAgentExecutionPlan(db, dir, { instanceId })
    if (!plan.activeProviderId || plan.isolatedReason && !beforeConfiguration)
      fail(plan.isolatedReason ?? '无法核对当前原生供应商', 409)
    if (!beforeConfiguration && details.providerId && details.providerId !== plan.activeProviderId)
      fail('此入口只发现当前生效供应商；切换供应商请复用 Agent 配置的应用与回滚流程', 409)
    const provider = getAgentProvider(db, dir, plan.activeProviderId)
    if (!provider.enabled) fail('当前原生供应商已停用', 409)
    return { instance, plan, provider, signature: JSON.stringify([instance.adapterKey, instance.nodeId, instance.workspaceRef,
      instance.profileId, instance.runtimeScopeId, plan.activeProviderId, plan.binding?.appliedVersion, plan.nativeConfig]) }
  }
  let configuration: Awaited<ReturnType<typeof applyInstanceBinding>> | undefined
  if (configuring) {
    const current = inspect(true)
    const providerId = details.providerId ? str(details.providerId, '已保存供应商 ID', 160) : current.plan.activeProviderId
    const target = getAgentProvider(db, dir, providerId!)
    if (target.adapterKey !== current.instance.adapterKey || !target.enabled)
      fail('已保存供应商与原生实例不兼容或已停用', 409)
    if (allowed && current.plan.affectedInstances.some(id => !allowed.has(id)))
      fail('该配置会影响共享原生目录的未授权实例', 403)
    signal?.throwIfAborted()
    // Model/effort remain per-run route selections after actual session
    // discovery. Switching the provider clears only incompatible saved defaults.
    updateInstanceDefaults(db, dir, { instanceId, providerId: target.id })
    configuration = await applyInstanceBinding(db, dir, instanceId, hooks)
    signal?.throwIfAborted()
    if (!configuration.applied) return { ok: false, instanceId, providerId: target.id,
      state: configuration.applyState, configuration, route: null, inferencePerformed: false }
  }
  const initial = inspect()
  const prepared = inTransaction(db, () => {
    if (one(db, `SELECT 1 FROM runs WHERE instanceId=? AND status NOT IN ('completed','failed','cancelled','blocked') LIMIT 1`, instanceId) ||
        one(db, `SELECT 1 FROM chat_jobs j JOIN threads t ON t.id=j.threadId WHERE t.instanceId=? AND j.status IN ('queued','working') LIMIT 1`, instanceId))
      fail('原生实例忙，等待原工作结束后再发现资源', 409)
    signal?.throwIfAborted()
    const thread = createThread(db, dir, { instanceId, projectId, title: '[资源发现] ' + initial.instance.name })
    const run = prepareModels(db, thread)
    return { thread, runId: run.runId }
  })
  try {
    // Match the adapters' actual session-setup timeout, including cold Hermes.
    const deadline = Date.now() + (['hermes', 'antigravity'].includes(String(initial.instance.adapterKey)) ? 130_000 : 40_000)
    for (;;) {
      signal?.throwIfAborted()
      if (!plugins?.hasFeature('model-hub')) fail('资源中心已停用，未登记新组合', 409)
      const run = must(db, 'SELECT status FROM runs WHERE id=?', prepared.runId)
      if (run.status === 'completed') break
      if (terminal.has(String(run.status)) || run.status === 'uncertain' || run.status === 'waiting_input')
        fail('原生资源预读未完成，保留运行回执 ' + prepared.runId + ' · ' + run.status, 409)
      if (Date.now() >= deadline) fail('等待原生会话预读超时，保留运行回执 ' + prepared.runId, 409)
      await delay(60, undefined, { signal })
    }
    return inTransaction(db, () => {
      signal?.throwIfAborted()
      const current = inspect()
      if (current.signature !== initial.signature) fail('资源预读期间原生配置或运行范围已变化，请重新核对', 409)
      const view = modelView(db, prepared.thread)
      // modelView also merges historical provider caches. Only the options
      // attached to this newly completed prepare are native-session evidence.
      const session = unpack(must(db, 'SELECT options FROM thread_models WHERE threadId=?', prepared.thread.id), ['options'])
      const models = normalizeModelEntries(session.options ?? [], 'discovered')
      if (!models.length) fail('原生会话没有提供可核对的模型目录，未登记新组合', 409)
      const model = details.modelRef ? str(details.modelRef, '准确原生模型 ID', 160) :
        typeof view.current === 'string' ? view.current : null
      if (provisioning && (!model || !models.some(entry => entry.id === model)))
        fail('请求模型不在本次真实原生会话目录中，未登记新组合', 409)
      if (details.modelVersion && details.modelVersion !== model) fail('模型版本须与本次原生模型 ID 一致', 409)
      const effort = details.effort ? str(details.effort, '推理强度', 32) : null
      const effortOptions = [...new Set([...(models.find(entry => entry.id === model)?.supportedEfforts ?? []),
        ...(typeof view.currentEffort === 'string' ? [view.currentEffort] : [])])]
      if (effort && !effortOptions.includes(effort))
        fail('本次原生会话未声明此推理强度，未登记新组合', 409)
      const provider = updateProviderDiscoveryCache(db, dir, current.provider.id, { models, error: null })
      const result = { ok: true, instanceId, providerId: provider.id, models, currentModel: view.current,
        ...(configuration ? { configuration } : {}),
        currentEffort: view.currentEffort, effortOptions,
        prepareRunId: prepared.runId, threadId: prepared.thread.id,
        sessionId: must(db, 'SELECT sessionId FROM threads WHERE id=?', prepared.thread.id).sessionId,
        source: 'native_session_options', inferencePerformed: false,
        limits: '仅核对原生目录及会话配置；逐次模型调用、回复轮数、Token、费用和账户余额仍以实际适配器回执为准' }
      if (!provisioning) return result
      const existing = one(db, `SELECT * FROM model_hub_routes WHERE projectId IS ? AND channelId=?
        AND json_extract(details,'$.instanceId')=? AND json_extract(details,'$.providerId')=?
        AND json_extract(details,'$.modelRef')=? AND json_extract(details,'$.effort') IS ?`,
        projectId, channelId, instanceId, provider.id, model, effort)
      if (existing && !input.id) return { ...result, route: unpack(existing, ['details']), reused: true }
      const route = modelHubAction(db, dir, plugins, projectId, { action: 'route', channelId,
        id: input.id, expectedRevision: input.expectedRevision, originThreadId: input.originThreadId,
        details: { name: details.name ?? String(current.instance.name) + ' · ' + model,
          instanceId, providerId: provider.id, modelRef: model, modelVersion: model,
          effort, enabled: details.enabled !== false, taskTypes: details.taskTypes, restrictions: details.restrictions,
          research: details.research } }, allowed)
      return { ...result, route, reused: false }
    })
  } catch (error) {
    if (db.isOpen) {
      const run = one(db, 'SELECT status FROM runs WHERE id=?', prepared.runId)
      if (run && ['queued', 'dispatching', 'running', 'waiting_input'].includes(String(run.status))) {
        // Cancellation is a request; the original run remains the authority for
        // whether the native setup actually stopped. Never replay it here.
        try { control(db, dir, prepared.runId, { kind: 'cancel' }) } catch {}
      }
    }
    throw error
  }
}
