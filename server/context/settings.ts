import { fail } from '../db/primitives.ts'
import { readLocal, writeLocal, modelSettings } from '../chat/model-settings.ts'

export type ContextSettings = {
  softThresholdRatio: number
  hardThresholdRatio: number
  minRecentTurns: number
  maxRecentTurns: number
  compactionModelId: string | null
  summarizerId: string | null
  autoRecall: boolean
  recallBudgetRatio: number
  embeddingModelId: string | null
  embeddingModelName: string | null
  embeddingPath: string
  dreamingEnabled: boolean
  dreamingIntervalMinutes: number
}

const fileName = 'context-settings.json'

export const defaultContextSettings: ContextSettings = {
  softThresholdRatio: 0.80,
  hardThresholdRatio: 0.92,
  minRecentTurns: 20,
  maxRecentTurns: 40,
  compactionModelId: null,
  summarizerId: null,
  autoRecall: true,
  recallBudgetRatio: 0.15,
  embeddingModelId: null,
  embeddingModelName: null,
  embeddingPath: '/embeddings',
  dreamingEnabled: false,
  dreamingIntervalMinutes: 60
}

export function contextSettings(dir: string): ContextSettings {
  const saved = readLocal<Partial<ContextSettings>>(dir, fileName, {})
  const hardThresholdRatio = typeof saved.hardThresholdRatio === 'number' && Number.isFinite(saved.hardThresholdRatio)
    ? Math.min(0.98, Math.max(0.65, saved.hardThresholdRatio)) : defaultContextSettings.hardThresholdRatio
  let softThresholdRatio = typeof saved.softThresholdRatio === 'number' && Number.isFinite(saved.softThresholdRatio)
    ? Math.min(0.90, Math.max(0.5, saved.softThresholdRatio)) : defaultContextSettings.softThresholdRatio
  if (softThresholdRatio >= hardThresholdRatio) {
    softThresholdRatio = Math.max(0.5, Number((hardThresholdRatio - 0.05).toFixed(2)))
  }
  const maxRecentTurns = typeof saved.maxRecentTurns === 'number' && Number.isSafeInteger(saved.maxRecentTurns)
    ? Math.min(80, Math.max(4, saved.maxRecentTurns)) : defaultContextSettings.maxRecentTurns
  let minRecentTurns = typeof saved.minRecentTurns === 'number' && Number.isSafeInteger(saved.minRecentTurns)
    ? Math.min(40, Math.max(2, saved.minRecentTurns)) : defaultContextSettings.minRecentTurns
  if (minRecentTurns > maxRecentTurns) minRecentTurns = maxRecentTurns
  return {
    ...defaultContextSettings,
    ...saved,
    softThresholdRatio,
    hardThresholdRatio,
    minRecentTurns,
    maxRecentTurns,
    recallBudgetRatio: typeof saved.recallBudgetRatio === 'number' && Number.isFinite(saved.recallBudgetRatio)
      ? Math.min(0.35, Math.max(0.05, saved.recallBudgetRatio)) : defaultContextSettings.recallBudgetRatio,
    dreamingIntervalMinutes: typeof saved.dreamingIntervalMinutes === 'number' && Number.isSafeInteger(saved.dreamingIntervalMinutes)
      ? Math.min(1440, Math.max(5, saved.dreamingIntervalMinutes)) : defaultContextSettings.dreamingIntervalMinutes,
    compactionModelId: typeof saved.compactionModelId === 'string' && saved.compactionModelId.trim() ? saved.compactionModelId.trim() : null,
    summarizerId: typeof saved.summarizerId === 'string' && saved.summarizerId.trim() ? saved.summarizerId.trim() : null,
    embeddingModelId: typeof saved.embeddingModelId === 'string' && saved.embeddingModelId.trim() ? saved.embeddingModelId.trim() : null,
    embeddingModelName: typeof saved.embeddingModelName === 'string' && saved.embeddingModelName.trim() ? saved.embeddingModelName.trim() : null,
    embeddingPath: typeof saved.embeddingPath === 'string' && /^\/[\w/-]+$/.test(saved.embeddingPath) ? saved.embeddingPath : '/embeddings',
    autoRecall: saved.autoRecall !== false,
    dreamingEnabled: saved.dreamingEnabled === true
  }
}

