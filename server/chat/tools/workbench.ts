import { createGoal, getGoal } from '../../goals/index.ts'
import { verifyGoalEvidence } from '../../goals/evidence.ts'
import { inspectProjectWorkspace } from '../../tasks/workspaces.ts'
import { relative, isAbsolute, sep, resolve } from 'node:path'
import { changed, fail, one, required } from '../../db/primitives.ts'
import { updateModelSettings } from '../model-settings.ts'
import { persona, savePersona } from '../persona.ts'
import { budgetOverride } from '../budget.ts'
import { isHighRiskApprovalTool } from '../approval.ts'
import { botSettings, saveBotSettings } from '../../tasks/bots.ts'
import { registerApiBot } from '../../tasks/api-bots.ts'
import { agentMonitor } from '../../tasks/agent-monitor.ts'
import { threadLifecycle } from '../../sessions.ts'
import { contextSettings, saveContextSettings } from '../../context/settings.ts'
import { contextStatus } from '../../context/compaction.ts'
import { dreamingStatus } from '../../context/dreaming.ts'
import {
  applyOptimizationProposal,
  concludeLowRiskTrial,
  createOptimizationProposal,
  diagnoseWorkbench,
  dismissOptimizationProposal,
  listOptimizations,
  revertOptimizationProposal,
  startLowRiskTrial,
  unifiedWorkbenchConfig,
  updateModelSafeParams
} from '../../self-improve/index.ts'
import {
  adoptExperienceToSkill,
  advanceExperienceStage,
  getExperience,
  listExperiences,
  recordExperience,
  revertExperienceSkill
} from '../../self-improve/experience.ts'
import {
  applyInstanceBinding,
  discoverAgentModels,
  getAgentProvider,
  listAgentInstancesOverview,
  resetAgentSelectionOrBinding,
  resolveAgentExecutionPlan,
  rollbackInstanceBinding,
  routeAgentTaskTarget,
  selectThreadOrRunModel,
  testAgentInstance,
  updateInstanceDefaults
} from '../../agent-models/index.ts'
import { chatPolicy, define, saveChatPolicy, type Tool } from './shared.ts'

