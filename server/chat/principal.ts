export type InitiatorKind = 'owner' | 'main_bot' | 'subbot' | 'work_bot' | 'system'
export type ExecutorKind = 'main_bot' | 'subbot' | 'work_bot' | 'system'
export type InstructionOrigin =
  | 'user_direct'
  | 'main_delegated'
  | 'team_message'
  | 'schedule'
  | 'goal'
  | 'coordination'

export type SubbotPermissions = {
  allowedTools: string[]
  allowedPlugins: string[]
  readRoots: string[]
  writeRoots: string[]
  allowHomeRead: boolean
  allowHomeWrite: boolean
  allowPersonalMemory: boolean
  allowDelegate: boolean
  allowedDelegateIds: string[]
  allowExternalShare: boolean
  maxSteps: number
  maxToolCalls: number
  maxDurationMs: number
}

export type ExecutionPrincipal = {
  initiator: InitiatorKind
  executorKind: ExecutorKind
  executorId: string
  instructionOrigin: InstructionOrigin
  projectId: string | null
  taskId?: string | null
  runId?: string | null
  teamId?: string | null
  subbotRevision?: number
  subbotPermissions?: SubbotPermissions | null
  allowedToolsOverride?: ReadonlySet<string> | null
  allowedInstanceIds?: ReadonlySet<string> | null
}

export function mainUserPrincipal(projectId: string | null): ExecutionPrincipal {
  return {
    initiator: 'owner',
    executorKind: 'main_bot',
    executorId: 'main',
    instructionOrigin: 'user_direct',
    projectId
  }
}

export function subbotPrincipal(opts: {
  subbotId: string
  subbotRevision: number
  initiator: InitiatorKind
  instructionOrigin: InstructionOrigin
  projectId: string | null
  permissions: SubbotPermissions
  taskId?: string | null
  runId?: string | null
  teamId?: string | null
  allowedToolsOverride?: ReadonlySet<string> | null
  allowedInstanceIds?: ReadonlySet<string> | null
}): ExecutionPrincipal {
  return {
    initiator: opts.initiator,
    executorKind: 'subbot',
    executorId: opts.subbotId,
    instructionOrigin: opts.instructionOrigin,
    projectId: opts.projectId,
    taskId: opts.taskId ?? null,
    runId: opts.runId ?? null,
    teamId: opts.teamId ?? null,
    subbotRevision: opts.subbotRevision,
    subbotPermissions: opts.permissions,
    allowedToolsOverride: opts.allowedToolsOverride ?? null,
    allowedInstanceIds: opts.allowedInstanceIds ?? null
  }
}
