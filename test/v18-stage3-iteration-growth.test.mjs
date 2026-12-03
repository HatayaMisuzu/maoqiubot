import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../server/index.ts'
import { openDatabase } from '../server/db/index.ts'
import {
  canRetryRejectedHypothesis,
  computeCriteriaDigest,
  evaluateCandidateExperiment
} from '../server/self-improve/experiments.ts'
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
