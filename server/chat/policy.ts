import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fail, required } from '../db/primitives.ts'
import { readLocal, writeLocal } from './model-settings.ts'
import { allowedRoot } from './files.ts'
import {
  defaultSubbotManagementPolicy,
  isLegacyDefaultChatPolicy,
  normalizeSubbotManagementPolicy,
  subbotManagementPolicy,
  type SubbotManagementPolicy
} from '../subbots/index.ts'

export type Policy = {
  policySchemaVersion?: number
  task: boolean
  memory: boolean
  homeContent: boolean
  homeSpace: boolean
  personalInProject: boolean
  readRoots: string[]
  writeRoots: string[]
  pluginCreator?: boolean
  desktop?: boolean
  memoryCandidates?: boolean
  routineWrites?: boolean
  routineRouting?: boolean
  projectDirectories?: boolean
  toolBudget?: number
  toolHardLimit?: number
  approvalTtlMs?: number
  authorizationPreset?: 'conservative' | 'project_autonomous'
  subbotManagement?: SubbotManagementPolicy
  migratedFromLegacyDefault?: boolean
  legacyPolicyConflict?: boolean
}

const policyFile = 'chat-policy.json'
const legacyBackupFile = 'chat-policy.legacy.bak.json'

export function defaultHighAutonomyPolicy(): Policy {
  return {
    policySchemaVersion: 2,
    authorizationPreset: 'project_autonomous',
    task: true,
    memory: true,
    homeContent: true,
    homeSpace: true,
    personalInProject: false,
    readRoots: [],
    writeRoots: [],
    routineWrites: true,
    routineRouting: true,
    toolBudget: 25,
    toolHardLimit: 120,
    subbotManagement: defaultSubbotManagementPolicy('project_autonomous')
  }
}

export function migrateLegacyChatPolicy(dir: string): {
  status: 'fresh_default' | 'already_v2' | 'migrated' | 'preserved_custom'
  policy: Policy
  backupPath?: string
} {
  const fullPath = join(dir, policyFile)
  if (!existsSync(fullPath)) {
    return { status: 'fresh_default', policy: defaultHighAutonomyPolicy() }
  }
  const raw = readLocal<Policy>(dir, policyFile, defaultHighAutonomyPolicy())
  if (Number(raw.policySchemaVersion ?? 0) >= 2 || raw.authorizationPreset !== undefined) {
    return { status: 'already_v2', policy: { ...raw, subbotManagement: subbotManagementPolicy(dir) } }
  }
  if (!isLegacyDefaultChatPolicy(raw as Record<string, unknown>)) {
    return {
      status: 'preserved_custom',
      policy: {
        ...raw,
        legacyPolicyConflict: true,
        subbotManagement: subbotManagementPolicy(dir)
      }
    }
  }
  const backupPath = join(dir, legacyBackupFile)
  if (!existsSync(backupPath)) {
    try {
      writeFileSync(backupPath, readFileSync(fullPath, 'utf8'), { mode: 0o600 })
    } catch {}
  }
  const migrated: Policy = {
    ...defaultHighAutonomyPolicy(),
    ...raw,
    policySchemaVersion: 2,
    authorizationPreset: 'project_autonomous',
    homeContent: true,
    homeSpace: true,
    routineWrites: true,
    routineRouting: true,
    toolBudget: raw.toolBudget ?? 25,
    toolHardLimit: raw.toolHardLimit ?? 120,
    migratedFromLegacyDefault: true,
    subbotManagement: subbotManagementPolicy(dir)
  }
  writeLocal(dir, policyFile, migrated)
  return { status: 'migrated', policy: migrated, backupPath }
}

export function rollbackLegacyChatPolicy(dir: string): { restored: boolean; policy: Policy } {
  const backupPath = join(dir, legacyBackupFile)
  if (!existsSync(backupPath)) {
    return { restored: false, policy: chatPolicy(dir) }
  }
  const backup = JSON.parse(readFileSync(backupPath, 'utf8')) as Policy
  writeLocal(dir, policyFile, {
    ...backup,
    routineWrites: backup.routineWrites ?? false,
    routineRouting: backup.routineRouting ?? false,
    policySchemaVersion: 2,
    authorizationPreset: 'conservative'
  })
  return { restored: true, policy: chatPolicy(dir) }
}