export function saveContextSettings(dir: string, input: any, pluginIds?: { summarizers?: string[]; embeddings?: string[] }): ContextSettings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('上下文设置格式无效')
  const next = contextSettings(dir)
  if (input.softThresholdRatio !== undefined) {
    if (typeof input.softThresholdRatio !== 'number' || !Number.isFinite(input.softThresholdRatio) || input.softThresholdRatio < 0.5 || input.softThresholdRatio > 0.90)
      fail('软触发阈值须在 0.50 到 0.90 之间')
    next.softThresholdRatio = input.softThresholdRatio
  }
  if (input.hardThresholdRatio !== undefined) {
    if (typeof input.hardThresholdRatio !== 'number' || !Number.isFinite(input.hardThresholdRatio) || input.hardThresholdRatio < 0.65 || input.hardThresholdRatio > 0.98)
      fail('硬触发阈值须在 0.65 到 0.98 之间')
    next.hardThresholdRatio = input.hardThresholdRatio
  }
  if (next.softThresholdRatio >= next.hardThresholdRatio) fail('软触发阈值须低于硬触发阈值')
  if (input.minRecentTurns !== undefined) {
    if (typeof input.minRecentTurns !== 'number' || !Number.isSafeInteger(input.minRecentTurns) || input.minRecentTurns < 2 || input.minRecentTurns > 40)
      fail('最小保留近期轮次须为 2 到 40 的整数')
    next.minRecentTurns = input.minRecentTurns
  }
  if (input.maxRecentTurns !== undefined) {
    if (typeof input.maxRecentTurns !== 'number' || !Number.isSafeInteger(input.maxRecentTurns) || input.maxRecentTurns < 4 || input.maxRecentTurns > 80)
      fail('最大保留近期轮次须为 4 到 80 的整数')
    next.maxRecentTurns = input.maxRecentTurns
  }
  if (next.minRecentTurns > next.maxRecentTurns) fail('最小近期轮次不能大于最大近期轮次')
  if (input.autoRecall !== undefined) {
    if (typeof input.autoRecall !== 'boolean') fail('自动召回开关须为布尔值')
    next.autoRecall = input.autoRecall
  }
  if (input.recallBudgetRatio !== undefined) {
    if (typeof input.recallBudgetRatio !== 'number' || !Number.isFinite(input.recallBudgetRatio) || input.recallBudgetRatio < 0.05 || input.recallBudgetRatio > 0.35)
      fail('历史召回预算占比须在 0.05 到 0.35 之间')
    next.recallBudgetRatio = input.recallBudgetRatio
  }
  if (input.dreamingEnabled !== undefined) {
    if (typeof input.dreamingEnabled !== 'boolean') fail('后台记忆整理开关须为布尔值')
    next.dreamingEnabled = input.dreamingEnabled
  }
  if (input.dreamingIntervalMinutes !== undefined) {
    if (typeof input.dreamingIntervalMinutes !== 'number' || !Number.isSafeInteger(input.dreamingIntervalMinutes) || input.dreamingIntervalMinutes < 5 || input.dreamingIntervalMinutes > 1440)
      fail('后台记忆整理间隔须为 5 到 1440 分钟')
    next.dreamingIntervalMinutes = input.dreamingIntervalMinutes
  }
  const configuredModels = modelSettings(dir).models
  if (input.compactionModelId !== undefined) {
    if (input.compactionModelId === null || input.compactionModelId === '') next.compactionModelId = null
    else if (typeof input.compactionModelId === 'string') {
      const target = configuredModels.find(m => m.id === input.compactionModelId && !('disabled' in m && m.disabled))
      if (!target) fail('所选压缩模型不存在或已停用', 404)
      next.compactionModelId = input.compactionModelId
    } else fail('压缩模型 ID 无效')
  }
  if (input.summarizerId !== undefined) {
    if (input.summarizerId === null || input.summarizerId === '') next.summarizerId = null
    else if (typeof input.summarizerId === 'string') {
      if (pluginIds?.summarizers && !pluginIds.summarizers.includes(input.summarizerId)) fail('所选摘要插件未启用', 404)
      next.summarizerId = input.summarizerId
    } else fail('摘要插件 ID 无效')
  }
  if (input.embeddingModelId !== undefined) {
    if (input.embeddingModelId === null || input.embeddingModelId === '') next.embeddingModelId = null
    else if (typeof input.embeddingModelId === 'string') {
      const isPlugin = input.embeddingModelId.startsWith('plugin:')
      if (isPlugin) {
        if (pluginIds?.embeddings && !pluginIds.embeddings.includes(input.embeddingModelId)) fail('所选 Embedding 插件未启用', 404)
      } else {
        const target = configuredModels.find(m => m.id === input.embeddingModelId && m.protocol !== 'codex' && !('disabled' in m && m.disabled))
        if (!target) fail('所选 Embedding 模型配置不存在或不支持 HTTP 向量接口', 404)
      }
      next.embeddingModelId = input.embeddingModelId
    } else fail('Embedding 模型 ID 无效')
  }
  if (input.embeddingModelName !== undefined) {
    if (input.embeddingModelName === null || input.embeddingModelName === '') next.embeddingModelName = null
    else if (typeof input.embeddingModelName === 'string' && input.embeddingModelName.trim().length <= 200) next.embeddingModelName = input.embeddingModelName.trim()
    else fail('Embedding 模型名称无效')
  }
  if (input.embeddingPath !== undefined) {
    if (typeof input.embeddingPath !== 'string' || !/^\/[\w/-]+$/.test(input.embeddingPath) || input.embeddingPath.includes('//') || input.embeddingPath.length > 120)
      fail('Embedding 接口路径无效')
    next.embeddingPath = input.embeddingPath
  }
  writeLocal(dir, fileName, next)
  return next
}
