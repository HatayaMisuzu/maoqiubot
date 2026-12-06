import { fail } from '../../db/primitives.ts'
import { readRole, roleGrowthAction } from '../../workbench/roles.ts'
import { define, type Tool } from './shared.ts'

export const roleGrowthTools: Tool[] = [
  define(
    'subbot_role_improve',
    '维护当前岗位的专业资产。inspect 查看真实运行、错误及候选；propose 提交 experienceId、baselineId、expectedRevision、patch（workflow/knowledge/channels/skills/tools/prompt）、metric 及 validation。先发现并核对候选工具 Schema 或 Skill，仅采用当前岗位和日程已授权的能力。宿主在正常日程试用，凭实际调用回执比较。专业改进用 delegate：相同实证字段、task {objective,criteria,acceptanceChecks,requiredTools,maxCalls,routeId?}、patchPath（工作区 JSON 补丁文件）；核对返回 itemId 的状态，完成后 propose 读取宿主验收过的补丁。岗位职责、验收和权限由原入口管理。',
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
