import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../server/index.ts'
import { openDatabase } from '../server/db/index.ts'
import {
  canRetryRejectedHypothesis,
  computeCriteriaDigest,
  evaluateCandidateExperiment
} from '../server/self-improve/experiments.ts'
import { concludeLowRiskTrial } from '../server/self-improve/index.ts'
import { runSelfUpdate } from '../scripts/self-update.mjs'

function makeDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

async function api(baseUrl, token, path, method = 'GET', body) {
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  })
  const text = await res.text()
  const json = text ? JSON.parse(text) : null
  return { status: res.status, json }
}

async function waitFor(predicate, timeoutMs = 8000, stepMs = 40) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await predicate()
    if (val) return val
    await new Promise(r => setTimeout(r, stepMs))
  }
  throw Error(`waitFor timed out after ${timeoutMs}ms`)
}

test('Stage 03: fixed-baseline experiment evaluation, simplification keep, anti-tampering & rejected-hypothesis recall', async t => {
  const dir = makeDir('maoqiu-v18-s3-exp-')
  let app
  t.after(async () => {
    if (app) await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // 1. Unit verification of autoresearch-style evaluator
  const criteria = {
    objective: '降低重复通知并保持任务回执准确率',
    checks: ['duplicate_notice_count == 0', 'receipt_accuracy == 100%'],
    invariants: ['legacy_reminders_preserved', 'no_unconfirmed_writes']
  }
  const fixedDigest = computeCriteriaDigest(criteria)
  const tamperedDigest = computeCriteriaDigest({ ...criteria, checks: ['duplicate_notice_count <= 5'] })

  // Real fix -> keep
  const keptFix = evaluateCandidateExperiment({
    problem: '重复发送已完成日报通知',
    hypothesis: '增加 notified=1 原子更新防重入',
    baselineRef: 'commit:base001',
    candidateRef: 'worktree:fix-dup',
    expectedCriteriaDigest: fixedDigest,
    candidateCriteriaDigest: fixedDigest,
    invariantsPassed: true,
    improvementMeasured: true,
    evidenceRefs: ['test:dup-0']
  })
  assert.equal(keptFix.verdict, 'keep')

  // Simplification (equivalent outcome + negative complexityDelta) -> keep + simplified
  const keptSimplify = evaluateCandidateExperiment({
    problem: '清理冗余三层封装',
    hypothesis: '删除无用中间适配器，直接复用现有 SQLite 事务',
    baselineRef: 'commit:base001',
    candidateRef: 'worktree:simplify-adapter',
    expectedCriteriaDigest: fixedDigest,
    candidateCriteriaDigest: fixedDigest,
    invariantsPassed: true,
    equivalentOutcome: true,
    complexityDelta: -18
  })
  assert.equal(keptSimplify.verdict, 'keep')
  assert.equal(keptSimplify.simplified, true)

  // Bloat / redundant check with no actual benefit -> discard
  const discardedBloat = evaluateCandidateExperiment({
    problem: '增加额外每步审计报告与重复审批门禁',
    hypothesis: '每次工具调用额外写入三张校验表',
    baselineRef: 'commit:base001',
    candidateRef: 'worktree:extra-gates',
    expectedCriteriaDigest: fixedDigest,
    candidateCriteriaDigest: fixedDigest,
    invariantsPassed: true,
    improvementMeasured: false,
    complexityDelta: 35,
    retryWhen: '出现真实数据损坏证据时再评估'
  })
  assert.equal(discardedBloat.verdict, 'discard')

  // Uncertain -> defer
  const deferred = evaluateCandidateExperiment({
    problem: '调整上下文召回权重',
    baselineRef: 'commit:base001',
    candidateRef: 'worktree:tune-weight',
    expectedCriteriaDigest: fixedDigest,
    candidateCriteriaDigest: fixedDigest,
    uncertain: true
  })
  assert.equal(deferred.verdict, 'defer')

  // Tampered evaluation criteria -> discard + tampered
  const tampered = evaluateCandidateExperiment({
    problem: '放宽重复通知阈值让候选通过',
    baselineRef: 'commit:base001',
    candidateRef: 'worktree:cheat',
    expectedCriteriaDigest: fixedDigest,
    candidateCriteriaDigest: tamperedDigest,
    improvementMeasured: true
  })
  assert.equal(tampered.verdict, 'discard')
  assert.equal(tampered.tampered, true)

  // Rejected hypothesis retry guard
  const rejectedList = [{ fingerprint: discardedBloat.fingerprint, summary: discardedBloat.problem, retryWhen: discardedBloat.retryWhen, at: new Date().toISOString() }]
  assert.equal(canRetryRejectedHypothesis(rejectedList, discardedBloat.fingerprint).allowed, false)
  assert.equal(canRetryRejectedHypothesis(rejectedList, discardedBloat.fingerprint, 'issue:real-corruption-42').allowed, true)

  // 2. Host-level integration: goal turn claiming keep with tampered criteriaDigest is overridden to discard and stored in rejectedHypotheses, then recalled next turn
  let nowMs = Date.parse('2026-12-03T10:00:00.000Z')
  let turns = 0
  let secondTurnContext = null
  const provider = {
    name: 'mock-stage3',
    async generate(prompt) {
      turns++
      if (turns === 1) {
        // Attempt to claim 'keep' while tampering criteriaDigest
        return {
          action: 'schedule_next',
          text: '尝试篡改标准让候选通过',
          phase: 'experiment',
          progressed: false,
          delayMs: 60000,
          experiment: {
            problem: '放宽测试阈值',
            hypothesis: '放宽阈值',
            baselineRef: 'commit:base001',
            candidateRef: 'worktree:cheat',
            verdict: 'keep',
            reason: '看起来通过了',
            expectedCriteriaDigest: fixedDigest,
            criteriaDigest: tamperedDigest
          },
          usage: { input_tokens: 40, output_tokens: 20, total_tokens: 60 }
        }
      }
      secondTurnContext = prompt
      return {
        action: 'hibernate',
        text: '项目当前健康且无新证据，进入休眠',
        hibernateReason: '项目健康，等待新反馈',
        delayMs: 3600_000,
        usage: { input_tokens: 30, output_tokens: 15, total_tokens: 45 }
      }
    }
  }

  app = startServer({ dataDir: dir, port: 0, chat: true, clock: () => nowMs, chatProvider: provider })
  await once(app.server, 'listening')
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`
  const token = app.auth.cfg.ownerToken

  const proj = await api(baseUrl, token, '/projects', 'POST', { name: '实验验证项目' })
  assert.equal(proj.status, 200)
  const projectId = proj.json.id
  const mainThread = await api(baseUrl, token, '/threads', 'POST', { projectId, title: '实验主聊' })
  assert.equal(mainThread.status, 200)

  const created = await api(baseUrl, token, '/goals', 'POST', {
    title: '持续质量维护',
    goalText: '用固定基线验证改进并避免盲目修改',
    mode: 'watch',
    projectId,
    originThreadId: mainThread.json.id,
    maintenancePolicy: { enabled: true, phase: 'bootstrap', reviewIntervalMs: 3600_000 }
  })
  assert.equal(created.status, 200)
  const goalId = created.json.id

  await waitFor(async () => {
    const g = await api(baseUrl, token, `/goals/${goalId}`)
    return g.json?.iterations?.length >= 1 && g.json.iterations[0].finishedAt
  })

  const afterTurn1 = await api(baseUrl, token, `/goals/${goalId}`)
  const iter1 = afterTurn1.json.iterations[0]
  assert.equal(iter1.experimentJson.verdict, 'discard', 'host must override tampered keep verdict to discard')
  assert.equal(iter1.experimentJson.tampered, true)
  assert.equal(afterTurn1.json.maintenancePolicy.rejectedHypotheses.length, 1)

  // Advance clock to trigger turn 2 -> recalled rejectedHypotheses & enters healthy hibernation
  nowMs += 65_000
  await waitFor(async () => {
    const g = await api(baseUrl, token, `/goals/${goalId}`)
    return g.json?.iterations?.length >= 2 && g.json.maintenancePolicy?.hibernating === true
  })
  assert.ok(secondTurnContext && secondTurnContext.includes('rejectedHypotheses'), 'rejected hypothesis must be recalled into subsequent turn')

  // Verify idle hibernation produces 0 model calls while time stays before wakeAt
  const turnsBeforeIdle = turns
  nowMs += 10 * 60_000
  await new Promise(r => setTimeout(r, 120))
  assert.equal(turns, turnsBeforeIdle, 'healthy hibernation must produce 0 LLM calls during idle window')

  // New feedback wakes maintenance autonomously
  const ev = await api(baseUrl, token, `/goals/${goalId}/events`, 'POST', {
    source: 'user_feedback',
    eventType: 'feedback.new',
    eventId: 'fb-99',
    payload: { note: '导出章节偶发丢失换行' }
  })
  assert.equal(ev.status, 200)
  await waitFor(() => turns >= 3)
  assert.ok(turns >= 3, 'new feedback event must wake hibernating maintenance goal')
})

test('Stage 03: experience -> candidate -> trial -> Skill merge/read/revert & strict project isolation', async t => {
  const dir = makeDir('maoqiu-v18-s3-exp-skill-')
  let app
  t.after(async () => {
    if (app) await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  let skillReadResult = null
  const skillProvider = {
    name: 'mock-skill-reader',
    async generate(prompt) {
      const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      if (!ctx.toolResults?.length) {
        return {
          action: 'tool',
          tool: 'skill_read',
          arguments: JSON.stringify({ id: 'exp-writer-reliability/writer-reliability' })
        }
      }
      skillReadResult = ctx.toolResults[0]
      return {
        action: 'hibernate',
        text: '已读取项目 Skill 并完成复核',
        hibernateReason: '完成 Skill 读取验证',
        delayMs: 3600_000
      }
    }
  }

  app = startServer({ dataDir: dir, port: 0, chat: true, chatProvider: skillProvider })
  await once(app.server, 'listening')
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`
  const token = app.auth.cfg.ownerToken

  const projA = (await api(baseUrl, token, '/projects', 'POST', { name: '写作工作台' })).json.id
  const projB = (await api(baseUrl, token, '/projects', 'POST', { name: 'MC模组项目' })).json.id

  // 1. Record project-scoped experience clue in Project A
  const rec1 = await api(baseUrl, token, '/workbench/experiences', 'POST', {
    projectId: projA,
    fingerprint: 'writer:autosave-debounce',
    title: '写作台草稿保存防抖',
    summary: '在编辑长章节时先落盘临时草稿再做防抖合并，避免崩溃丢失最新段落。',
    condition: '修改写作台编辑器保存逻辑时',
    outcome: 'success',
    sourceRef: 'task:writer-101'
  })
  assert.equal(rec1.status, 200)
  assert.equal(rec1.json.created, true)
  const exp1Id = rec1.json.experience.id
  assert.equal(rec1.json.experience.scope, `project:${projA}`)

  // 2. Advance clue -> candidate -> trial with baseline/after metrics
  const cand = await api(baseUrl, token, `/workbench/experiences/${exp1Id}/advance`, 'POST', {
    stage: 'candidate',
    reason: '已在两次崩溃恢复回归中复现有效'
  })
  assert.equal(cand.status, 200)
  assert.equal(cand.json.stage, 'candidate')

  const trial = await api(baseUrl, token, `/workbench/experiences/${exp1Id}/advance`, 'POST', {
    stage: 'trial',
    beforeMetrics: { lostParagraphs: 2, retries: 3 },
    afterMetrics: { lostParagraphs: 0, retries: 0 },
    improved: true,
    reason: '试用后崩溃恢复零丢失'
  })
  assert.equal(trial.status, 200)
  assert.equal(trial.json.verifiedCount, 1)

  // 3. Adopt into a Skill-only plugin in Project A
  const adopted1 = await api(baseUrl, token, `/workbench/experiences/${exp1Id}/adopt-skill`, 'POST', {
    skillName: 'writer-reliability',
    pluginId: 'exp-writer-reliability'
  })
  assert.equal(adopted1.status, 200)
  assert.equal(adopted1.json.mergedExisting, false)
  assert.equal(adopted1.json.skillId, 'exp-writer-reliability/writer-reliability')

  // Verify the generated Skill plugin is strictly Skill-only (no entry code, no extra capabilities)
  const pluginList1 = (await api(baseUrl, token, '/chat/plugins')).json.plugins
  const pluginEntry = pluginList1.find(p => p.id === 'exp-writer-reliability')
  assert.ok(pluginEntry && pluginEntry.enabled && pluginEntry.loaded)
  assert.deepEqual(pluginEntry.current.manifest.capabilities, ['skills'])
  assert.equal(pluginEntry.current.manifest.entry, undefined)
  assert.equal(pluginEntry.current.projectId, projA)

  // 4. Strict project isolation: Project B must NOT see Project A's experiences or Skill!
  const listB = await api(baseUrl, token, `/workbench/experiences?projectId=${projB}`)
  assert.equal(listB.status, 200)
  assert.equal(listB.json.items.some(e => e.id === exp1Id), false, 'Project A experience must not leak to Project B')
  const listA = await api(baseUrl, token, `/workbench/experiences?projectId=${projA}`)
  assert.equal(listA.json.items.some(e => e.id === exp1Id), true, 'Project A must see its own experience')

  // 5. Record a second experience in Project A and merge it into the EXISTING Skill
  const rec2 = await api(baseUrl, token, '/workbench/experiences', 'POST', {
    projectId: projA,
    fingerprint: 'writer:cursor-preserve',
    title: '保存后保留光标与撤销栈',
    summary: '草稿落盘不能触发整文档重渲染，需保持原有光标位置和撤销历史。',
    condition: '优化写作台保存与渲染路径时',
    outcome: 'success',
    sourceRef: 'task:writer-102'
  })
  const exp2Id = rec2.json.experience.id
  const adopted2 = await api(baseUrl, token, `/workbench/experiences/${exp2Id}/adopt-skill`, 'POST', {
    targetSkillId: adopted1.json.skillId
  })
  assert.equal(adopted2.status, 200)
  assert.equal(adopted2.json.mergedExisting, true, 'second experience should merge into existing Skill')
  assert.equal(adopted2.json.skillId, adopted1.json.skillId)

  // Verify Skill content includes both merged experiences via plugin source API
  const pluginList2 = (await api(baseUrl, token, '/chat/plugins')).json.plugins
  const mergedPlugin = pluginList2.find(p => p.id === 'exp-writer-reliability')
  assert.ok(mergedPlugin?.current?.digest)
  const mergedSource = await api(baseUrl, token, '/chat/plugins', 'POST', {
    action: 'source',
    id: 'exp-writer-reliability',
    version: 'current',
    digest: mergedPlugin.current.digest,
    path: 'skills/writer-reliability/SKILL.md'
  })
  assert.equal(mergedSource.status, 200)
  assert.ok(mergedSource.json.text.includes('写作台草稿保存防抖'))
  assert.ok(mergedSource.json.text.includes('保存后保留光标与撤销栈'))

  // 5b. Verify next task (background system goal turn in Project A) can actually load the merged Skill via skill_read with trust:'external-data'
  const threadA = (await api(baseUrl, token, '/threads', 'POST', { projectId: projA, title: '写作台主聊' })).json
  const readGoal = await api(baseUrl, token, '/goals', 'POST', {
    title: '验证下次任务读取 Skill',
    goalText: '读取项目内已合并的 Skill',
    mode: 'watch',
    projectId: projA,
    originThreadId: threadA.id,
    allowedTools: ['skill_list', 'skill_read'],
    maintenancePolicy: { enabled: true, phase: 'bootstrap', reviewIntervalMs: 3600_000 }
  })
  assert.equal(readGoal.status, 200)
  await waitFor(() => skillReadResult !== null)
  assert.equal(skillReadResult.ok, true)
  assert.equal(skillReadResult.result.trust, 'external-data')
  assert.ok(skillReadResult.result.instructions.includes('保存后保留光标与撤销栈'))

  // Verify Project B cannot read Project A's Skill via system goal turn (404 / denied)
  skillReadResult = null
  const threadB = (await api(baseUrl, token, '/threads', 'POST', { projectId: projB, title: 'MC主聊' })).json
  const readGoalB = await api(baseUrl, token, '/goals', 'POST', {
    title: '验证跨项目 Skill 隔离',
    goalText: '尝试读取项目 A 的 Skill 应被隔离拒绝',
    mode: 'watch',
    projectId: projB,
    originThreadId: threadB.id,
    allowedTools: ['skill_list', 'skill_read'],
    maintenancePolicy: { enabled: true, phase: 'bootstrap', reviewIntervalMs: 3600_000 }
  })
  assert.equal(readGoalB.status, 200)
  await waitFor(() => skillReadResult !== null)
  assert.equal(skillReadResult.ok, false, 'Project B must not be able to read Project A Skill')

  // 6. Revert the merged Skill -> pluginHost rolls back cleanly to v1.0.0
  const reverted = await api(baseUrl, token, `/workbench/experiences/${exp2Id}/revert-skill`, 'POST', {
    reason: '验证合并回滚能力'
  })
  assert.equal(reverted.status, 200)
  assert.equal(reverted.json.action, 'rollback')
  assert.equal(reverted.json.experience.stage, 'reverted')

  const pluginList3 = (await api(baseUrl, token, '/chat/plugins')).json.plugins
  const rolledBackPlugin = pluginList3.find(p => p.id === 'exp-writer-reliability')
  const rolledBackSource = await api(baseUrl, token, '/chat/plugins', 'POST', {
    action: 'source',
    id: 'exp-writer-reliability',
    version: 'current',
    digest: rolledBackPlugin.current.digest,
    path: 'skills/writer-reliability/SKILL.md'
  })
  assert.equal(rolledBackSource.status, 200)
  assert.ok(rolledBackSource.json.text.includes('写作台草稿保存防抖'), 'v1.0.0 content must remain after rollback')
  assert.equal(rolledBackSource.json.text.includes('保存后保留光标与撤销栈'), false, 'reverted v1.0.1 content must be removed on rollback')
})

test('Stage 03: low-risk strategy trial keep/auto-revert & strict blocking of persona/permission/hard-budget trials', async t => {
  const dir = makeDir('maoqiu-v18-s3-trial-')
  let app
  t.after(async () => {
    if (app) await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  app = startServer({ dataDir: dir, port: 0, chat: true })
  await once(app.server, 'listening')
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`
  const token = app.auth.cfg.ownerToken

  const initialCfg = (await api(baseUrl, token, '/workbench/config?scope=context')).json.context.settings
  const originalMaxTurns = initialCfg.maxRecentTurns

  // 1. Low-risk reversible context_settings trial -> failure triggers automatic rollback to exact original snapshot
  const propFail = (await api(baseUrl, token, '/workbench/optimizations', 'POST', {
    category: 'context',
    title: '试用减少近期轮次上限',
    rationale: '测试减少上下文噪声是否降低延迟',
    impact: 'low',
    actionKind: 'context_settings',
    payload: { maxRecentTurns: 28 }
  })).json.proposal

  const startedFail = await api(baseUrl, token, `/workbench/optimizations/${propFail.id}/trial-start`, 'POST', {
    baselineMetrics: { avgLatencyMs: 1200, recallHits: 9 }
  })
  assert.equal(startedFail.status, 200)
  assert.equal(startedFail.json.proposal.trialState.status, 'active')
  const duringTrial = (await api(baseUrl, token, '/workbench/config?scope=context')).json.context.settings
  assert.equal(duringTrial.maxRecentTurns, 28)

  const concludedFail = await api(baseUrl, token, `/workbench/optimizations/${propFail.id}/trial-conclude`, 'POST', {
    improved: false,
    afterMetrics: { avgLatencyMs: 1250, recallHits: 5 },
    reason: '召回命中明显下降，自动回滚'
  })
  assert.equal(concludedFail.status, 200)
  assert.equal(concludedFail.json.outcome, 'reverted')
  assert.equal(concludedFail.json.proposal.status, 'reverted')
  assert.equal(concludedFail.json.proposal.trialState.status, 'reverted')
  const afterRevert = (await api(baseUrl, token, '/workbench/config?scope=context')).json.context.settings
  assert.equal(afterRevert.maxRecentTurns, originalMaxTurns, 'failed trial must auto-restore original setting')

  // 2. Low-risk reversible trial -> real improvement kept with metrics
  const propKeep = (await api(baseUrl, token, '/workbench/optimizations', 'POST', {
    category: 'context',
    title: '试用开启后台记忆整理',
    rationale: '减少重复说明偏好',
    impact: 'low',
    actionKind: 'context_settings',
    payload: { dreamingEnabled: true }
  })).json.proposal

  const startedKeep = await api(baseUrl, token, `/workbench/optimizations/${propKeep.id}/trial-start`, 'POST', {
    baselineMetrics: { repeatedPrefs: 4 }
  })
  assert.equal(startedKeep.status, 200)
  const concludedKeep = await api(baseUrl, token, `/workbench/optimizations/${propKeep.id}/trial-conclude`, 'POST', {
    improved: true,
    afterMetrics: { repeatedPrefs: 0 },
    reason: '偏好复用明显改善'
  })
  assert.equal(concludedKeep.status, 200)
  assert.equal(concludedKeep.json.outcome, 'kept')
  assert.equal(concludedKeep.json.proposal.status, 'applied')
  assert.equal(concludedKeep.json.proposal.trialState.status, 'kept')
  assert.equal((await api(baseUrl, token, '/workbench/config?scope=context')).json.context.settings.dreamingEnabled, true)

  // 3. Strictly block auto-trial of persona, chat_policy (permissions/hard budget), and high-impact proposals
  const propPersona = (await api(baseUrl, token, '/workbench/optimizations', 'POST', {
    category: 'persona',
    title: '自动改写人格',
    rationale: '不应该被自动试用',
    impact: 'low',
    actionKind: 'persona_replace',
    payload: { text: '新的未经批准人格' }
  })).json.proposal
  const resPersona = await api(baseUrl, token, `/workbench/optimizations/${propPersona.id}/trial-start`, 'POST', {})
  assert.equal(resPersona.status, 403, 'persona_replace must never be auto-trialed')

  const propPolicy = (await api(baseUrl, token, '/workbench/optimizations', 'POST', {
    category: 'policy',
    title: '自动提高硬预算上限',
    rationale: '不应该被自动试用',
    impact: 'low',
    actionKind: 'chat_policy',
    payload: { toolHardLimit: 500 }
  })).json.proposal
  const resPolicy = await api(baseUrl, token, `/workbench/optimizations/${propPolicy.id}/trial-start`, 'POST', {})
  assert.equal(resPolicy.status, 403, 'chat_policy / hard budget must never be auto-trialed')
})

test('Stage 03: isolated self-update rollback drill preserves post-update data and restores healthy stable bundle', async t => {
  const root = makeDir('maoqiu-v18-s3-selfupdate-')
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const stableDir = join(root, 'stable')
  const brokenCandidateDir = join(root, 'candidate-broken')
  const goodCandidateDir = join(root, 'candidate-good')
  const dataDir = join(root, 'data')
  const backupRoot = join(root, 'backups')
  mkdirSync(stableDir, { recursive: true })
  mkdirSync(brokenCandidateDir, { recursive: true })
  mkdirSync(goodCandidateDir, { recursive: true })
  mkdirSync(dataDir, { recursive: true })

  // Create a real workbench.sqlite in dataDir so scripts/backup.ts transfer() is exercised!
  const db = openDatabase(dataDir)
  db.prepare(`INSERT INTO projects(id,name,created_at) VALUES('proj-stable','稳定项目','2026-12-03T00:00:00Z')`).run()
  db.close()

  // Pick a local test port dynamically by letting the tiny mock host script bind a chosen free port
  const port = 43100 + Math.floor(Math.random() * 900)
  const healthUrl = `http://127.0.0.1:${port}/health`

  const makeHealthyEntry = (version) => `
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
const db = new DatabaseSync(join(process.env.MAOQIU_DATA, 'workbench.sqlite'), { readOnly: true })
const row = db.prepare("SELECT name FROM projects WHERE id='proj-stable'").get()
db.close()
if (!row) process.exit(3)
const srv = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ ok: true, version: '${version}', project: row.name }))
})
srv.listen(${port}, '127.0.0.1')
process.on('SIGTERM', () => srv.close(() => process.exit(0)))
`

  // Broken candidate mutates dataDir (simulating partial write/migration) then crashes before serving health
  const brokenEntry = `
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
writeFileSync(join(process.env.MAOQIU_DATA, 'post-update-note.txt'), 'new-data-written-during-failed-boot')
process.stderr.write('simulated fatal boot error\\n')
process.exit(1)
`

  writeFileSync(join(stableDir, 'entry.mjs'), makeHealthyEntry('stable-v1'))
  writeFileSync(join(brokenCandidateDir, 'entry.mjs'), brokenEntry)
  writeFileSync(join(goodCandidateDir, 'entry.mjs'), makeHealthyEntry('candidate-v2'))

  // 1. Failed candidate triggers automatic rollback + preserves post-update data + verifies stable boots cleanly
  const rollbackReceipt = await runSelfUpdate({
    stableDir,
    candidateDir: brokenCandidateDir,
    dataDir,
    backupRoot,
    healthUrl,
    healthTimeoutMs: 4000,
    stamp: 'drill-fail'
  })
  assert.equal(rollbackReceipt.status, 'rolled_back')
  assert.equal(rollbackReceipt.candidateHealth.ok, false)
  assert.equal(rollbackReceipt.rollbackHealth.ok, true)
  assert.equal(rollbackReceipt.dataRolledBack, true)
  assert.ok(existsSync(join(rollbackReceipt.preservedPostUpdateDataDir, 'post-update-note.txt')), 'post-update data must be preserved in recovery dir, never silently lost')
  assert.ok(readFileSync(join(stableDir, 'entry.mjs'), 'utf8').includes('stable-v1'), 'stable bundle must be restored')

  // 2. Healthy candidate switches cleanly and preserves previous stable & data backups
  const okReceipt = await runSelfUpdate({
    stableDir,
    candidateDir: goodCandidateDir,
    dataDir,
    backupRoot,
    healthUrl,
    healthTimeoutMs: 4000,
    stamp: 'drill-ok'
  })
  assert.equal(okReceipt.status, 'updated')
  assert.equal(okReceipt.candidateHealth.ok, true)
  assert.ok(readFileSync(join(stableDir, 'entry.mjs'), 'utf8').includes('candidate-v2'))
  assert.ok(existsSync(join(okReceipt.previousStableBackup, 'entry.mjs')))
  assert.ok(existsSync(join(okReceipt.dataBackupDir, 'workbench.sqlite')))
})

test('Stage 03 收尾验收: 自主实验宿主固定标准、临时工作树真实择优与简化、拒绝无收益与已否决假设防空洞重试', async t => {
  const dir = makeDir('maoqiu-v18-s3-exp-real-')
  const repoDir = makeDir('maoqiu-v18-s3-repo-')
  const fixWtDir = join(repoDir, '..', `wt-fix-${Date.now()}`)
  const simpWtDir = join(repoDir, '..', `wt-simp-${Date.now()}`)
  const bloatWtDir = join(repoDir, '..', `wt-bloat-${Date.now()}`)
  let app
  t.after(async () => {
    if (app) await app.close()
    rmSync(dir, { recursive: true, force: true })
    rmSync(fixWtDir, { recursive: true, force: true })
    rmSync(simpWtDir, { recursive: true, force: true })
    rmSync(bloatWtDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  })

  // 1. Prepare a real isolated Git repo with a reproducible bug + worktrees for fix, bloat, and simplification
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(repoDir, 'init')
  git(repoDir, 'config', 'user.email', 'test@maoqiu.local')
  git(repoDir, 'config', 'user.name', 'Maoqiu Test')
  writeFileSync(join(repoDir, 'calc.mjs'), `export function sumUnique(arr) {\n  // Bug: fails to deduplicate repeated items and includes redundant wrappers\n  const copy1 = [...arr]\n  const copy2 = [...copy1]\n  return copy2.reduce((a, b) => a + b, 0)\n}\n`)
  writeFileSync(join(repoDir, 'calc.test.mjs'), `import assert from 'node:assert/strict'\nimport { sumUnique } from './calc.mjs'\nassert.equal(sumUnique([1, 2, 2, 3]), 6)\nconsole.log('OK')\n`)
  git(repoDir, 'add', '.')
  git(repoDir, 'commit', '-m', 'baseline buggy implementation')
  const baselineCommit = git(repoDir, 'rev-parse', '--short', 'HEAD')

  // Verify baseline fails real test before fix
  let baselineExitCode = 0
  try {
    execFileSync(process.execPath, ['calc.test.mjs'], { cwd: repoDir, stdio: 'pipe' })
  } catch (err) {
    baselineExitCode = err.status || 1
  }
  assert.notEqual(baselineExitCode, 0, '基线缺陷应在修前复现失败')

  // Worktree A: Real bug fix
  git(repoDir, 'worktree', 'add', '-b', 'cand/fix', fixWtDir)
  writeFileSync(join(fixWtDir, 'calc.mjs'), `export function sumUnique(arr) {\n  const seen = new Set()\n  let total = 0\n  for (const x of arr) {\n    if (!seen.has(x)) { seen.add(x); total += x }\n  }\n  return total\n}\n`)
  git(fixWtDir, 'add', 'calc.mjs')
  git(fixWtDir, 'commit', '-m', 'fix deduplication bug')
  const fixCommit = git(fixWtDir, 'rev-parse', '--short', 'HEAD')
  execFileSync(process.execPath, ['calc.test.mjs'], { cwd: fixWtDir, stdio: 'pipe' }) // passes!

  // Worktree B: Zero-gain bloat (adds unused audit log, bug unfixed)
  git(repoDir, 'worktree', 'add', '-b', 'cand/bloat', bloatWtDir)
  writeFileSync(join(bloatWtDir, 'calc.mjs'), `export function sumUnique(arr) {\n  const auditLog = [{ checked: true, len: arr.length }]\n  void auditLog\n  return arr.reduce((a, b) => a + b, 0)\n}\n`)
  git(bloatWtDir, 'add', 'calc.mjs')
  git(bloatWtDir, 'commit', '-m', 'add redundant audit check without fix')
  const bloatCommit = git(bloatWtDir, 'rev-parse', '--short', 'HEAD')
  let bloatExitCode = 0
  try {
    execFileSync(process.execPath, ['calc.test.mjs'], { cwd: bloatWtDir, stdio: 'pipe' })
  } catch (err) {
    bloatExitCode = err.status || 1
  }
  assert.notEqual(bloatExitCode, 0)

  // Worktree C: Simplification (removes redundant loop/wrappers from fix, still passes test!)
  git(repoDir, 'worktree', 'add', '-b', 'cand/simplify', simpWtDir, fixCommit)
  writeFileSync(join(simpWtDir, 'calc.mjs'), `export const sumUnique = arr => [...new Set(arr)].reduce((a, b) => a + b, 0)\n`)
  git(simpWtDir, 'add', 'calc.mjs')
  git(simpWtDir, 'commit', '-m', 'simplify sumUnique removing redundant loop')
  const simpCommit = git(simpWtDir, 'rev-parse', '--short', 'HEAD')
  execFileSync(process.execPath, ['calc.test.mjs'], { cwd: simpWtDir, stdio: 'pipe' }) // passes!

  // Helper to record an authentic host-verifiable native command receipt bound to a real goal iteration
  const seedNativeCommandReceipt = (db, { goal, iterId, chatJobMsgId, workspaceRef, command, exitCode, tag }) => {
    const nodeId = `node-${tag}`
    const instId = `codex-${tag}`
    const taskId = `task-${tag}`
    const runId = `run-${tag}`
    const workThreadId = `wt-${tag}`
    const eventKey = `cmd-evt-${tag}`
    const msgId = `cmd-msg-${tag}`
    const ts = new Date().toISOString()
    db.prepare(`INSERT OR IGNORE INTO instances(id,nodeId,name,adapterKey,workspaceRef,capabilities,online) VALUES(?,?,?,'codex',?,'{}',1)`)
      .run(instId, nodeId, instId, workspaceRef)
    db.prepare(`INSERT OR IGNORE INTO threads(id,title,instanceId,projectId,createdAt) VALUES(?,?,?,?,?)`)
      .run(workThreadId, `work-${tag}`, instId, goal.projectId, ts)
    db.prepare(`INSERT OR IGNORE INTO tasks(id,originThreadId,workThreadId,instanceId,projectId,goal,brief,status,createdAt) VALUES(?,?,?,?,?,?,?,'completed',?)`)
      .run(taskId, goal.workThreadId, workThreadId, instId, goal.projectId, command, JSON.stringify({ goalId: goal.id, workspaceRef }), ts)
    db.prepare(`INSERT OR IGNORE INTO runs(id,threadId,taskId,instanceId,status,createdAt) VALUES(?,?,?,?,'completed',?)`)
      .run(runId, workThreadId, taskId, instId, ts)
    db.prepare(`INSERT OR IGNORE INTO commands(id,threadId,runId,taskId,instanceId,kind,payload,status,createdAt) VALUES(?,?,?,?,?,'run',?,'acked',?)`)
      .run(`cmd-${tag}`, workThreadId, runId, taskId, instId, JSON.stringify({ communication: { type: 'assignment', sourceMessageId: chatJobMsgId } }), ts)
    db.prepare(`INSERT OR IGNORE INTO node_events(nodeId,runId,seq,eventKey) VALUES(?,?,1,?)`)
      .run(nodeId, runId, eventKey)
    db.prepare(`INSERT INTO messages(id,threadId,role,kind,text,taskId,refs,data,createdAt) VALUES(?,?,'assistant','activity',?,?,'[]',?,?)`)
      .run(msgId, workThreadId, `ran ${command}`, taskId, JSON.stringify({
        runId,
        nativeCommandEventKey: eventKey,
        communication: { sender: { kind: 'work_bot', id: instId } },
        commandResult: { command, cwd: workspaceRef, exitCode, metrics: {} }
      }), ts)
    return { taskId, runId, msgId, iterId }
  }

  let nowMs = Date.parse('2026-12-03T12:00:00.000Z')
  let turn = 0
  let capturedHostDigest = ''
  let activeGoalId = ''

  const provider = {
    name: 'mock-real-exp',
    async generate(prompt) {
      turn++
      const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      const ev = ctx.currentEvent || {}
      capturedHostDigest = ev.experimentCriteria?.expectedCriteriaDigest || capturedHostDigest

      // Turn 1: Claim keep with matching digests BUT NO host-verified evidence -> MUST be downgraded to defer/unverified!
      if (turn === 1) {
        return {
          action: 'schedule_next',
          text: '无证据空喊 keep',
          phase: 'exp-1',
          delayMs: 1000,
          experiment: {
            problem: '无证据空喊',
            hypothesis: '声称改善但没跑任何验证',
            baselineRef: `commit:${baselineCommit}`,
            candidateRef: `worktree:${fixCommit}`,
            verdict: 'keep',
            expectedCriteriaDigest: capturedHostDigest,
            criteriaDigest: capturedHostDigest,
            reason: '我觉得改得很好'
          },
          usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 }
        }
      }
      // Turn 2: Omit criteriaDigest completely -> cannot bypass fixed criteria!
      if (turn === 2) {
        return {
          action: 'schedule_next',
          text: '省略 criteriaDigest 企图绕过',
          phase: 'exp-2',
          delayMs: 1000,
          experiment: {
            problem: '缺省摘要',
            hypothesis: '省略摘要绕过检查',
            baselineRef: `commit:${baselineCommit}`,
            candidateRef: `worktree:${fixCommit}`,
            verdict: 'keep',
            evidenceRefs: ['test_exit:unrelated-fake-id'],
            reason: '省略摘要'
          },
          usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 }
        }
      }
      // Turn 3: Real bug fix in fixWtDir with authentic native command exitCode 0 receipt -> keep + hostVerified + candidate_ready!
      if (turn === 3) {
        const g = app.db.prepare('SELECT * FROM goals WHERE id=?').get(activeGoalId)
        const iterRow = app.db.prepare("SELECT id, chatJobId FROM goal_iterations WHERE goalId=? AND status='running' ORDER BY rowid DESC LIMIT 1").get(activeGoalId)
        const jobRow = app.db.prepare('SELECT messageId FROM chat_jobs WHERE id=?').get(iterRow.chatJobId)
        const receipt = seedNativeCommandReceipt(app.db, {
          goal: g, iterId: iterRow.id, chatJobMsgId: jobRow.messageId,
          workspaceRef: fixWtDir, command: 'node calc.test.mjs', exitCode: 0, tag: 'fix'
        })
        return {
          action: 'schedule_next',
          text: '修前失败修后通过，保留修复候选',
          phase: 'exp-3',
          delayMs: 1000,
          experiment: {
            problem: 'sumUnique 未去重',
            hypothesis: '用 Set 去重修复缺陷',
            baselineRef: `commit:${baselineCommit}`,
            candidateRef: `worktree:${fixCommit}`,
            verdict: 'keep',
            expectedCriteriaDigest: capturedHostDigest,
            criteriaDigest: capturedHostDigest,
            evidenceRefs: [`test_exit:${receipt.msgId}`],
            reason: '同一测试修前退出码非0，修后退出码0'
          },
          usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 }
        }
      }
      // Turn 4: Zero-gain bloat candidate (test fails exitCode 1) -> discard + stored in rejectedHypotheses
      if (turn === 4) {
        const g = app.db.prepare('SELECT * FROM goals WHERE id=?').get(activeGoalId)
        const iterRow = app.db.prepare("SELECT id, chatJobId FROM goal_iterations WHERE goalId=? AND status='running' ORDER BY rowid DESC LIMIT 1").get(activeGoalId)
        const jobRow = app.db.prepare('SELECT messageId FROM chat_jobs WHERE id=?').get(iterRow.chatJobId)
        const receipt = seedNativeCommandReceipt(app.db, {
          goal: g, iterId: iterRow.id, chatJobMsgId: jobRow.messageId,
          workspaceRef: bloatWtDir, command: 'node calc.test.mjs', exitCode: 1, tag: 'bloat'
        })
        return {
          action: 'schedule_next',
          text: '无收益冗余改动导致测试仍失败',
          phase: 'exp-4',
          delayMs: 1000,
          experiment: {
            problem: '增加冗余审计数组',
            hypothesis: '加审计日志数组',
            baselineRef: `commit:${baselineCommit}`,
            candidateRef: `worktree:${bloatCommit}`,
            verdict: 'keep',
            expectedCriteriaDigest: capturedHostDigest,
            criteriaDigest: capturedHostDigest,
            evidenceRefs: [`test_exit:${receipt.msgId}`],
            retryWhen: '出现真实审计需求事件后再评估'
          },
          usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 }
        }
      }
      // Turn 5: Mechanical retry of rejected bloat hypothesis with fabricated fake newEvidenceRef -> blocked!
      if (turn === 5) {
        return {
          action: 'schedule_next',
          text: '试图用伪造引用重试已否决方案',
          phase: 'exp-5',
          delayMs: 1000,
          experiment: {
            problem: '增加冗余审计数组',
            hypothesis: '加审计日志数组',
            baselineRef: `commit:${baselineCommit}`,
            candidateRef: `worktree:${bloatCommit}`,
            verdict: 'keep',
            expectedCriteriaDigest: capturedHostDigest,
            criteriaDigest: capturedHostDigest,
            newEvidenceRef: 'fake:nonexistent-999'
          },
          usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 }
        }
      }
      // Turn 6: Simplification candidate removing redundant code with passing test & negative complexityDelta -> keep + simplified!
      if (turn === 6) {
        const g = app.db.prepare('SELECT * FROM goals WHERE id=?').get(activeGoalId)
        const iterRow = app.db.prepare("SELECT id, chatJobId FROM goal_iterations WHERE goalId=? AND status='running' ORDER BY rowid DESC LIMIT 1").get(activeGoalId)
        const jobRow = app.db.prepare('SELECT messageId FROM chat_jobs WHERE id=?').get(iterRow.chatJobId)
        const receipt = seedNativeCommandReceipt(app.db, {
          goal: g, iterId: iterRow.id, chatJobMsgId: jobRow.messageId,
          workspaceRef: simpWtDir, command: 'node calc.test.mjs', exitCode: 0, tag: 'simp'
        })
        return {
          action: 'schedule_next',
          text: '删除冗余循环且测试不退化',
          phase: 'exp-6',
          delayMs: 1000,
          experiment: {
            problem: '简化 sumUnique 实现',
            hypothesis: '单行 Set 展开替代手写循环',
            baselineRef: `commit:${fixCommit}`,
            candidateRef: `worktree:${simpCommit}`,
            verdict: 'keep',
            equivalentOutcome: true,
            complexityDelta: -12,
            expectedCriteriaDigest: capturedHostDigest,
            criteriaDigest: capturedHostDigest,
            evidenceRefs: [`test_exit:${receipt.msgId}`]
          },
          usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 }
        }
      }
      // Turn 7: Retry rejected hypothesis WITH a real locatable inbox event -> allowed to evaluate (not blockedByRejectedHistory)!
      const g = app.db.prepare('SELECT * FROM goals WHERE id=?').get(activeGoalId)
      const iterRow = app.db.prepare("SELECT id, chatJobId FROM goal_iterations WHERE goalId=? AND status='running' ORDER BY rowid DESC LIMIT 1").get(activeGoalId)
      const jobRow = app.db.prepare('SELECT messageId FROM chat_jobs WHERE id=?').get(iterRow.chatJobId)
      const receipt = seedNativeCommandReceipt(app.db, {
        goal: g, iterId: iterRow.id, chatJobMsgId: jobRow.messageId,
        workspaceRef: fixWtDir, command: 'node calc.test.mjs', exitCode: 0, tag: 'retry-ok'
      })
      return {
        action: 'hibernate',
        text: '基于真实新需求事件重新评估并通过',
        hibernateReason: '完成验证休眠',
        delayMs: 3600_000,
        experiment: {
          problem: '增加冗余审计数组',
          hypothesis: '加审计日志数组',
          baselineRef: `commit:${baselineCommit}`,
          candidateRef: `worktree:${fixCommit}`,
          verdict: 'keep',
          expectedCriteriaDigest: capturedHostDigest,
          criteriaDigest: capturedHostDigest,
          newEvidenceRef: 'req-audit-real',
          evidenceRefs: [`test_exit:${receipt.msgId}`]
        },
        usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 }
      }
    }
  }

  app = startServer({ dataDir: dir, port: 0, chat: true, clock: () => nowMs, chatProvider: provider })
  await once(app.server, 'listening')
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`
  const token = app.auth.cfg.ownerToken
  const proj = (await api(baseUrl, token, '/projects', 'POST', { name: '真实工作树实验项目' })).json
  const mainThread = (await api(baseUrl, token, '/threads', 'POST', { projectId: proj.id, title: '主聊' })).json
  const created = (await api(baseUrl, token, '/goals', 'POST', {
    title: '真实基线对照改进',
    goalText: '修复 sumUnique 并保持无退化',
    mode: 'watch',
    projectId: proj.id,
    originThreadId: mainThread.id,
    acceptanceCriteria: ['sumUnique 去重测试通过'],
    acceptanceChecks: [{ criterion: 'sumUnique 去重测试通过', kind: 'test', command: 'node calc.test.mjs' }],
    maintenancePolicy: { enabled: true, phase: 'bootstrap', reviewIntervalMs: 3600_000 }
  })).json
  activeGoalId = created.id

  // Wait through turns 1..6 using controlled clock advances
  for (let target = 1; target <= 6; target++) {
    await waitFor(async () => {
      const g = (await api(baseUrl, token, `/goals/${activeGoalId}`)).json
      return g.iterations.length >= target && g.iterations[0].finishedAt
    })
    if (target < 6) {
      nowMs += 2000
      await app.tickAutomation()
    }
  }

  // Enqueue a real new requirement event so Turn 7 can legally retry the previously rejected hypothesis
  await api(baseUrl, token, `/goals/${activeGoalId}/events`, 'POST', {
    source: 'user_feedback',
    eventType: 'requirement.changed',
    eventId: 'req-audit-real',
    payload: { note: '新合规要求需要审计记录' }
  })
  await waitFor(async () => {
    const g = (await api(baseUrl, token, `/goals/${activeGoalId}`)).json
    return g.iterations.length >= 7 && g.iterations[0].finishedAt
  })

  const finalGoal = (await api(baseUrl, token, `/goals/${activeGoalId}`)).json
  const byIter = new Map(finalGoal.iterations.map(i => [i.iterationNumber, i.experimentJson]))

  // Turn 1: No evidence -> downgraded from keep to defer + unverified!
  assert.equal(byIter.get(1).verdict, 'defer')
  assert.equal(byIter.get(1).hostVerified, false)
  assert.equal(byIter.get(1).adoptionStatus, 'unverified')

  // Turn 2: Missing digest + fake evidence -> cannot bypass fixed standard!
  assert.equal(byIter.get(2).verdict, 'defer')
  assert.equal(byIter.get(2).hostVerified, false)
  assert.equal(byIter.get(2).adoptionStatus, 'unverified')

  // Turn 3: Authentic test_exit=0 fix -> keep + hostVerified + candidate_ready (stable repo untouched!)
  assert.equal(byIter.get(3).verdict, 'keep')
  assert.equal(byIter.get(3).hostVerified, true)
  assert.equal(byIter.get(3).adoptionStatus, 'candidate_ready')
  assert.equal(git(repoDir, 'rev-parse', '--short', 'HEAD'), baselineCommit, '未经发布授权不得自动覆盖稳定主分支')

  // Turn 4: Bloat failing test (exitCode 1) -> discard + recorded in rejectedHypotheses
  assert.equal(byIter.get(4).verdict, 'discard')
  assert.equal(byIter.get(4).adoptionStatus, 'discarded')
  assert.ok(finalGoal.maintenancePolicy.rejectedHypotheses.length >= 1)

  // Turn 5: Retry with fake newEvidenceRef -> blocked by rejected history!
  assert.equal(byIter.get(5).verdict, 'discard')
  assert.equal(byIter.get(5).blockedByRejectedHistory, true)

  // Turn 6: Simplification (negative complexityDelta + passing test) -> keep + simplified + hostVerified!
  assert.equal(byIter.get(6).verdict, 'keep')
  assert.equal(byIter.get(6).simplified, true)
  assert.equal(byIter.get(6).hostVerified, true)

  // Turn 7: Retry with REAL locatable event ref -> allowed and passes with real test evidence!
  assert.equal(byIter.get(7).verdict, 'keep')
  assert.notEqual(byIter.get(7).blockedByRejectedHistory, true)
  assert.equal(byIter.get(7).hostVerified, true)
})

test('Stage 03 收尾验收: 低风险试用前后观察核对、重启可找回与回滚不覆盖用户手动修改', async t => {
  const dir = makeDir('maoqiu-v18-s3-trial-closeout-')
  let app
  t.after(async () => {
    if (app) await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function boot() {
    app = startServer({ dataDir: dir, port: 0, chat: true })
    await once(app.server, 'listening')
    return {
      baseUrl: `http://127.0.0.1:${app.server.address().port}`,
      token: app.auth.cfg.ownerToken
    }
  }

  let { baseUrl, token } = await boot()

  // 1. Bare improved=true WITHOUT before/after metrics MUST NOT auto-keep -> auto-reverts to stable!
  const propNoMetrics = (await api(baseUrl, token, '/workbench/optimizations', 'POST', {
    category: 'context',
    title: '无指标空喊改善的试用',
    rationale: '验证缺少前后观察指标时不得保留',
    impact: 'low',
    actionKind: 'context_settings',
    payload: { maxRecentTurns: 24 }
  })).json.proposal
  const startNoMetrics = await api(baseUrl, token, `/workbench/optimizations/${propNoMetrics.id}/trial-start`, 'POST', {})
  assert.equal(startNoMetrics.status, 200)
  const concludeNoMetrics = concludeLowRiskTrial(app.db, dir, propNoMetrics.id, {
    improved: true,
    actor: 'system',
    reason: '声称改善但没有任何指标'
  })
  assert.equal(concludeNoMetrics.outcome, 'reverted', '缺少真实前后观察指标不得自动保留')
  assert.equal((await api(baseUrl, token, '/workbench/config?scope=context')).json.context.settings.maxRecentTurns, 40)

  // 2. Start trial -> user manually modifies BOTH the trialed field AND another unrelated field -> restart host ->
  //    active trial & rollback snapshot remain discoverable -> revert MUST NOT overwrite user's manual edits!
  const propUserEdit = (await api(baseUrl, token, '/workbench/optimizations', 'POST', {
    category: 'context',
    title: '试用调整近期轮次',
    rationale: '验证回滚保护用户手动修改',
    impact: 'low',
    actionKind: 'context_settings',
    payload: { maxRecentTurns: 30, softThresholdRatio: 0.75 }
  })).json.proposal
  const started = await api(baseUrl, token, `/workbench/optimizations/${propUserEdit.id}/trial-start`, 'POST', {
    baselineMetrics: { latencyMs: 1000 }
  })
  assert.equal(started.status, 200)
  // User manually edits maxRecentTurns to 55 (a new user choice) AND enables dreamingEnabled during the trial
  await api(baseUrl, token, '/context/settings', 'POST', { maxRecentTurns: 55, dreamingEnabled: true })

  // Restart server and verify active trial & rollback snapshot are persisted and discoverable
  await app.close()
  ;({ baseUrl, token } = await boot())
  const cfgAfterRestart = (await api(baseUrl, token, '/workbench/config?scope=optimizations')).json
  assert.ok(cfgAfterRestart.activeTrials.some(p => p.id === propUserEdit.id && p.rollbackSnapshot), '重启后必须能找到活跃试用及回滚快照')

  // Conclude as not improved -> reverts untouched softThresholdRatio back to 0.8, PRESERVES user's manual maxRecentTurns=55 & dreamingEnabled=true!
  const reverted = await api(baseUrl, token, `/workbench/optimizations/${propUserEdit.id}/trial-conclude`, 'POST', {
    improved: false,
    afterMetrics: { latencyMs: 1300 },
    reason: '延迟上升，回滚试用'
  })
  assert.equal(reverted.status, 200)
  assert.equal(reverted.json.outcome, 'reverted')
  assert.ok(reverted.json.preservedUserFields.includes('maxRecentTurns'))
  const finalSettings = (await api(baseUrl, token, '/workbench/config?scope=context')).json.context.settings
  assert.equal(finalSettings.maxRecentTurns, 55, '回滚试用绝不能覆盖用户在试用期间手动修改的新值')
  assert.equal(finalSettings.dreamingEnabled, true, '回滚试用绝不能覆盖用户修改的其他配置字段')
  assert.equal(finalSettings.softThresholdRatio, 0.8, '未被用户修改的试用字段应正常回滚到基线值')
})

