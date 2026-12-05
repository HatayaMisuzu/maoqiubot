import { fail } from '../../db/index.ts'
import { modelSettings } from '../model-settings.ts'
import { modelHubAction } from '../../workbench/model-hub.ts'
import { subbotRoleAction } from '../../workbench/roles.ts'
import { workboardAction } from '../../workbench/workboard.ts'
import { define, directOwner, scopeId, type Tool } from './shared.ts'

export const workPlanningTools: Tool[] = [
  define(
    'workboard_manage',
    '跨会话维护计划、任务/目标关联及备忘。list/get 查看真实运行、步骤与证据；create/update 调整 details {title, objective, kind, complexity, steps, criteria, dependsOn, constraints, next}。pause/resume/cancel/archive 管理事项；authorize/revoke 切换后台派发授权，dispatch 手动派发。简单问题无需计划。',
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
    '查看独立工作资源 list，host_models 查询可引用的宿主模型及实际实例。channel 写入渠道 {name,source,sourceUrl,entitlement,state,purpose,timezone,startsAt,expiresAt,unit,limit,windowHours,concurrency,rpm,tpm,sessionCalls,paid}；route 登记 {name,instanceId,modelRef,modelVersion,providerId,effort,enabled,taskTypes,restrictions}；evidence 更新来源版本和结论；choose 预览路由。使用现有安全输入配置密钥，参数中不得携带密钥。',
    { action: 'string', id: 'string', expectedRevision: 'integer', channelId: 'string', details: 'object' },
    ['action'],
    {
      group: 'task',
      allowed: c => directOwner(c) && c.plugins?.hasFeature('model-hub') === true,
      confirm: a => {
        const d = a.details as Record<string, unknown> | undefined
        return (
          (a.action === 'route' && d?.enabled === true) ||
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
        return modelHubAction(c.db, c.dir, c.plugins, scopeId(c), a, new Set(c.allowedInstances.map(i => i.id)))
      }
    }
  ),
  define(
    'subbot_role_manage',
    '初始化和维护长期岗位。create 将真实小毛球、独立工作模型与可选日程绑定；details 包含 name,mission,workflow,deliverable,criteria,tools,plugins,skills,channels,knowledge。schedule 指定 triggerKind / triggerConfig / timezone 与可选 webDomains / seedUrls。get 查看实际配置、经验和运行；update/pause/resume/feedback/trial/adopt/revert/rollback/growth 修改已初始化岗位。临时小毛球沿用 subbot_manage。',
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
