import { fail } from '../../db/index.ts'
import { modelSettings } from '../model-settings.ts'
import { modelHubAction, probeModelHub } from '../../workbench/model-hub.ts'
import { subbotRoleAction } from '../../workbench/roles.ts'
import { workboardAction } from '../../workbench/workboard.ts'
import { define, directOwner, scopeId, type Tool } from './shared.ts'

export const workPlanningTools: Tool[] = [
  define(
    'workboard_manage',
    '跨会话维护计划、任务/目标关联及备忘。list/get 查看实际证据；create/update 调整 details {title, objective, kind, complexity, steps, criteria, dependsOn, constraints, next}。pause/resume/cancel/archive 管理事项；authorize/revoke 切换后台派发授权。用户可用 autoVerify 授权常规计算条件“计算 表达式 = 精确分数”的自动验收。dispatch 手动派发。简单问题无需计划。',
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
      instanceId: 'string',
      includeArchived: 'boolean'
    },
    ['action'],
    {
      group: 'task',
      allowed: c => directOwner(c) && c.plugins?.hasFeature('workboard') === true,
      confirm: a => ['authorize', 'pause', 'resume', 'cancel', 'archive', 'dispatch'].includes(String(a.action)),
      execute: (c, a) => workboardAction(c.db, c.dir, c.plugins, c.thread.id, a, 'main', new Set(c.allowedInstances.map(i => i.id)))
    }
  ),
  define(
    'model_hub_manage',
    '查看独立工作资源 list，host_models 查已保存的工作模型和实例。channel 管理渠道权益、到期、并发、额度及 reset (rolling/daily/monthly)。provision 引用已保存工作模型，实际探测后绑定组合，details {name,modelRef,instanceId 或 createApiBot,taskTypes,restrictions}。probe 等待组合空闲后实测 text 或 structured，计入渠道用量。route 管理指定实例和原生供应商；evidence 登记来源及原始发布日期；choose 预览路由。凭据通过宿主安全入口输入。',
    { action: 'string', id: 'string', expectedRevision: 'integer', channelId: 'string', details: 'object' },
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
        if (a.action === 'provision' || a.action === 'probe') return probeModelHub(c.db, c.dir, c.plugins, scopeId(c), a, allowed, c.signal)
        return modelHubAction(c.db, c.dir, c.plugins, scopeId(c), a, allowed)
      }
    }
  ),
  define(
    'subbot_role_manage',
    '初始化和维护长期岗位。create 将真实小毛球、独立工作模型与可选日程绑定；details 包含 name,mission,workflow,deliverable,criteria,tools,plugins,skills,channels,knowledge，可引用 routeId 共用额度，可启用 verifySourceLinks 核对实际读取的来源及重复引用。schedule 指定 triggerKind / triggerConfig / timezone 与可选 webDomains / seedUrls。get 查看实际配置、经验和运行；update/pause/resume/feedback/trial/adopt/revert/rollback/growth 修改已初始化岗位。临时小毛球沿用 subbot_manage。',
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
