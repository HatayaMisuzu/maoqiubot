import { fail } from '../../db/index.ts'
import { readRole, roleGrowthAction } from '../../workbench/roles.ts'
import { define, type Tool } from './shared.ts'

export const roleGrowthTools: Tool[] = [
  define(
    'subbot_role_improve',
    '只维护当前执行者自己的长期岗位专业资产。inspect 查看真实运行、错误及成长候选；propose 提交 experienceId、baselineId、expectedRevision、patch（workflow/knowledge/channels/skills/prompt）、metric 及 validation，宿主在正常日程试用并比较。超出轻量能力时用 delegate：相同实证字段、task {objective,criteria,acceptanceChecks,requiredTools,maxCalls,routeId?}、patchPath（工作区JSON补丁文件），复用已授权专业实例的任务板和模型路由；查看返回 itemId 的实际状态，完成后 propose 只能从宿主验收过的补丁文件进入试用。未验收或失败不提升为Skill。不能改变职责、验收或权限；没有实证障碍时无需调用。',
    {
      action: 'string',
      experienceId: 'string',
      baselineId: 'string',
      expectedRevision: 'integer',
      patch: 'object',
      metric: 'string',
      validation: 'string',
      task: 'object',
      patchPath: 'string'
    },
    ['action'],
    {
      allowed: c =>
        c.principal?.executorKind === 'subbot' &&
        readRole(c.db, c.principal.executorId, c.thread.projectId ?? null)?.details.growth === true,
      execute: (c, a) => {
        if (c.principal?.executorKind !== 'subbot') fail('岗位成长仅供当前岗位执行者使用', 403)
        return roleGrowthAction(c.db, c.plugins, c.principal.executorId, c.thread.projectId ?? null, a, {
          dir: c.dir,
          allowedInstances: new Set(c.allowedInstances.map(instance => instance.id)),
          allowDelegate:
            c.principal.subbotPermissions?.allowDelegate === true &&
            (!c.principal.backgroundAuth || c.principal.backgroundAuth.allowDelegate === true)
        })
      }
    }
  )
]
