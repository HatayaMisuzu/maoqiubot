import { fail } from '../../db/primitives.ts'
import { modelSettings } from '../model-settings.ts'
import { modelHubAction, probeModelHub } from '../../workbench/model-hub.ts'
import { nativeHubResource } from '../../workbench/native-resource.ts'
import { subbotRoleAction } from '../../workbench/roles.ts'
import { workboardAction } from '../../workbench/workboard.ts'
import { define, directOwner, scopeId, type Tool } from './shared.ts'

export const workPlanningTools: Tool[] = [
  define(
    'workboard_manage',
    '跨会话维护计划、任务/目标关联及备忘。问进展先查 list，按 nextOffset 和 snapshot 翻页，同名事项变更前请用户澄清。仅续接剩余工作用 continue，须提供事项 id、expectedRevision、原 runId 和补做内容 reason。list/get 查看实际运行、文件、工具和交付证据；create/update 调整 details {title, objective, kind, complexity, steps, criteria, acceptanceChecks, requiredTools, dependsOn, constraints, next}。自动验收可复用 Goals 的 file/test/metric 规则，并用 deliverable、sources、tool 规则核验实际产物；tool 用 matches:[{path:JSON Pointer,equals:确定值}] 核验最新实际结果，可选 subject 同结构字段仅区分同工具的独立对象，不能用预期成功值筛选旧结果。没有客观规则的语义条件仍由用户或已授权工作资源核对。授权参数 autoVerify、autoArchive、autoRecover 分别控制自动验收、通过后归档及保留原任务现场自动修复。dispatch 手动派发。简单问题无需计划。',
    {
      action: 'string',
      id: 'string',
      expectedRevision: 'integer',
      details: 'object',
      taskId: 'string',
      goalId: 'string',
      notBefore: 'string',
      priority: 'integer',
      reason: 'string',
      autoVerify: 'boolean',
      autoArchive: 'boolean',
      autoRecover: 'boolean',
      autoHandoff: 'boolean',
      instanceId: 'string',
      runId: 'string',
      offset: 'integer',
      limit: 'integer',
      snapshot: 'string',
      group: 'string',
      includeArchived: 'boolean'
    },
    ['action'],
    {
      group: 'task',
      allowed: c => directOwner(c) && c.plugins?.hasFeature('workboard') === true,
      confirm: a => ['authorize', 'pause', 'resume', 'cancel', 'archive', 'dispatch', 'continue', 'revoke'].includes(String(a.action)),
      execute: (c, a) => workboardAction(c.db, c.dir, c.plugins, c.thread.id, a, 'main', new Set(c.allowedInstances.map(i => i.id)))
    }
  ),
  define(
    'model_hub_manage',
    '查看独立工作资源 list，按 nextOffset 和 snapshot 翻页，host_models 查已保存的工作模型和实例。channel 管理渠道权益、到期、并发、额度及 reset (rolling/daily/monthly)；quotaOwner 明确关联共享账户或权益，同归属渠道合并计量和额度规则，不按品牌推测共享。provision 引用已保存工作 API 模型，实际探测后绑定组合。discover_native 在空闲本地原生 instanceId 建立真实预读会话读取当前供应商模型目录，不发推理。provision_native 用 channelId 和 details {instanceId,name,modelRef?,effort?,taskTypes,restrictions} 从真实目录登记原生组合，不改原生配置。configure_native 用相同参数及可选已保存 providerId，复用 Agent 管理器应用配置后发现并登记；忙实例返回 pending_apply 且不登记组合，空闲后重试；应用失败查看 configuration 的 rolledBack/recoveryRequired，不能将待生效或回滚失败视为可用。probe 实测 API text/structured/tools 并计量；tools 要求已配置工具调用的小毛球。登记 route/provision/configure_native 时可在 details.research {enabled,capabilities,maxCalls} 同次授权研究；宿主在新登记、版本变化、证据过期或实测失败后自动创建并去重工作项，无研究授权时不自行花费。research 用组合 id/expectedRevision 和 details {enabled,capabilities,maxCalls} 更新研究授权，沿用任务板执行和等待；查看 research.itemId 对应工作项获取状态与等待原因，停止新增研究不等于取消在途任务。route 管理组合；evidence 登记来源及原始发布日期；choose 预览路由，details.compareHistory 为 true 时按相同 taskType、版本和执行方式对比本机首次验收率，仅用于此次预览。区分 API 请求、原生运行和上游 Token 回执，原生逐次请求数及无回执用量保持未知，本地观测不代表上游账户余额。凭据通过宿主安全入口输入。',
    {
      action: 'string',
      id: 'string',
      expectedRevision: 'integer',
      channelId: 'string',
      details: 'object',
      offset: 'integer',
      limit: 'integer',
      snapshot: 'string'
    },
    ['action'],
    {
      group: 'task',
      async: true,
      allowed: c => directOwner(c) && c.plugins?.hasFeature('model-hub') === true,
      confirm: a => {
        const d = a.details as Record<string, unknown> | undefined
        return (
          (a.action === 'route' && (d?.enabled === true || Boolean(d?.recheckHours))) ||
          ['probe', 'provision'].includes(String(a.action)) ||
          (a.action === 'channel' && (d?.state === 'available' || d?.paid === true || Boolean(a.id)))
        )
      },
      execute: (c, a) => {
        if (a.action === 'host_models') {
          const settings = modelSettings(c.dir, c.plugins?.providers())
          return {
            activeId: settings.activeId,
            models: settings.models.map(m =>
              'model' in m
                ? { id: m.id, name: m.name, modelVersion: m.model, protocol: m.protocol, configStatus: m.configStatus }
                : { id: m.id, name: m.name, protocol: m.protocol }
            ),
            instances: c.allowedInstances.map(i => ({
              id: i.id,
              name: i.name,
              adapter: i.adapterKey
            }))
          }
        }
        if (a.details && Object.keys(a.details).some(key => /(?:api.?key|password|secret|credential|headers|tokenValue)/i.test(key)))
          fail('请在宿主模型设置使用安全凭据入口', 403)
        const allowed = new Set(c.allowedInstances.map(i => i.id))
        if (['discover_native', 'provision_native', 'configure_native'].includes(String(a.action)))
          return nativeHubResource(
            c.db,
            c.dir,
            c.plugins,
            scopeId(c),
            { ...a, originThreadId: c.thread.id },
            allowed,
            c.signal,
            c.agentModelHooks
          )
        if (a.action === 'provision' || a.action === 'probe')
          return probeModelHub(c.db, c.dir, c.plugins, scopeId(c), { ...a, originThreadId: c.thread.id }, allowed, c.signal)
        return modelHubAction(c.db, c.dir, c.plugins, scopeId(c), { ...a, originThreadId: c.thread.id }, allowed)
      }
    }
  ),
  define(
    'subbot_role_manage',
    '初始化和维护长期岗位。create 将真实小毛球、独立工作模型与可选日程绑定；details 包含 name,mission,workflow,deliverable,criteria,tools,plugins,skills,channels,knowledge，可引用 routeId 共用额度，或 resourceRoutes:[{routeId,modelId}] 声明已授权的候选工作组合；岗位只在两次日程之间选择候选，当前轮次不切换，资源耗尽且无兼容候选则等待，不回退主模型。可启用 verifySourceLinks 核对实际读取的来源及重复引用。schedule 指定 triggerKind / triggerConfig / timezone 与可选 webDomains / seedUrls。get 查看实际配置、经验和运行；update/pause/resume/feedback/trial/adopt/revert/rollback/growth 修改已初始化岗位。临时小毛球沿用 subbot_manage。',
    {
      action: 'string',
      botId: 'string',
      expectedRevision: 'integer',
      expectedBotRevision: 'integer',
      modelId: 'string',
      details: 'object',
      schedule: 'object',
      title: 'string',
      feedback: 'string',
      reason: 'string',
      experienceId: 'string',
      baselineId: 'string',
      occurrenceId: 'string',
      restoreRevision: 'integer',
      workflow: 'array',
      enabled: 'boolean'
    },
    ['action'],
    {
      group: 'task',
      allowed: directOwner,
      confirm: a => !['get', 'feedback'].includes(String(a.action)),
      execute: (c, a) => subbotRoleAction(c.db, c.dir, c.plugins, c.thread.id, a, 'main', c.current.id)
    }
  )
]
