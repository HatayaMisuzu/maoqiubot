export type InitiatorKind = 'owner' | 'main_bot' | 'subbot' | 'work_bot' | 'system'
export type ExecutorKind = 'main_bot' | 'subbot' | 'work_bot' | 'system'
export type InstructionOrigin =
  | 'user_direct'
  | 'main_delegated'
  | 'team_message'
  | 'schedule'
  | 'goal'
  | 'coordination'

export type BudgetPresetId = 'quick' | 'standard' | 'complex'
export type ExplicitSubbotLimitKey = 'maxSteps' | 'maxToolCalls' | 'maxDurationMs'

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
  budgetPreset?: BudgetPresetId
  explicitLimits?: ExplicitSubbotLimitKey[]
}

export type SpaceDeliveryAuth = {
  projectId: string
  spaceId: string
  collectionId: string
  issueCollectionId?: string | null
  allowedFields?: string[]
  protectedFields?: string[]
  requireDeliveryCheck?: boolean
  issueDateField?: string
  entriesRefField?: string
}

export type WebSearchAuth = {
  enabled: boolean
  topic: string
  allowedDomains?: string[]
  seedUrls?: string[]
}

export type BackgroundAuthorization = {
  sourceKind: 'schedule' | 'goal'
  sourceId: string
  sourceRevision: number
  authVersion: number
  projectId: string | null
  allowDelegate?: boolean
  allowedTools?: readonly string[]
  spaceDelivery?: SpaceDeliveryAuth | null
  webSearch?: WebSearchAuth | null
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
  backgroundAuth?: BackgroundAuthorization | null
}

export type DataSharing = { shareProject: boolean; sharePersonal: boolean; shareAttachments: boolean }

export function effectiveDataSharing(input: {
  provider: 'fixture' | 'codex' | 'configured' | 'plugin' | 'unknown'
  model?: DataSharing | null
  permissions?: Pick<SubbotPermissions, 'allowExternalShare'> | null
  round?: Partial<DataSharing> | null
}): DataSharing {
  const approved = input.provider === 'fixture' ||
    (input.permissions?.allowExternalShare !== false &&
      (input.provider === 'configured' || input.provider === 'codex'))
  // A local Codex client can send prompts to the user's configured remote provider.
  // Its native model selection is explicit, while plugin model data flow is unknown.
  const native = input.provider === 'codex' || input.provider === 'fixture'
  return {
    shareProject: approved && (native || input.model?.shareProject === true) && input.round?.shareProject !== false,
    sharePersonal: approved && (native || input.model?.sharePersonal === true) && input.round?.sharePersonal !== false,
    shareAttachments: approved && (native || input.model?.shareAttachments === true) && input.round?.shareAttachments !== false
  }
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
  backgroundAuth?: BackgroundAuthorization | null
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
    allowedInstanceIds: opts.allowedInstanceIds ?? null,
    backgroundAuth: opts.backgroundAuth ?? null
  }
}

export function systemMainPrincipal(opts: {
  instructionOrigin: 'schedule' | 'goal'
  projectId: string | null
  allowedToolsOverride?: ReadonlySet<string> | null
  allowedInstanceIds?: ReadonlySet<string> | null
  backgroundAuth: BackgroundAuthorization
}): ExecutionPrincipal {
  return {
    initiator: 'system',
    executorKind: 'main_bot',
    executorId: 'main',
    instructionOrigin: opts.instructionOrigin,
    projectId: opts.projectId,
    allowedToolsOverride: opts.allowedToolsOverride ?? null,
    allowedInstanceIds: opts.allowedInstanceIds ?? null,
    backgroundAuth: opts.backgroundAuth
  }
}