export const chatPolicy = (dir: string): Policy => {
  const raw = readLocal<Policy | null>(dir, policyFile, null)
  if (!raw) return defaultHighAutonomyPolicy()
  if (Number(raw.policySchemaVersion ?? 0) < 2 && raw.authorizationPreset === undefined) {
    if (isLegacyDefaultChatPolicy(raw as Record<string, unknown>)) {
      return {
        ...defaultHighAutonomyPolicy(),
        ...raw,
        policySchemaVersion: 2,
        authorizationPreset: 'project_autonomous',
        homeContent: true,
        homeSpace: true,
        routineWrites: true,
        routineRouting: true,
        toolBudget: raw.toolBudget ?? 25,
        toolHardLimit: raw.toolHardLimit ?? 120,
        migratedFromLegacyDefault: true,
        subbotManagement: subbotManagementPolicy(dir)
      }
    }
    return {
      ...raw,
      legacyPolicyConflict: true,
      subbotManagement: subbotManagementPolicy(dir)
    }
  }
  return { ...raw, subbotManagement: subbotManagementPolicy(dir) }
}

export function saveChatPolicy(dir: string, b: any) {
  const p = chatPolicy(dir)
  p.policySchemaVersion = 2
  delete p.legacyPolicyConflict
  for (const key of [
    'task',
    'memory',
    'homeContent',
    'homeSpace',
    'personalInProject',
    'pluginCreator',
    'desktop',
    'memoryCandidates',
    'routineWrites',
    'routineRouting',
    'projectDirectories'
  ] as const) {
    if (b[key] === undefined) continue
    if (typeof b[key] !== 'boolean') fail('工具授权须为布尔值')
    p[key] = b[key]
  }
  for (const key of ['readRoots', 'writeRoots'] as const) {
    if (b[key] === undefined) continue
    if (!Array.isArray(b[key]) || b[key].length > 10) fail('每组最多配置十个资料目录')
    p[key] = [...new Set<string>(b[key].map((v: unknown) => allowedRoot(required(v, '资料目录'), dir)))]
  }
  if (b.authorizationPreset !== undefined) {
    if (!['conservative', 'project_autonomous'].includes(String(b.authorizationPreset))) {
      fail('authorizationPreset 须为 conservative 或 project_autonomous')
    }
    p.authorizationPreset = b.authorizationPreset
    if (b.authorizationPreset === 'project_autonomous') {
      p.task = true
      p.memory = true
      p.homeContent = true
      p.homeSpace = true
      p.routineRouting = true
      p.routineWrites = true
      p.subbotManagement = normalizeSubbotManagementPolicy(
        {
          ...(p.subbotManagement ?? {}),
          enabled: true,
          allowCreate: true,
          allowFactCoordination: true,
          allowUpdateRole: true,
          allowAssignTools: true,
          allowSelectModel: true,
          allowManageTeams: true,
          allowPauseArchive: true,
          allowDeleteArchived: false,
          ...(b.subbotManagement && typeof b.subbotManagement === 'object' ? b.subbotManagement : {})
        },
        p.subbotManagement ?? defaultSubbotManagementPolicy('project_autonomous')
      )
    } else if (b.authorizationPreset === 'conservative') {
      p.routineRouting = false
      p.routineWrites = false
      p.subbotManagement = normalizeSubbotManagementPolicy(
        {
          ...(p.subbotManagement ?? {}),
          enabled: false,
          ...(b.subbotManagement && typeof b.subbotManagement === 'object' ? b.subbotManagement : {})
        },
        p.subbotManagement ?? defaultSubbotManagementPolicy('conservative')
      )
    }
  }
  if (b.approvalTtlMs !== undefined) {
    if (!Number.isSafeInteger(b.approvalTtlMs) || b.approvalTtlMs < 60_000 || b.approvalTtlMs > 86_400_000) {
      fail('approvalTtlMs 须为 60000 到 86400000 毫秒的整数')
    }
    p.approvalTtlMs = b.approvalTtlMs
  }
  for (const [key, min, max] of [
    ['toolBudget', 5, 500],
    ['toolHardLimit', 10, 500]
  ] as const) {
    if (b[key] === undefined) continue
    if (!Number.isSafeInteger(b[key]) || b[key] < min || b[key] > max) fail(key + ' 须为 ' + min + ' 到 ' + max + ' 的整数')
    p[key] = b[key]
  }
  if ((p.toolBudget ?? 25) > (p.toolHardLimit ?? 120)) fail('软工具预算不能高于硬上限')
  if (b.subbotManagement !== undefined && b.authorizationPreset === undefined) {
    p.subbotManagement = normalizeSubbotManagementPolicy(
      b.subbotManagement,
      p.subbotManagement ?? defaultSubbotManagementPolicy('project_autonomous')
    )
  }
  writeLocal(dir, policyFile, p)
  return p
}
