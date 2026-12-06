import type { DatabaseSync } from 'node:sqlite'
import { one, owner } from '../db/primitives.ts'
import { homeApi } from '../home/index.ts'
import { canonicalizeOfferUrl } from '../home/spaces.ts'
import type { SpaceDeliveryAuth } from '../chat/principal.ts'

export type SourceCheckRecord = {
  tool: string
  query?: string
  url?: string
  ok: boolean
  count?: number
  error?: string
}

export type WrittenEntryRecord = {
  entryId: string
  collectionId: string
  outcome: 'created' | 'updated' | 'unchanged'
  sourceKey?: string | null
}

export type SpaceDeliveryReport = {
  issueKey: string
  projectLocalDate: string
  status: 'delivered' | 'delivered_empty' | 'partial' | 'failed'
  phase?: 'in_progress' | 'verified'
  incomplete?: boolean
  occurrenceId?: string
  verifiedByHost: boolean
  verifiedAt: string
  projectId: string
  spaceId: string
  collectionId: string
  issueCollectionId: string | null
  issueEntryId: string | null
  writtenEntryIds: string[]
  createdCount: number
  updatedCount: number
  sourcesChecked: SourceCheckRecord[]
  failedSources: SourceCheckRecord[]
  expectedSeedUrls?: string[]
  uncheckedSeedUrls?: string[]
  summary: string
}

function upsertIssueSummaryEntry(
  db: DatabaseSync,
  dir: string,
  spaceDelivery: SpaceDeliveryAuth,
  issueKey: string,
  projectLocalDate: string,
  report: { status: SpaceDeliveryReport['status']; itemCount: number; sourceSummary: string; summary: string; entryRefs: string }
): string | null {
  if (!spaceDelivery.issueCollectionId) return null
  try {
    const space = homeApi(db, {
      method: 'GET',
      path: '/spaces/' + encodeURIComponent(spaceDelivery.spaceId),
      body: {},
      dataDir: dir,
      principal: owner,
      query: new URLSearchParams()
    })
    const issueCol = space?.structure?.collections?.find((c: any) => c.id === spaceDelivery.issueCollectionId)
    if (!issueCol) return null
    const fieldMap = new Map<string, any>((issueCol.fields ?? []).map((f: any) => [String(f.id), f]))
    const statusLabelMap: Record<SpaceDeliveryReport['status'], string> = {
      delivered: '已交付',
      delivered_empty: '零新增',
      partial: '部分失败',
      failed: '失败'
    }
    const statusLabel = statusLabelMap[report.status]
    const candidateValues: Record<string, unknown> = {
      [spaceDelivery.issueDateField || 'issueDate']: projectLocalDate,
      status: statusLabel,
      itemCount: report.itemCount,
      sourceSummary: report.sourceSummary,
      summary: report.summary,
      [spaceDelivery.entriesRefField || 'entryRefs']: report.entryRefs
    }
    const values: Record<string, unknown> = {}
    for (const [fid, val] of Object.entries(candidateValues)) {
      const f = fieldMap.get(fid)
      if (!f) continue
      if (f.type === 'select' && Array.isArray(f.options) && !f.options.includes(val)) continue
      values[fid] = val
    }
    if (!Object.keys(values).length) return null
    const saved = homeApi(db, {
      method: 'POST',
      path: '/collections/' + encodeURIComponent(spaceDelivery.issueCollectionId) + '/entries/upsert',
      body: { sourceKey: issueKey, upsert: true, values },
      dataDir: dir,
      principal: owner,
      query: new URLSearchParams()
    })
    return saved?.id ? String(saved.id) : null
  } catch {
    return null
  }
}

function modelFalselyClaimsWrite(text: string): boolean {
  if (!text) return false
  if (/(?:0\s*条|零新增|无新增|没有新增|未发现新|暂无新|未写入)/i.test(text)) return false
  return /(?:已(?:成功)?(?:写入|添加|更新|收录|录入|保存|整理并写入)|共(?:写入|新增|更新|收录)\s*[1-9]\d*\s*条)/i.test(text)
}