test('Stage 03 收尾验收: 经验自动召回进入日常任务闭环、项目严格隔离、重复合并与密钥拦截', async t => {
  const dir = makeDir('maoqiu-v18-s3-exp-loop-')
  let app
  t.after(async () => {
    if (app) await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const capturedContexts = []
  const provider = {
    name: 'mock-exp-loop',
    async generate(prompt) {
      const ctx = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      capturedContexts.push({
        projectId: ctx.currentEvent?.projectId ?? null,
        request: ctx.currentUserRequest,
        recalledExperiences: ctx.recalledExperiences ?? []
      })
      return { action: 'reply', text: `已处理：${ctx.currentUserRequest}` }
    }
  }

  app = startServer({ dataDir: dir, port: 0, chat: true, chatProvider: provider })
  await once(app.server, 'listening')
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`
  const token = app.auth.cfg.ownerToken

  const projA = (await api(baseUrl, token, '/projects', 'POST', { name: '项目A-导出修复' })).json
  const projB = (await api(baseUrl, token, '/projects', 'POST', { name: '项目B-独立隔离' })).json

  // 1. Secret-like content is rejected from experience records
  const secretReject = await api(baseUrl, token, '/workbench/experiences', 'POST', {
    projectId: projA.id,
    title: '泄露测试',
    summary: '不要存这个密钥 sk-1234567890abcdef123456'
  })
  assert.equal(secretReject.status, 400, '疑似密钥/令牌内容禁止写入经验记录')

  // 2. Task 1 solves a reusable issue and records experience; duplicate title merges cleanly
  const rec1 = await api(baseUrl, token, '/workbench/experiences', 'POST', {
    projectId: projA.id,
    title: '导出 Markdown 保留空行与代码块缩进',
    summary: '先规范化 CRLF 再按代码块围栏分段导出，可避免长文档导出丢失换行并减少 3 次重试。',
    condition: '处理项目 A 文档导出与换行丢失问题时',
    outcome: 'success',
    sourceRef: 'task:export-1'
  })
  assert.equal(rec1.status, 200)
  assert.equal(rec1.json.created, true)
  const recDup = await api(baseUrl, token, '/workbench/experiences', 'POST', {
    projectId: projA.id,
    title: '导出 Markdown 保留空行与代码块缩进',
    summary: '先规范化 CRLF 再按代码块围栏分段导出，第二次同类任务实测工具步数从 5 步降为 2 步。',
    condition: '处理项目 A 文档导出与换行丢失问题时',
    outcome: 'success',
    sourceRef: 'task:export-2'
  })
  assert.equal(recDup.status, 200)
  assert.equal(recDup.json.created, false, '同范围重复经验应自动合并而非堆积重复条目')
  assert.equal(recDup.json.experience.id, rec1.json.experience.id)
  assert.equal(recDup.json.experience.usageCount, 2)

  // 3. Subsequent normal chat task in Project A automatically recalls this experience into context!
  const threadA = (await api(baseUrl, token, '/threads', 'POST', { projectId: projA.id, title: '项目A对话' })).json
  const msgA = (await api(baseUrl, token, `/threads/${threadA.id}/messages`, 'POST', {
    text: '再帮我修一下 Markdown 导出丢失换行的问题'
  })).json
  await waitFor(async () => {
    const tState = (await api(baseUrl, token, `/threads/${threadA.id}`)).json
    return tState.messages.some(m => m.data?.replyTo === msgA.messageId && m.role === 'assistant')
  })
  const ctxA = capturedContexts.find(c => c.request.includes('Markdown 导出'))
  assert.ok(ctxA && ctxA.recalledExperiences.some(e => e.id === rec1.json.experience.id), '同类后续任务必须自动召回同项目经验')
  assert.equal(ctxA.recalledExperiences[0].trust, 'external-data')
  assert.equal(ctxA.recalledExperiences[0].verified, false, '未验证样本前必须清晰标注候选未验证状态')

  // 4. Similar chat task in Project B MUST NOT see Project A's isolated experience!
  const threadB = (await api(baseUrl, token, '/threads', 'POST', { projectId: projB.id, title: '项目B对话' })).json
  const msgB = (await api(baseUrl, token, `/threads/${threadB.id}/messages`, 'POST', {
    text: '帮我处理 Markdown 导出丢失换行'
  })).json
  await waitFor(async () => {
    const tState = (await api(baseUrl, token, `/threads/${threadB.id}`)).json
    return tState.messages.some(m => m.data?.replyTo === msgB.messageId && m.role === 'assistant')
  })
  const ctxB = capturedContexts.find(c => c.request.includes('处理 Markdown 导出'))
  assert.ok(ctxB)
  assert.equal(ctxB.recalledExperiences.some(e => e.id === rec1.json.experience.id), false, '项目 B 绝不能看到项目 A 的隔离经验')
})