export const workbenchTools: Tool[] = [
  define(
    'workbench_config_get',
    '读取小毛球工作台的统一配置与运行状态（模型、上下文、记忆整理、权限、人格、工作 Bot、自动化、插件与待处理优化提案）。绝不返回 API 密钥。',
    { scope: 'string' },
    [],
    {
      public: true,
      allowed: c => c.actor === 'user' || c.actor === 'system',
      execute: (c, a) => {
        let desktopStatus: unknown = null
        if (c.desktop && (!a.scope || a.scope === 'all' || a.scope === 'desktop')) {
          try {
            desktopStatus = c.desktop.status()
          } catch {}
        }
        return unifiedWorkbenchConfig(c.db, c.dir, {
          scope: typeof a.scope === 'string' ? a.scope : 'all',
          threadId: c.thread?.id ?? null,
          plugins: c.plugins,
          desktopStatus
        })
      }
    }
  ),
  define(
    'workbench_context_manage',
    '检查或管理上下文引擎与记忆整理：status 查看当前预算/分段/索引；compact 立即无损压缩当前会话；rebuild_index 重建检索索引；dream_run 触发后台记忆候选整理；update_settings 调整阈值、轮次、召回或整理周期（需确认）；set_thread_budget 调整本会话工具预算（需确认）；reset_context 重置本会话上下文（需确认）。',
    { action: 'string', settings: 'object', embeddings: 'boolean', softLimit: 'integer', hardLimit: 'integer', clearBudget: 'boolean' },
    ['action'],
    {
      public: true,
      allowed: c => c.actor === 'user',
      async: true,
      confirm: a => ['update_settings', 'set_thread_budget', 'reset_context'].includes(String(a.action)),
      execute: async (c, a) => {
        const action = String(a.action)
        if (action === 'status') {
          return {
            settings: contextSettings(c.dir),
            dreaming: dreamingStatus(c.db, c.dir),
            thread: contextStatus(c.db, c.dir, c.thread.id, c.plugins)
          }
        }
        if (action === 'compact') {
          if (!c.compactThread) fail('上下文压缩服务不可用', 409)
          return await c.compactThread(c.thread.id, c.signal)
        }
        if (action === 'rebuild_index') {
          if (!c.rebuildContextIndex) fail('上下文索引服务不可用', 409)
          return await c.rebuildContextIndex(c.thread.id, a.embeddings === true, c.signal)
        }
        if (action === 'dream_run') {
          if (!c.runDreaming) fail('后台记忆整理服务不可用', 409)
          return await c.runDreaming({ threadId: c.thread.id, projectId: c.thread.projectId ?? null, signal: c.signal })
        }
        if (action === 'update_settings') {
          const saved = saveContextSettings(c.dir, a.settings, {
            summarizers: c.plugins?.summarizers?.().map(s => s.id),
            embeddings: c.plugins?.embeddingProviders?.().map(e => e.id)
          })
          changed(c.db, 'context', { action: 'settings' })
          return saved
        }
        if (action === 'set_thread_budget') {
          const next =
            a.clearBudget === true
              ? null
              : budgetOverride(c.dir, {
                  ...(a.softLimit != null ? { softLimit: a.softLimit } : {}),
                  ...(a.hardLimit != null ? { hardLimit: a.hardLimit } : {})
                })
          c.db.prepare('UPDATE threads SET toolBudget=? WHERE id=?').run(next ? JSON.stringify(next) : null, c.thread.id)
          changed(c.db, 'thread', { threadId: c.thread.id })
          return { threadId: c.thread.id, toolBudget: next }
        }
        if (action === 'reset_context') {
          return threadLifecycle(c.db, c.thread.id, { action: 'reset' }, c.dir)
        }
        fail('不支持的上下文管理操作')
      }
    }
  ),
  define(
    'workbench_model_manage',
    '查看、测试或调整主聊模型配置：list 列出模型；test/discover/probe_capability 检测连通性与能力；select 切换主聊模型（需确认）；update_params 调整温度、输出上限、流式、工具调用、超时、上下文窗口或资料共享开关（需确认）；toggle 启用或停用模型（需确认）；register_api_bot 将已配置的 API 模型注册为工作 Bot（需确认）。绝不读取或暴露 API 密钥。',
    { action: 'string', modelId: 'string', params: 'object', disabled: 'boolean', capability: 'string', botName: 'string' },
    ['action'],
    {
      public: true,
      allowed: c => c.actor === 'user',
      async: true,
      confirm: a => ['select', 'update_params', 'toggle', 'register_api_bot'].includes(String(a.action)),
      execute: async (c, a) => {
        const action = String(a.action)
        if (action === 'list') return unifiedWorkbenchConfig(c.db, c.dir, { scope: 'models', plugins: c.plugins }).models
        const modelId = required(a.modelId, 'modelId')
        if (action === 'select') {
          const updated = updateModelSettings(c.dir, { action: 'select', id: modelId }, c.plugins?.providers())
          changed(c.db, 'instance', {})
          return { activeId: updated.activeId, activeName: updated.models.find(m => m.id === updated.activeId)?.name }
        }
        if (action === 'update_params') {
          if (!a.params || typeof a.params !== 'object' || Array.isArray(a.params)) fail('请提供要更新的模型参数对象 params')
          const out = updateModelSafeParams(c.dir, modelId, a.params as Record<string, unknown>, c.plugins)
          changed(c.db, 'instance', {})
          return { modelId, updated: out.updated.models.find(m => m.id === modelId) }
        }
        if (action === 'toggle') {
          const updated = updateModelSettings(
            c.dir,
            { action: 'toggle', id: modelId, disabled: a.disabled === true },
            c.plugins?.providers()
          )
          changed(c.db, 'instance', {})
          return { modelId, disabled: a.disabled === true, activeId: updated.activeId }
        }
        if (action === 'register_api_bot') {
          const bot = registerApiBot(c.db, c.dir, { modelId, name: typeof a.botName === 'string' ? a.botName : undefined })
          changed(c.db, 'instance', { instanceId: bot.id })
          return bot
        }
        if (action === 'test') {
          if (!c.testModel) fail('模型连通性测试服务不可用', 409)
          return await c.testModel(modelId, c.signal)
        }
        if (action === 'discover') {
          if (!c.discoverModelIds) fail('模型列表读取服务不可用', 409)
          return await c.discoverModelIds(modelId, c.signal)
        }
        if (action === 'probe_capability') {
          if (!c.probeModelCapability) fail('模型能力探测服务不可用', 409)
          return await c.probeModelCapability(modelId, required(a.capability, 'capability'), c.signal)
        }
        fail('不支持的模型管理操作')
      }
    }
  ),
  define(
    'workbench_persona_manage',
    '读取或更新小毛球主聊人格与回复风格设定：get 读取当前人格；append_rule 追加一条长期交互规范（需确认）；update 整体更新人格（需确认）；reset 恢复默认人格（需确认）。',
    { action: 'string', text: 'string' },
    ['action'],
    {
      public: true,
      allowed: c => c.actor === 'user',
      confirm: a => String(a.action) !== 'get',
      execute: (c, a) => {
        const action = String(a.action)
        if (action === 'get') return persona(c.dir)
        if (action === 'reset') return savePersona(c.dir, { reset: true })
        if (action === 'append_rule') {
          const rule = required(a.text, '补充规则')
          const current = persona(c.dir)
          const next = current.text.includes(rule) ? current.text : `${current.text}\n- ${rule}`
          return savePersona(c.dir, { text: next })
        }
        if (action === 'update') return savePersona(c.dir, { text: required(a.text, '人格文本') })
        fail('不支持的人格管理操作')
      }
    }
  ),
  define(
    'agent_model_manage',
    '外接 Agent 模型与供应商管理。route 选择已就绪的授权空闲实例并返回 task_delegate 参数；allowLocalSwitch=true 请求确认后可切换空闲实例的供应商。list/inspect/discover/resolve 查看或预演配置；select 可选本次运行模型，固定本话题选择需确认；apply/rollback/update_defaults 修改持久配置，需确认；test 检查配置、握手、模型目录或推理；reset 重置话题或实例选择。结果省略密钥和 auth.json 原文。',
    {
      action: 'string',
      adapterKey: 'string',
      instanceId: 'string',
      preferredInstanceId: 'string',
      providerId: 'string',
      threadId: 'string',
      modelId: 'string',
      reasoningEffort: 'string',
      scope: 'string',
      testKind: 'string',
      allowLocalSwitch: 'boolean'
    },
    ['action'],
    {
      public: true,
      allowed: c => c.actor === 'user' || c.actor === 'system',
      async: true,
      confirm: a => isHighRiskApprovalTool('agent_model_manage', a),
      execute: async (c, a) => {
        const action = String(a.action)
        const allowedIds = new Set(c.allowedInstances.map(i => i.id))
        const allowedAdapters = new Set(c.allowedInstances.map(i => i.adapterKey))
        const assertAuthorizedInstance = (rawId: unknown) => {
          const id = required(rawId, 'instanceId')
          if (!allowedIds.has(id)) fail('目标外接 Agent 实例不在当前授权范围', 403)
          return id
        }
        const assertAuthorizedThread = (rawThreadId: unknown, instanceId: string): string | null => {
          if (typeof rawThreadId !== 'string' || !rawThreadId.trim()) return null
          const tid = rawThreadId.trim()
          const thread = one(c.db, 'SELECT id, instanceId, projectId FROM threads WHERE id=?', tid)
          if (!thread) fail('目标话题不存在', 404)
          if (String(thread.instanceId) !== instanceId) fail('目标话题不属于所选外接 Agent 实例', 403)
          if ((thread.projectId ?? null) !== (c.thread.projectId ?? null)) {
            fail('目标话题不在当前项目或会话授权范围内，禁止跨项目访问', 403)
          }
          return tid
        }
        const assertSharedHomeAuthorized = (instanceId: string) => {
          const preview = resolveAgentExecutionPlan(c.db, c.dir, { instanceId })
          const unauthSibling = preview.affectedInstances.find(id => !allowedIds.has(id))
          if (unauthSibling) {
            fail(`该操作会影响共享原生配置目录的未授权实例「${unauthSibling}」，已拒绝执行`, 403)
          }
        }
        if (action === 'route') {
          const preferred =
            typeof a.preferredInstanceId === 'string' && a.preferredInstanceId
              ? assertAuthorizedInstance(a.preferredInstanceId)
              : typeof a.instanceId === 'string' && a.instanceId
                ? assertAuthorizedInstance(a.instanceId)
                : null
          const providerId = typeof a.providerId === 'string' && a.providerId ? a.providerId : null
          if (providerId) {
            const prov = getAgentProvider(c.db, c.dir, providerId)
            if (!allowedAdapters.has(prov.adapterKey)) fail('目标供应商不在当前授权实例类型范围内', 403)
          }
          const adapterKey =
            a.adapterKey === 'codex' || a.adapterKey === 'dsh' || a.adapterKey === 'hermes' || a.adapterKey === 'antigravity'
              ? a.adapterKey
              : null
          return await routeAgentTaskTarget(
            c.db,
            c.dir,
            {
              allowedInstanceIds: [...allowedIds],
              adapterKey,
              providerId,
              modelId: typeof a.modelId === 'string' && a.modelId ? a.modelId : null,
              reasoningEffort: typeof a.reasoningEffort === 'string' && a.reasoningEffort ? a.reasoningEffort : null,
              preferredInstanceId: preferred,
              allowLocalSwitch: a.allowLocalSwitch === true
            },
            c.agentModelHooks
          )
        }
        if (action === 'list') {
          const overview = listAgentInstancesOverview(c.db, c.dir)
          return {
            providers: overview.providers.filter(p => allowedAdapters.has(p.adapterKey)),
            instances: overview.instances.filter(inst => allowedIds.has(inst.instanceId)),
            credentialStorage: overview.credentialStorage
          }
        }
        if (action === 'discover') {
          const instanceId = typeof a.instanceId === 'string' && a.instanceId ? assertAuthorizedInstance(a.instanceId) : undefined
          const providerId = typeof a.providerId === 'string' && a.providerId ? a.providerId : undefined
          if (!instanceId && !providerId) fail('discover 需要提供 instanceId 或 providerId')
          if (providerId) {
            const prov = getAgentProvider(c.db, c.dir, providerId)
            if (!allowedAdapters.has(prov.adapterKey)) fail('目标供应商不在当前授权实例类型范围内', 403)
          }
          return await discoverAgentModels(c.db, c.dir, { instanceId, providerId }, c.agentModelHooks)
        }
        const instanceId = assertAuthorizedInstance(a.instanceId)
        const threadId = assertAuthorizedThread(a.threadId, instanceId)
        if (action === 'inspect') {
          return resolveAgentExecutionPlan(c.db, c.dir, { instanceId, threadId })
        }
        if (action === 'resolve') {
          return resolveAgentExecutionPlan(c.db, c.dir, {
            instanceId,
            threadId,
            requestedProviderId: typeof a.providerId === 'string' && a.providerId ? a.providerId : null,
            requestedModelId: typeof a.modelId === 'string' && a.modelId ? a.modelId : null,
            requestedEffort: typeof a.reasoningEffort === 'string' && a.reasoningEffort ? a.reasoningEffort : null
          })
        }
        if (action === 'select') {
          const scope = a.scope === 'thread' ? 'thread' : 'run'
          return selectThreadOrRunModel(c.db, c.dir, {
            instanceId,
            threadId,
            providerId: a.providerId !== undefined ? (a.providerId ? String(a.providerId) : null) : undefined,
            modelId: a.modelId !== undefined ? (a.modelId ? String(a.modelId) : null) : undefined,
            reasoningEffort: a.reasoningEffort !== undefined ? (a.reasoningEffort ? String(a.reasoningEffort) : null) : undefined,
            scope
          })
        }
        if (action === 'update_defaults') {
          assertSharedHomeAuthorized(instanceId)
          return updateInstanceDefaults(c.db, c.dir, {
            instanceId,
            providerId: a.providerId !== undefined ? (a.providerId ? String(a.providerId) : null) : undefined,
            defaultModel: a.modelId !== undefined ? (a.modelId ? String(a.modelId) : null) : undefined,
            defaultEffort: a.reasoningEffort !== undefined ? (a.reasoningEffort ? String(a.reasoningEffort) : null) : undefined
          })
        }
        if (action === 'apply') {
          assertSharedHomeAuthorized(instanceId)
          return await applyInstanceBinding(c.db, c.dir, instanceId, c.agentModelHooks)
        }
        if (action === 'rollback') {
          assertSharedHomeAuthorized(instanceId)
          return await rollbackInstanceBinding(c.db, c.dir, instanceId, c.agentModelHooks)
        }
        if (action === 'test') {
          const kind = ['config', 'handshake', 'discover', 'inference'].includes(String(a.testKind))
            ? (String(a.testKind) as 'config' | 'handshake' | 'discover' | 'inference')
            : 'config'
          return await testAgentInstance(
            c.db,
            c.dir,
            {
              instanceId,
              kind,
              threadId,
              providerId: typeof a.providerId === 'string' && a.providerId ? a.providerId : null,
              modelId: typeof a.modelId === 'string' && a.modelId ? a.modelId : null,
              reasoningEffort: typeof a.reasoningEffort === 'string' && a.reasoningEffort ? a.reasoningEffort : null
            },
            c.agentModelHooks
          )
        }
        if (action === 'reset') {
          const scope = a.scope === 'instance' ? 'instance' : 'thread'
          if (scope === 'instance') assertSharedHomeAuthorized(instanceId)
          return resetAgentSelectionOrBinding(c.db, c.dir, { instanceId, threadId, scope })
        }
        fail('不支持的 agent_model_manage 操作')
      }
    }
  ),
  define(
    'workbench_bot_configure',
    '查看或配置工作 Bot 策略与运行监控：list 列出全部工作 Bot；get 读取单个 Bot 设置；monitor 读取健康状态与用量汇总；update 修改 Bot 名称、擅长用途、启用状态、直聊/委派策略或项目白名单（需确认）。外接 Agent 模型与供应商请使用 agent_model_manage。',
    { action: 'string', instanceId: 'string', days: 'integer', settings: 'object' },
    ['action'],
    {
      public: true,
      allowed: c => c.actor === 'user',
      async: true,
      confirm: a => String(a.action) === 'update',
      execute: async (c, a) => {
        const action = String(a.action)
        if (action === 'list') return unifiedWorkbenchConfig(c.db, c.dir, { scope: 'bots' }).bots
        if (action === 'monitor') return agentMonitor(c.db, c.dir, { days: typeof a.days === 'number' ? a.days : 14 }, [])
        const instanceId = required(a.instanceId, 'instanceId')
        if (instanceId === 'main') fail('请使用主聊配置工具调整小毛球自身设置')
        if (action === 'get') return botSettings(c.db, instanceId)
        if (action === 'update') {
          if (!a.settings || typeof a.settings !== 'object' || Array.isArray(a.settings)) fail('请提供要更新的 Bot 设置 settings')
          const saved = saveBotSettings(c.db, instanceId, a.settings)
          changed(c.db, 'instance', { instanceId })
          return saved
        }
        fail('不支持的 Bot 配置操作')
      }
    }
  ),
  define(
    'workbench_policy_manage',
    '查看或提议调整主聊工具权限、自动授权策略、工具预算与资料目录：get 读取当前策略；propose_update 提议更新（必须经用户明确确认，绝不静默放权）。',
    { action: 'string', policy: 'object' },
    ['action'],
    {
      public: true,
      allowed: c => c.actor === 'user',
      confirm: a => String(a.action) !== 'get',
      execute: (c, a) => {
        const action = String(a.action)
        if (action === 'get') return chatPolicy(c.dir)
        if (action === 'propose_update') {
          if (!a.policy || typeof a.policy !== 'object' || Array.isArray(a.policy)) fail('请提供要调整的策略字段 policy')
          return saveChatPolicy(c.dir, a.policy)
        }
        fail('不支持的权限策略操作')
      }
    }
  ),
  define(
    'workbench_self_diagnose',
    '对工作台运行健康、上下文压力、记忆整理、工具预算摩擦、工作 Bot 稳定性与自动化异常做一次全面自检，自动生成可一键应用的改进提案。',
    { recordProposals: 'boolean' },
    [],
    {
      public: true,
      allowed: c => c.actor === 'user' || c.actor === 'system',
      execute: (c, a) =>
        diagnoseWorkbench(c.db, c.dir, {
          threadId: c.thread?.id ?? null,
          plugins: c.plugins,
          recordProposals: a.recordProposals !== false
        })
    }
  ),
  define(
    'workbench_optimization_manage',
    '管理工作台自改进提案。先诊断，优先用设置、岗位或经验解决。仅工程缺陷使用 engineering_candidate，传 payload {goalId, receiptId, instanceId, modelId, diagnosis}，从原目标失败命令在单独的干净毛球工程工作区交付 candidate.patch.txt 和同场景回归，禁止直接安装。list 查看提案；propose 基于真实观察提交新的可回滚优化建议（不直接改动配置）；trial_start 对已授权的低影响可回退参数提案开启试用（严禁修改人格、权限或硬预算）；trial_conclude 根据真实对比结果保留或自动回滚试用；apply 应用某条待处理提案并保存回滚快照（需确认）；dismiss 忽略提案；revert 一键回滚已应用的优化（需确认）。',
    {
      action: 'string',
      id: 'string',
      status: 'string',
      category: 'string',
      title: 'string',
      rationale: 'string',
      impact: 'string',
      actionKind: 'string',
      payload: 'object',
      baselineMetrics: 'object',
      afterMetrics: 'object',
      improved: 'boolean',
      reason: 'string'
    },
    ['action'],
    {
      public: true,
      allowed: c => c.actor === 'user' || c.actor === 'system',
      async: true,
      confirm: a => ['apply', 'revert', 'engineering_candidate'].includes(String(a.action)),
      execute: async (c, a) => {
        const action = String(a.action)
        if (action === 'list') return { items: listOptimizations(c.db, { status: (a.status as any) || 'all' }) }
        if (action === 'engineering_candidate') {
          if (c.actor !== 'user' || !c.thread.projectId || c.thread.instanceId !== 'main') fail('工程修复需要在项目主聊中授权', 403)
          const p = a.payload ?? {}
          const prior = getGoal(c.db, required(p.goalId, '原目标'))
          const instanceId = required(p.instanceId, '隔离工作实例')
          if (prior.projectId !== c.thread.projectId || !c.allowedInstances.some(i => i.id === instanceId))
            fail('原目标或实例不在授权范围', 403)
          const refId = required(p.receiptId, '原始失败回执')
          const baseline = verifyGoalEvidence(c.db, c.dir, prior, [{ evidenceKind: 'test_exit', refId }]).details[0]?.details.command
          if (
            !baseline ||
            baseline.exitCode === 0 ||
            !prior.acceptanceChecks.some((check: any) => check.kind === 'test' && check.command === baseline.command)
          )
            fail('需要对应原目标验收命令的真实失败回执', 409)
          const ws = inspectProjectWorkspace(c.db, prior.projectId, instanceId)
          const isolated = (from: string, to: string) => {
            const rel = relative(from, to)
            return isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)
          }
          if (
            ws.state !== 'git' ||
            !ws.workspaceRef ||
            ws.dirty ||
            !ws.files?.includes('AGENTS.md') ||
            [resolve(import.meta.dirname, '../../..'), c.dir, baseline.cwd].some(
              root => !isolated(root, ws.workspaceRef!) || !isolated(ws.workspaceRef!, root)
            )
          )
            fail('请绑定独立、干净的毛球工程 Git 工作区，不能使用原现场、安装或数据目录', 409)
          const diagnosis = required(p.diagnosis, '工程诊断')
          return createGoal(
            c.db,
            c.dir,
            {
              title: '自身维护 · 候选修复',
              goalText: diagnosis,
              originThreadId: c.thread.id,
              sourceMessageId: c.current.id,
              modelId: p.modelId,
              allowedInstances: [instanceId],
              allowedTools: ['task_delegate', 'task_check_delivery', 'task_progress'],
              constraints: ['仅在绑定的隔离工作区修改，禁止安装、发布、变更授权、人格和预算'],
              acceptanceCriteria: ['候选补丁', '原失败场景回归'],
              acceptanceChecks: [
                { kind: 'file', criterion: '候选补丁', path: 'candidate.patch.txt' },
                { kind: 'test', criterion: '原失败场景回归', command: baseline.command }
              ],
              management: {
                endpoint: '交付候选补丁与基线对比，未安装、未生效',
                materials: [prior.id + ' · ' + refId + ' · 原退出码 ' + baseline.exitCode],
                assignments: [
                  {
                    id: 'candidate',
                    instanceId,
                    targetVersion: ws.version,
                    objective: '核对工程版本并复现原始失败，最小修复后复跑同一检查，生成可审阅的差异补丁并报告路径。',
                    deliverable: '候选补丁',
                    path: 'candidate.patch.txt'
                  }
                ]
              }
            },
            { plugins: c.plugins }
          )
        }
        if (action === 'propose') {
          return createOptimizationProposal(c.db, {
            source: c.actor === 'system' ? 'agent' : 'main_bot',
            category: a.category as any,
            title: required(a.title, 'title'),
            rationale: required(a.rationale, 'rationale'),
            impact: (a.impact as any) || 'low',
            actionKind: a.actionKind as any,
            payload: (a.payload as Record<string, unknown>) || {}
          })
        }
        if (action === 'trial_start') {
          const proposalId = required(a.id, 'id')
          return startLowRiskTrial(c.db, c.dir, proposalId, {
            baselineMetrics:
              a.baselineMetrics && typeof a.baselineMetrics === 'object' ? (a.baselineMetrics as Record<string, unknown>) : undefined,
            plugins: c.plugins,
            actor: c.actor === 'system' ? 'system' : 'user'
          })
        }
        if (action === 'trial_conclude') {
          const proposalId = required(a.id, 'id')
          if (typeof a.improved !== 'boolean') fail('请提供试用对比结果 improved（true 保留 / false 自动回滚）')
          return concludeLowRiskTrial(c.db, c.dir, proposalId, {
            improved: a.improved,
            afterMetrics: a.afterMetrics && typeof a.afterMetrics === 'object' ? (a.afterMetrics as Record<string, unknown>) : undefined,
            reason: typeof a.reason === 'string' ? a.reason : undefined,
            plugins: c.plugins,
            actor: c.actor === 'system' ? 'system' : 'user'
          })
        }
        if (c.actor !== 'user' || c.backgroundProjectId !== undefined)
          fail('后台任务仅允许查看或提议优化，不能直接应用、忽略或回滚配置', 403)
        const proposalId = required(a.id, 'id')
        if (action === 'dismiss') return dismissOptimizationProposal(c.db, proposalId)
        if (action === 'apply') {
          const out = applyOptimizationProposal(c.db, c.dir, proposalId, { plugins: c.plugins })
          if (out.asyncAction?.kind === 'compact_thread' && c.compactThread) {
            const targetId = out.asyncAction.threadId || c.thread.id
            const comp = await c.compactThread(targetId, c.signal)
            return { ...out, result: comp }
          }
          if (out.asyncAction?.kind === 'dream_run' && c.runDreaming) {
            const dream = await c.runDreaming({
              threadId: out.asyncAction.threadId || c.thread.id,
              projectId: c.thread.projectId ?? null,
              signal: c.signal
            })
            return { ...out, result: dream }
          }
          return out
        }
        if (action === 'revert') return revertOptimizationProposal(c.db, c.dir, proposalId, { plugins: c.plugins })
        fail('不支持的优化提案操作')
      }
    }
  ),
  define(
    'experience_manage',
    '管理可复用经验的成长回路（线索→候选→试用→合并 Skill→回退）：list 检索当前范围经验（严格隔离不同项目）；record 记录可复用经验；advance 推进阶段与记录对照指标；adopt_skill 优先合并既有 Skill 或生成纯 Skill 扩展（不提升工具权限）；revert_skill 回退已合并或创建的 Skill。',
    {
      action: 'string',
      id: 'string',
      query: 'string',
      scope: 'string',
      projectId: 'string',
      includeGlobal: 'boolean',
      fingerprint: 'string',
      title: 'string',
      summary: 'string',
      condition: 'string',
      exceptions: 'array',
      expiresAt: 'string',
      appliesToVersion: 'string',
      outcome: 'string',
      stage: 'string',
      sourceRef: 'string',
      beforeMetrics: 'object',
      afterMetrics: 'object',
      improved: 'boolean',
      reason: 'string',
      promoteToGlobal: 'boolean',
      targetSkillId: 'string',
      skillName: 'string',
      pluginId: 'string'
    },
    ['action'],
    {
      public: true,
      allowed: c => c.actor === 'user' || c.actor === 'system',
      async: true,
      confirm: a => a.promoteToGlobal === true,
      execute: async (c, a) => {
        const action = String(a.action)
        if (c.actor === 'system' && !['list', 'record'].includes(action)) fail('后台只能查询和提出经验候选', 403)
        // Strict scope enforcement: project threads and background project turns cannot read/write another project's experiences.
        const fixedProjectId = c.backgroundProjectId ?? c.thread.projectId ?? null
        const requestedProjectId = typeof a.projectId === 'string' && a.projectId.trim() ? a.projectId.trim() : null
        if (fixedProjectId && requestedProjectId && requestedProjectId !== fixedProjectId) {
          fail('禁止跨项目访问或写入其他项目的专用经验', 403)
        }
        const effectiveProjectId = fixedProjectId ?? requestedProjectId

        if (action === 'list') {
          return {
            items: listExperiences(c.db, {
              projectId: effectiveProjectId,
              includeGlobal: a.includeGlobal !== false,
              query: typeof a.query === 'string' ? a.query : undefined
            })
          }
        }
        if (action === 'record') {
          return recordExperience(c.db, {
            scope: effectiveProjectId ? `project:${effectiveProjectId}` : typeof a.scope === 'string' ? a.scope : 'global',
            projectId: effectiveProjectId,
            fingerprint: typeof a.fingerprint === 'string' ? a.fingerprint : undefined,
            title: required(a.title, 'title'),
            summary: required(a.summary, 'summary'),
            condition: typeof a.condition === 'string' ? a.condition : undefined,
            outcome: a.outcome as any,
            exceptions: a.exceptions,
            expiresAt: a.expiresAt,
            appliesToVersion: a.appliesToVersion,
            stage: 'candidate',
            sourceRef: typeof a.sourceRef === 'string' ? a.sourceRef : undefined
          })
        }
        const expId = required(a.id, 'id')
        const targetExp = getExperience(c.db, expId)
        if (targetExp.botId) fail('请在所属岗位查询该经验', 403)
        if (fixedProjectId && targetExp.projectId !== fixedProjectId) {
          fail('项目上下文禁止修改其他项目或全局经验记录', 403)
        }
        if (action === 'advance') {
          if (a.promoteToGlobal === true && c.actor === 'system' && fixedProjectId) {
            fail('后台项目任务禁止将项目专用经验静默提升为全局通用经验，请由用户确认后再提升', 403)
          }
          return advanceExperienceStage(c.db, expId, {
            stage: required(a.stage, 'stage') as any,
            beforeMetrics: a.beforeMetrics as any,
            afterMetrics: a.afterMetrics as any,
            improved: typeof a.improved === 'boolean' ? a.improved : undefined,
            reason: typeof a.reason === 'string' ? a.reason : undefined,
            promoteToGlobal: a.promoteToGlobal === true
          })
        }
        if (action === 'adopt_skill') {
          if (!c.plugins) fail('插件/Skill 宿主不可用', 409)
          return await adoptExperienceToSkill(c.db, c.plugins, expId, {
            targetSkillId: typeof a.targetSkillId === 'string' ? a.targetSkillId : undefined,
            skillName: typeof a.skillName === 'string' ? a.skillName : undefined,
            pluginId: typeof a.pluginId === 'string' ? a.pluginId : undefined,
            signal: c.signal
          })
        }
        if (action === 'revert_skill') {
          if (!c.plugins) fail('插件/Skill 宿主不可用', 409)
          return await revertExperienceSkill(c.db, c.plugins, expId, {
            reason: typeof a.reason === 'string' ? a.reason : undefined,
            signal: c.signal
          })
        }
        fail('不支持的经验管理操作')
      }
    }
  )
]