export function computeUncheckedSeedUrls(expectedSeedUrls: string[], sourcesChecked: SourceCheckRecord[]): string[] {
  if (!expectedSeedUrls.length) return []
  const checkedNorm = new Set<string>()
  for (const s of sourcesChecked) {
    if (s.url) checkedNorm.add(canonicalizeOfferUrl(s.url))
    if (s.query && /^https?:\/\//i.test(s.query)) checkedNorm.add(canonicalizeOfferUrl(s.query))
  }
  return expectedSeedUrls.filter(u => !checkedNorm.has(canonicalizeOfferUrl(u)))
}

export function persistSpaceDeliveryProgress(
  db: DatabaseSync,
  occId: string,
  scheduleId: string,
  spaceDelivery: SpaceDeliveryAuth,
  projectLocalDate: string,
  writtenEntries: WrittenEntryRecord[],
  sourcesChecked: SourceCheckRecord[],
  expectedSeedUrls: string[],
  atIso: string
) {
  const issueKey = `issue:${scheduleId}:${projectLocalDate}`
  const targetEntries = writtenEntries.filter(w => w.collectionId === spaceDelivery.collectionId)
  const writtenIds = [...new Set(targetEntries.map(w => w.entryId).filter(Boolean))]
  const failedSources = sourcesChecked.filter(s => !s.ok)
  const uncheckedSeedUrls = computeUncheckedSeedUrls(expectedSeedUrls, sourcesChecked)
  const progress: SpaceDeliveryReport = {
    issueKey,
    projectLocalDate,
    status: 'partial',
    phase: 'in_progress',
    incomplete: true,
    occurrenceId: occId,
    verifiedByHost: false,
    verifiedAt: atIso,
    projectId: spaceDelivery.projectId,
    spaceId: spaceDelivery.spaceId,
    collectionId: spaceDelivery.collectionId,
    issueCollectionId: spaceDelivery.issueCollectionId ?? null,
    issueEntryId: null,
    writtenEntryIds: writtenIds,
    createdCount: targetEntries.filter(w => w.outcome === 'created').length,
    updatedCount: targetEntries.filter(w => w.outcome === 'updated').length,
    sourcesChecked,
    failedSources,
    ...(expectedSeedUrls.length ? { expectedSeedUrls, uncheckedSeedUrls } : {}),
    summary: `${projectLocalDate} 执行中：已检查 ${sourcesChecked.length} 项来源，暂存 ${writtenIds.length} 条写入（尚未完成最终核验）`
  }
  db.prepare('UPDATE automation_occurrences SET deliveryJson=? WHERE id=?').run(JSON.stringify(progress), occId)
}

export function verifySpaceDelivery(
  db: DatabaseSync,
  dir: string,
  schedule: any,
  spaceDelivery: SpaceDeliveryAuth,
  projectLocalDate: string,
  writtenEntries: WrittenEntryRecord[],
  sourcesChecked: SourceCheckRecord[],
  finalText: string,
  verifiedAt: string,
  occurrenceId: string,
  expectedSeedUrls: string[] = []
): { report: SpaceDeliveryReport; failedReason: string | null } {
  const issueKey = `issue:${schedule.id}:${projectLocalDate}`
  const targetEntries = writtenEntries.filter(w => w.collectionId === spaceDelivery.collectionId)
  const verifiedIds: string[] = []
  const seenIds = new Set<string>()
  let createdCount = 0
  let updatedCount = 0
  for (const w of targetEntries) {
    if (!w.entryId) continue
    const exists = one(db, 'SELECT id FROM collection_entries WHERE id=? AND collection_id=?', w.entryId, spaceDelivery.collectionId)
    if (!exists) continue
    if (!seenIds.has(w.entryId)) {
      seenIds.add(w.entryId)
      verifiedIds.push(w.entryId)
    }
    if (w.outcome === 'created') createdCount++
    else if (w.outcome === 'updated') updatedCount++
  }

  const okSources = sourcesChecked.filter(s => s.ok)
  const failedSources = sourcesChecked.filter(s => !s.ok)
  const uncheckedSeedUrls = computeUncheckedSeedUrls(expectedSeedUrls, sourcesChecked)
  const sourceSummary = sourcesChecked.length
    ? `检查 ${sourcesChecked.length} 项来源（成功 ${okSources.length}，失败 ${failedSources.length}${uncheckedSeedUrls.length ? `，未检查 ${uncheckedSeedUrls.length}` : ''}）` +
      (failedSources.length ? `；失败：${failedSources.map(s => s.url || s.query || s.tool).slice(0, 3).join('、')}` : '')
    : '未调用外部来源检索'

  let status: SpaceDeliveryReport['status']
  let failedReason: string | null = null

  if (verifiedIds.length > 0) {
    status = failedSources.length > 0 || uncheckedSeedUrls.length > 0 ? 'partial' : 'delivered'
  } else {
    if (failedSources.length > 0 && okSources.length === 0) {
      status = 'failed'
      failedReason = `全部来源检查失败（${failedSources.map(s => s.error || s.url || s.query).slice(0, 2).join('；')}），已保留上一期内容`
    } else if (okSources.length === 0) {
      status = 'failed'
      failedReason = modelFalselyClaimsWrite(finalText)
        ? '宿主回读核验失败：模型自述已写入，但目标空间集合实际写入为 0 条'
        : '宿主回读核验失败：既未实际写入目标空间集合，也未完成有效来源检查'
    } else if (modelFalselyClaimsWrite(finalText)) {
      status = 'failed'
      failedReason = '宿主回读核验失败：模型自述已写入，但目标空间集合实际写入为 0 条'
    } else if (failedSources.length > 0 || uncheckedSeedUrls.length > 0) {
      status = 'partial'
    } else {
      status = 'delivered_empty'
    }
  }

  const issueEntryId = status === 'failed'
    ? null
    : upsertIssueSummaryEntry(db, dir, spaceDelivery, issueKey, projectLocalDate, {
        status,
        itemCount: verifiedIds.length,
        sourceSummary,
        summary: status === 'partial' && verifiedIds.length === 0
          ? `部分来源检查失败或未完成（${sourceSummary}），本期暂未发现可写入条目，未确认全量无新增。`
          : finalText.slice(0, 600),
        entryRefs: verifiedIds.join(', ')
      })

  const report: SpaceDeliveryReport = {
    issueKey,
    projectLocalDate,
    status,
    phase: 'verified',
    incomplete: status === 'partial',
    occurrenceId,
    verifiedByHost: true,
    verifiedAt,
    projectId: spaceDelivery.projectId,
    spaceId: spaceDelivery.spaceId,
    collectionId: spaceDelivery.collectionId,
    issueCollectionId: spaceDelivery.issueCollectionId ?? null,
    issueEntryId,
    writtenEntryIds: verifiedIds,
    createdCount,
    updatedCount,
    sourcesChecked,
    failedSources,
    ...(expectedSeedUrls.length ? { expectedSeedUrls, uncheckedSeedUrls } : {}),
    summary: failedReason ?? (
      status === 'delivered_empty'
        ? `${projectLocalDate} 来源核验正常，本期无新增（${sourceSummary}）`
        : status === 'partial' && verifiedIds.length === 0
          ? `${projectLocalDate} 部分来源失败或未检查完整，暂未写入新条目，未确认全量无新增（${sourceSummary}）`
          : status === 'partial'
            ? `${projectLocalDate} 部分交付：已核验写入 ${verifiedIds.length} 条，存在失败或未完成来源（${sourceSummary}）`
            : `${projectLocalDate} 已核验写入 ${verifiedIds.length} 条（${sourceSummary}）`
    )
  }
  return { report, failedReason }
}
