import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cpus, tmpdir, totalmem } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { canRefreshReadReceipt, emptyExecutionProgress, ensureExecutionProgress, evaluateLoopGuard, recordToolProgress } from '../server/chat/execution-guard.ts'
import { markVerifiedToolResult } from '../server/chat/progress-evidence.ts'

const digest = text => createHash('sha256').update(text).digest('hex')
const toolDecision = (tool, args) => ({ action: 'tool', tool, arguments: JSON.stringify(args) })
const testPython = process.env.MAOQIU_TEST_PYTHON ?? join(process.cwd(), 'build', 'v19-plugin-env', process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python')

test('N08: 宿主核验的扩展成果不依赖工具名；JSON自报、重复内容、时间戳与顺序变化不能伪造进展', () => {
  const progress = emptyExecutionProgress()
  assert.equal(recordToolProgress(progress, 'unknown__write', {}, { progress: true, id: crypto.randomUUID(), attachments: ['fake.docx'] }), false)
  const result = markVerifiedToolResult({ attachments: ['real-reference'] }, { kind: 'artifact', identity: 'artifact-1', digest: digest('actual bytes') })
  assert.equal(recordToolProgress(progress, 'unknown__write', {}, result), true)
  assert.equal(progress.effectiveProgressCount, 1)
  assert.equal(recordToolProgress(progress, 'unknown__write', {}, JSON.parse(JSON.stringify(result))), false)
  assert.equal(recordToolProgress(progress, 'unknown__write', {}, result), false)
  const renamed = markVerifiedToolResult({ attachments: ['new-random-reference'] }, { kind: 'artifact', identity: crypto.randomUUID(), digest: digest('actual bytes') })
  assert.equal(recordToolProgress(progress, 'unknown__write', {}, renamed), false, '相同内容不能通过新文件名或ID重置进展')
  const changed = markVerifiedToolResult({}, { kind: 'artifact', identity: 'artifact-1', digest: digest('revised bytes') })
  assert.equal(recordToolProgress(progress, 'unknown__write', {}, changed), true)

  const read = { readOnly: true }
  const first = { data: { id: 'receipt-a', updatedAt: '2026-12-04', records: [{ body: 'first actual record' }, { body: 'second actual record' }] } }
  assert.equal(recordToolProgress(progress, 'unknown__read', {}, first, read), true)
  assert.equal(progress.intermediateProgressCount, 1)
  assert.equal(recordToolProgress(progress, 'unknown__read', { query: 'different but meaningless args' },
    { data: { ...first.data, id: 'receipt-b', updatedAt: '2026-12-05', records: [...first.data.records].reverse() } }, read), false)
  assert.equal(recordToolProgress(progress, 'unknown__read', {}, { data: { progress: true, id: crypto.randomUUID(), timestamp: Date.now() } }, read), false)
  assert.equal(recordToolProgress(progress, 'unknown__query', {}, { data: { rows: [[42]], columns: ['total'], reproducibility: { sql: 'SELECT 40 + 2' } } }, read), true)
  assert.equal(recordToolProgress(progress, 'unknown__query', {}, { data: { rows: [[42]], columns: ['total'], reproducibility: { sql: 'SELECT 42' } } }, read), false)
  assert.equal(recordToolProgress(progress, 'web__read', {}, { references: [{ url: 'https://example.org/source', retrievedAt: '2026-12-04' }], content: 'original source contents' }), true)
  assert.equal(recordToolProgress(progress, 'web__read', {}, { references: [{ url: 'https://example.org/source', retrievedAt: '2026-12-05' }], content: 'original source contents' }), false)
  assert.equal(recordToolProgress(progress, 'web__read', {}, { references: [{ url: 'https://example.org/source', retrievedAt: '2026-12-05' }], content: 'actually revised source contents' }), true)
  const restored = ensureExecutionProgress(JSON.parse(JSON.stringify(progress)))
  assert.equal(restored.intermediateProgressCount, 2)
  assert.equal(recordToolProgress(restored, 'unknown__write', {}, changed), false, 'persisted fingerprints survive a restart')
})

test('N08: 核验产物按工具、类型及内容逐项去重，重组和伴随新状态不能重复计产物成果', () => {
  const progress = emptyExecutionProgress()
  const artifact = (identity, content) => ({ kind: 'artifact', identity, digest: digest(content) })
  const state = (identity, content) => ({ kind: 'state', identity, digest: digest(content) })
  const call = (evidence, tool = 'unknown__export') => recordToolProgress(progress, tool, {}, markVerifiedToolResult({}, evidence))
  assert.equal(call(artifact('file-a', 'content-a')), true)
  assert.equal(call(artifact('file-b', 'content-b')), true)
  assert.equal(call([artifact('renamed-b', 'content-b'), artifact('renamed-a', 'content-a')]), false)
  assert.equal(progress.artifactProgressCount, 2)
  assert.equal(call([artifact('another-a', 'content-a'), state('actual-state-a', 'checked state')]), true)
  assert.equal(progress.artifactProgressCount, 2, '新状态不能让旧产物再次计为替代交付')
  assert.equal(call(state('actual-state-a', 'checked state')), false)
  assert.equal(call(state('actual-state-b', 'checked state')), true, '合法状态证据保留来源身份')
  assert.equal(call(artifact('different-tool-file-a', 'content-a'), 'other__export'), true, '工具范围属于去重键')
  const restored = ensureExecutionProgress(JSON.parse(JSON.stringify(progress)))
  assert.equal(recordToolProgress(restored, 'unknown__export', {}, markVerifiedToolResult({}, artifact('after-restart-a', 'content-a'))), false)
})

test('N10/N13: 实际Goal和连续Automation由内部小毛球调用Python文件后端、入库回读，停止后释放且不复活',
{ skip: !existsSync(testPython) ? '设置MAOQIU_TEST_PYTHON并安装Data Lab依赖后复测后台Python路径' : false }, async t => {
  const { startServer } = await import('../server/index.ts')
  const { defaultSubbotPermissions } = await import('../server/subbots/index.ts')
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-plugin-background-'))
  const dataDir = join(root, 'data')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'samples.csv'), 'value\n' + Array.from({ length: 16 }, (_, i) => i + 1).join('\n') + '\n')
  let now = Date.now()
  let collectionId
  let priorGoalRecordId
  const calls = new Map()
  const receipts = []
  const tool = 'data_lab__query_files'
  const exporter = 'data_lab__export_analysis'
  const provider = {
    name: 'deterministic background decisions / real Python backend',
    async generate(prompt, _attachments, wire) {
      const input = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      const event = input.currentEvent
      assert.ok(['goal_turn', 'automation_turn'].includes(event.kind))
      calls.set(event.id, (calls.get(event.id) ?? 0) + 1)
      const results = input.toolResults ?? []
      if (String(event.title ?? '').startsWith('撤权目标不能假完成')) {
        if (!results.length) return toolDecision(tool, { readRoot: 0, datasets: [{ name: 'samples', path: 'samples.csv' }], sql: 'SELECT sum(value) AS total_amount FROM samples' })
        assert.equal(results[0].ok, false)
        return { action: event.title.endsWith('普通回复') ? 'reply' : 'propose_complete', text: '模型企图用旧记录掩盖撤权失败'.repeat(30), evidence: [{ evidenceKind: 'home_record', refId: priorGoalRecordId }] }
      }
      const dependencyCase = String(event.title ?? event.scheduleName ?? '')
      if (dependencyCase.startsWith('缺依赖')) {
        const failed = results.find(item => item.tool === tool)
        if (!failed) {
          if (!results.some(item => item.tool === 'tool_schema_read')) return toolDecision('tool_schema_read', { name: tool })
          return toolDecision(tool, { readRoot: 0, datasets: [{ name: 'samples', path: 'samples.csv' }], sql: 'SELECT sum(value) AS total_amount FROM samples' })
        }
        assert.equal(failed.ok, false)
        assert.equal(failed.category, 'unavailable_or_unconfigured', JSON.stringify(failed))
        assert.match(failed.error, /DEPENDENCY_MISSING/)
        if (dependencyCase.includes('有替代交付')) {
          const target = event.kind === 'goal_turn' ? 'home_record_save' : 'home_collection_entries'
          const saved = results.find(item => item.tool === target)
          if (!saved) return toolDecision(target, event.kind === 'goal_turn'
            ? { type: 'note', body: 'Python缺失，已保存本轮实际可核对的CSV文件说明作为授权替代交付' }
            : { action: 'upsert', id: collectionId, sourceKey: `https://fixture.invalid/fallback/${event.occurrenceId}`,
              values: { title: `Python缺失，已保存明确替代说明；运行=${event.occurrenceId}` } })
          assert.equal(saved.ok, true)
          return { action: event.kind === 'goal_turn' ? 'propose_complete' : 'reply', text: '缺少Python，已交付授权的替代说明并保留原始阻塞',
            evidence: [{ evidenceKind: 'home_record', refId: saved.result.id }] }
        }
        return { action: 'reply', text: '模型普通回复不能把缺依赖结算为成功' }
      }
      const query = results.find(item => item.tool === tool)
      if (!query) {
        if (!results.some(item => item.tool === 'tool_schema_read')) return toolDecision('tool_schema_read', { name: tool })
        assert.ok(wire.tools.some(item => item.name === tool), '后台实际请求包含授权的新增后端Schema')
        return toolDecision(tool, { readRoot: 0, datasets: [{ name: 'samples', path: 'samples.csv' }], sql: 'SELECT sum(value) AS total_amount FROM samples' })
      }
      assert.equal(query.ok, true, JSON.stringify(query))
      assert.equal(query.result.data.rows[0][0], 136)
      if (event.kind === 'goal_turn') {
        const saved = results.find(item => item.tool === 'home_record_save')
        if (!saved) return toolDecision('home_record_save', { type: 'note', body: '后台Goal真实Python查询合计=136' })
        assert.equal(saved.ok, true, JSON.stringify(saved))
        receipts.push({ kind: 'goal', id: saved.result.id, eventId: event.id })
        priorGoalRecordId = saved.result.id
        return { action: 'propose_complete', text: '后台数据已真实查询并入库', evidence: [{ evidenceKind: 'home_record', refId: saved.result.id }] }
      }
      const output = results.find(item => item.tool === exporter)
      if (!output) {
        if (!results.some(item => item.tool === 'tool_schema_read' && item.result?.name === exporter) && !wire.tools.some(item => item.name === exporter))
          return toolDecision('tool_schema_read', { name: exporter })
        return toolDecision(exporter, { readRoot: 0, datasets: [{ name: 'samples', path: 'samples.csv' }],
          sql: 'SELECT sum(value) AS total_amount FROM samples', writeRoot: 0, output: `summary-${event.occurrenceId}.json` })
      }
      assert.equal(output.ok, true, JSON.stringify(output))
      assert.ok(existsSync(join(workspace, `summary-${event.occurrenceId}.json`)))
      const saved = results.find(item => item.tool === 'home_collection_entries')
      if (!saved) return toolDecision('home_collection_entries', { action: 'upsert', id: collectionId,
        sourceKey: `https://fixture.invalid/data/${event.occurrenceId}`, values: { title: `实际Python文件汇总=136；运行=${event.occurrenceId}` } })
      assert.equal(saved.ok, true, JSON.stringify(saved))
      receipts.push({ kind: 'automation', id: saved.result.id, eventId: event.id, occurrenceId: event.occurrenceId })
      return { action: 'reply', text: '后台Python汇总=136，已入库并核对回执' }
    }
  }
  const app = startServer({ port: 0, dataDir, chatProvider: provider, clock: () => now })
  let timer
  t.after(async () => { clearInterval(timer); await app.close(); rmSync(root, { recursive: true, force: true }) })
  await once(app.server, 'listening')
  const api = async (path, body) => {
    const res = await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${app.auth.cfg.ownerToken}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const result = await res.json()
    assert.equal(res.status, 200, `${path}: ${JSON.stringify(result)}`)
    return result
  }
  const until = async (read, label) => {
    for (let i = 0; i < 1600; i++) { const value = await read(); if (value) return value; await delay(25) }
    assert.fail(`后台未产生${label}：${JSON.stringify(app.db.prepare('SELECT status,payload FROM chat_jobs').all())}`)
  }
  const staged = await api('/chat/plugins', { action: 'stage', path: fileURLToPath(new URL('../plugins/packs/batch1/data-lab', import.meta.url)) })
  await api('/chat/plugins', { action: 'activate', id: 'data-lab', digest: staged.digest, trustCode: true })
  await api('/chat/plugins', { action: 'configure', id: 'data-lab', config: { pythonExecutable: testPython } })
  await api('/chat/policy', { readRoots: [workspace], writeRoots: [workspace] })
  const project = await api('/projects', { name: '真实后台文件汇总' })
  const thread = await api('/threads', { projectId: project.id, title: '后台数据维护' })
  const space = await api(`/spaces/${project.spaceId}`)
  collectionId = space.structure.collections[0].id
  await api('/chat/plugins', { action: 'grant_background', id: 'data-lab', digest: staged.digest,
    projectId: project.id, tools: [tool, exporter], allowExternalCode: true, principalKind: 'any' })
  const permissions = defaultSubbotPermissions()
  const bot = await api('/subbots', { displayName: '后台文件分析员', rolePrompt: '读取实际数据并持久化结果', projectIds: [project.id],
    permissions: { ...permissions, allowedPlugins: ['data-lab'], readRoots: [workspace], writeRoots: [workspace], allowedTools: [...permissions.allowedTools, tool] } })
  const children = () => process._getActiveHandles().filter(handle => handle.constructor?.name === 'ChildProcess' && handle.exitCode === null && handle.signalCode === null).length
  const samples = []
  const sample = () => {
    const usage = process.resourceUsage()
    const value = { elapsedMs: Math.round(performance.now() - started), rssBytes: process.memoryUsage().rss,
      hostUserCpuMicros: usage.userCPUTime, hostSystemCpuMicros: usage.systemCPUTime, activeChildren: children(),
      queue: app.db.prepare("SELECT status,count(*) AS count FROM chat_jobs GROUP BY status").all(),
      dbBytes: statSync(join(dataDir, 'workbench.sqlite')).size,
      dbWalBytes: existsSync(join(dataDir, 'workbench.sqlite-wal')) ? statSync(join(dataDir, 'workbench.sqlite-wal')).size : 0,
      logBytes: existsSync(join(dataDir, 'diagnostics', 'runtime.log')) ? statSync(join(dataDir, 'diagnostics', 'runtime.log')).size : 0 }
    samples.push(value)
    return value
  }
  const started = performance.now()
  const before = sample()
  timer = setInterval(sample, 50)
  const goal = await api('/goals', { title: '后台Python验收', goalText: '用真实Python文件后端求和并写入记录',
    originThreadId: thread.id, executorBotId: bot.id, startImmediately: false, allowedTools: [tool, 'home_record_save'] })
  await api(`/goals/${goal.id}/resume`, {})
  await app.tickAutomation()
  await until(async () => (await api(`/goals/${goal.id}`)).status === 'completed', 'Goal验收')
  const goalReceipt = receipts.find(item => item.kind === 'goal')
  assert.ok(goalReceipt)
  const record = app.db.prepare('SELECT snapshot FROM record_revisions WHERE record_id=? ORDER BY rev DESC LIMIT 1').get(goalReceipt.id)
  assert.match(JSON.parse(record.snapshot).body, /合计=136/)
  const schedule = await api('/automations/schedules', { name: '后台Python持续维护', originThreadId: thread.id, executorBotId: bot.id,
    actionKind: 'agent_turn', instruction: '从已授权CSV求和并写入授权集合', triggerKind: 'interval', triggerConfig: { intervalMs: 60000 },
    allowedTools: [tool, exporter, 'home_collection_entries'], spaceDelivery: { collectionId, allowedFields: ['title'], requireDeliveryCheck: false } })
  for (let round = 0; round < 3; round++) {
    const run = await api(`/automations/schedules/${schedule.id}/run`, {})
    await until(() => app.db.prepare("SELECT 1 FROM automation_occurrences WHERE id=? AND status='completed'").get(run.occurrenceId), 'Automation真实回执')
    const receipt = receipts.find(item => item.occurrenceId === run.occurrenceId)
    assert.ok(receipt)
    const entries = (await api(`/collections/${collectionId}/entries`)).items
    assert.ok(entries.some(item => item.id === receipt.id && item.values.title.includes('实际Python文件汇总=136')))
    now += 1000
  }
  const stopped = await api('/work/stop', { projectId: project.id, scheduleId: schedule.id })
  assert.equal(stopped.verifiedClear, true)
  const count = app.db.prepare('SELECT count(*) AS n FROM automation_occurrences WHERE scheduleId=?').get(schedule.id).n
  now += 120000
  await app.tickAutomation()
  await delay(100)
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM automation_occurrences WHERE scheduleId=?').get(schedule.id).n, count)
  await api('/chat/plugins', { action: 'revoke_background', id: 'data-lab' })
  for (const suffix of ['完成提议', '普通回复']) {
    const deniedGoal = await api('/goals', { title: `撤权目标不能假完成${suffix}`, goalText: '执行已经撤权的文件查询并企图复用旧证据',
      originThreadId: thread.id, executorBotId: bot.id, startImmediately: false, allowedTools: [tool, 'home_record_save'] })
    await api(`/goals/${deniedGoal.id}/resume`, {})
    await app.tickAutomation()
    await until(async () => ['blocked', 'completed'].includes((await api(`/goals/${deniedGoal.id}`)).status), '撤权目标结算')
    const denied = await api(`/goals/${deniedGoal.id}`)
    assert.equal(denied.status, 'blocked', '旧成果和普通回复不能洗白本轮撤权失败')
    assert.match(denied.pauseReason, /仍有未解决的能力阻塞/)
    assert.match(denied.pauseReason, /data_lab__query_files/)
    const denial = app.db.prepare("SELECT data FROM messages WHERE json_extract(data,'$.goalId')=? AND role='assistant' ORDER BY rowid DESC LIMIT 1").get(deniedGoal.id)
    assert.ok(JSON.parse(denial.data).blockedDependencies.some(item => item.tool === tool && item.category === 'permission_denied'))
  }
  await api('/chat/plugins', { action: 'configure', id: 'data-lab', config: { pythonExecutable: join(root, 'missing-python.exe') } })
  await api('/chat/plugins', { action: 'grant_background', id: 'data-lab', digest: staged.digest,
    projectId: project.id, tools: [tool], allowExternalCode: true, principalKind: 'any' })
  for (const alternative of [false, true]) {
    const name = alternative ? '缺依赖有替代交付' : '缺依赖普通回复'
    const fallbackSchedule = await api('/automations/schedules', { name, originThreadId: thread.id, executorBotId: bot.id,
      actionKind: 'agent_turn', instruction: alternative ? 'Python不可用时保存授权的替代说明并核验' : '实际调用Python，缺依赖时不能假完成',
      triggerKind: 'interval', triggerConfig: { intervalMs: 600000 }, allowedTools: [tool, 'home_collection_entries'],
      spaceDelivery: { collectionId, allowedFields: ['title'], requireDeliveryCheck: alternative } })
    const run = await api(`/automations/schedules/${fallbackSchedule.id}/run`, {})
    const occurrence = await until(() => app.db.prepare("SELECT * FROM automation_occurrences WHERE id=? AND status NOT IN ('queued','running')").get(run.occurrenceId), '缺依赖Automation结算')
    assert.equal(occurrence.status, alternative ? 'completed' : 'failed', JSON.stringify(occurrence))
    assert.match(occurrence.resultSummary ?? '', /未解决的能力阻塞/, JSON.stringify(occurrence))
    if (!alternative) assert.match(occurrence.error, /DEPENDENCY_MISSING/)
    const automationReply = app.db.prepare("SELECT data FROM messages WHERE json_extract(data,'$.occurrenceId')=? AND role='assistant' ORDER BY rowid DESC LIMIT 1").get(run.occurrenceId)
    const automationData = JSON.parse(automationReply.data)
    assert.ok(automationData.blockedDependencies.some(item => item.category === 'unavailable_or_unconfigured'))
    if (alternative) {
      assert.equal(automationData.verifiedAlternative, true)
      assert.equal(automationData.partial, true)
      assert.equal(JSON.parse(occurrence.deliveryJson).verifiedByHost, true)
    }
    const fallbackGoal = await api('/goals', { title: name, goalText: alternative ? 'Python缺失时允许真实保存替代说明并验收' : 'Python缺失时明确阻塞',
      originThreadId: thread.id, executorBotId: bot.id, startImmediately: false, allowedTools: [tool, 'home_record_save'] })
    await api(`/goals/${fallbackGoal.id}/resume`, {})
    await app.tickAutomation()
    const settledGoal = await until(async () => {
      const value = await api(`/goals/${fallbackGoal.id}`)
      return ['blocked', 'completed'].includes(value.status) ? value : null
    }, '缺依赖Goal结算')
    assert.equal(settledGoal.status, alternative ? 'completed' : 'blocked', JSON.stringify(settledGoal))
    if (!alternative) assert.match(settledGoal.pauseReason, /DEPENDENCY_MISSING/)
    await api('/work/stop', { projectId: project.id, scheduleId: fallbackSchedule.id })
  }
  await until(() => children() === before.activeChildren, '子进程退出')
  const after = sample()
  clearInterval(timer)
  assert.equal(receipts.filter(item => item.kind === 'automation').length, 3)
  assert.ok(samples.some(item => item.activeChildren > before.activeChildren), '采样必须覆盖真实Python进程在途阶段')
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM chat_jobs WHERE status IN ('queued','running','awaiting_approval')").get().n, 0)
  const report = { measuredAt: new Date().toISOString(), platform: process.platform, arch: process.arch, node: process.version,
    cpu: cpus()[0]?.model, logicalCpus: cpus().length, systemMemoryBytes: totalmem(),
    scope: '宿主Node CPU/RSS；Python子进程只采集在途数量，非整棵进程树CPU/RSS；确定性模型决策，真实Worker/插件/Python/SQLite',
    modelCalls: [...calls.values()].reduce((a, b) => a + b, 0), completedGoalRuns: 2, blockedRevokedGoalRuns: 2, blockedMissingDependencyGoalRuns: 1,
    completedAutomationRuns: 4, failedMissingDependencyAutomationRuns: 1,
    verifiedReceipts: receipts.length, before, after, peakRssBytes: Math.max(...samples.map(item => item.rssBytes)),
    peakActiveChildren: Math.max(...samples.map(item => item.activeChildren)), samples: samples.length, verifiedClear: stopped.verifiedClear,
    noRevivalAfterStop: true, outstandingJobs: 0, hostCpuDeltaMicros: after.hostUserCpuMicros + after.hostSystemCpuMicros - before.hostUserCpuMicros - before.hostSystemCpuMicros }
  const output = join(process.cwd(), 'build', 'v19-plugin-worker-stress.json')
  mkdirSync(join(process.cwd(), 'build'), { recursive: true })
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n')
})

test('N09: 12步尚无成果先给结构化替代策略；无意义循环仍停止，空回执和相同错误保持尽早阻断', () => {
  const progress = emptyExecutionProgress()
  for (let step = 0; step < 12; step++) recordToolProgress(progress, 'unknown__read', { step }, { progress: true, id: crypto.randomUUID() }, { readOnly: true })
  const warning = evaluateLoopGuard(progress)
  assert.equal(warning.stop, false)
  assert.ok(warning.guidance.strategies.length >= 3)
  for (let step = 0; step < 12; step++) recordToolProgress(progress, 'unknown__read', { step }, { progress: true, id: crypto.randomUUID() }, { readOnly: true })
  assert.equal(evaluateLoopGuard(progress).stop, true)
  assert.equal(evaluateLoopGuard({ ...emptyExecutionProgress(), consecutiveSameError: 3 }).stop, true)
  assert.equal(evaluateLoopGuard({ ...emptyExecutionProgress(), consecutiveEmptyOrReplay: 5 }).stop, true)
})

test('N09: 安全读取随宿主状态或时间变化可刷新，写入、拒绝和失败回执不能借刷新重放', () => {
  const receipt = { ok: true, stateRevision: 'revision-a', executedAt: 1000 }
  const options = { retrySafe: true, stateRevision: 'revision-a', now: 2000 }
  assert.equal(canRefreshReadReceipt(receipt, options), false)
  assert.equal(canRefreshReadReceipt(receipt, { ...options, now: 6000 }), true)
  assert.equal(canRefreshReadReceipt(receipt, { ...options, stateRevision: 'revision-b' }), true)
  assert.equal(canRefreshReadReceipt(receipt, { ...options, now: 10000, retrySafe: false }), false)
  assert.equal(canRefreshReadReceipt({ ...receipt, rejectedByUser: true }, { ...options, now: 10000 }), false)
  assert.equal(canRefreshReadReceipt({ ...receipt, ok: false }, { ...options, now: 10000 }), false)
})

test('N09/N10: 真实Goal与Automation连续五次空回执提前停止，保留后台空转保护', async t => {
  const { startServer } = await import('../server/index.ts')
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-background-empty-'))
  const calls = { goal_turn: 0, automation_turn: 0 }
  const app = startServer({ port: 0, dataDir: root, chatProvider: {
    name: 'deterministic empty-result decisions / real background workers',
    async generate(prompt) {
      const input = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      assert.ok(input.currentEvent?.kind in calls)
      calls[input.currentEvent.kind]++
      return toolDecision('deliverable_list', { compact: true })
    }
  } })
  t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true }) })
  await once(app.server, 'listening')
  const api = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${app.auth.cfg.ownerToken}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const value = await response.json()
    assert.equal(response.status, 200, `${path}: ${JSON.stringify(value)}`)
    return value
  }
  const until = async read => {
    for (let attempt = 0; attempt < 800; attempt++) {
      const value = await read()
      if (value) return value
      await delay(25)
    }
    assert.fail('后台未能在有界空回执之后退出')
  }
  const project = await api('/projects', { name: '空回执隔离验收' })
  const thread = await api('/threads', { projectId: project.id, title: '后台空转保护' })
  const goal = await api('/goals', { title: '空列表目标', goalText: '读取空交付列表以核验空转保护',
    originThreadId: thread.id, executorBotId: 'main', startImmediately: false, allowedTools: ['deliverable_list'] })
  await api(`/goals/${goal.id}/resume`, {})
  await app.tickAutomation()
  const stoppedGoal = await until(async () => {
    const value = await api(`/goals/${goal.id}`)
    return value.status === 'blocked' ? value : null
  })
  assert.match(stoppedGoal.pauseReason, /连续 5 步仅返回空结果/)
  assert.equal(calls.goal_turn, 5)
  const schedule = await api('/automations/schedules', { name: '空列表计划', originThreadId: thread.id,
    actionKind: 'agent_turn', instruction: '读取空交付列表以核验空转保护', triggerKind: 'interval',
    triggerConfig: { intervalMs: 600000 }, allowedTools: ['deliverable_list'] })
  const run = await api(`/automations/schedules/${schedule.id}/run`, {})
  const occurrence = await until(() => app.db.prepare("SELECT * FROM automation_occurrences WHERE id=? AND status NOT IN ('queued','running')").get(run.occurrenceId))
  assert.equal(occurrence.status, 'failed')
  assert.match(occurrence.error, /连续 5 步仅返回空结果/)
  assert.equal(calls.automation_turn, 5)
  assert.equal((await api('/work/stop', { projectId: project.id })).verifiedClear, true)
})

for (const backend of [false, true]) test(backend
  ? 'N08/N09: 真实主聊Worker连续16次Python后端文件查询、持久入库和回读，超过12步不误停'
  : 'N08/N09: 真实主聊Worker发现Data Lab并连续执行16项有效准备、真实保存和回读，超过12步不误停',
{ skip: backend && !existsSync(testPython) ? '设置MAOQIU_TEST_PYTHON并按Data Lab锁文件安装依赖后复测真实Python后端' : false }, async t => {
  const { startServer } = await import('../server/index.ts')
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-plugin-progress-'))
  let calls = 0
  let executed = 0
  let exported = false
  const values = []
  const name = backend ? 'data_lab__query_files' : 'data_lab__chart_spec'
  const provider = {
    name: 'deterministic decisions / real plugin and worker',
    async generate(prompt) {
      const input = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1))
      calls++
      const results = input.toolResults ?? []
      const last = results[0]
      if (calls === 1) return toolDecision('tool_catalog_search', { query: name })
      if (calls === 2) {
        assert.ok(last.result.items.some(item => item.name === name))
        return toolDecision('tool_schema_read', { name })
      }
      if (last?.tool === name) {
        assert.equal(last.ok, true, JSON.stringify(last))
        assert.equal(last.executed, true)
        assert.equal(last.replayed, false)
        const value = backend ? last.result.data.rows[0][0] : last.result.data.data.values[0].value
        assert.equal(value, backend ? (executed + 1) * (executed + 2) / 2 : executed + 1)
        values.push(value)
        executed++
      }
      if (executed < 16) return toolDecision(name, backend
        ? { readRoot: 0, datasets: [{ name: 'samples', path: 'samples.csv' }], sql: `SELECT sum(value) AS cumulative_total FROM samples WHERE value <= ${executed + 1}` }
        : { values: [{ label: `controlled sample ${executed + 1}`, value: executed + 1 }], x: 'label', y: 'value' })
      if (backend && !exported) {
        if (last?.tool === 'data_lab__export_analysis') {
          assert.equal(last.ok, true, JSON.stringify(last))
          assert.equal(last.result.artifacts.length, 2)
          for (const artifact of last.result.artifacts) {
            assert.ok(artifact.attachmentId)
            assert.match(artifact.sha256, /^[a-f0-9]{64}$/)
          }
          exported = true
        } else {
          if (!results.some(item => item.tool === 'tool_schema_read' && item.result?.name === 'data_lab__export_analysis'))
            return toolDecision('tool_schema_read', { name: 'data_lab__export_analysis' })
          return toolDecision('data_lab__export_analysis', { readRoot: 0, writeRoot: 0, datasets: [{ name: 'samples', path: 'samples.csv' }],
            sql: "SELECT 'all samples' AS category, sum(value) AS total_amount FROM samples", output: 'summary.json',
            chart: { x: 'category', y: 'total_amount', output: 'summary.svg' } })
        }
      }
      if (last?.tool !== 'home_record_save') return toolDecision('home_record_save', { type: 'note', body: `16项真实插件计算已核对，合计=${values.reduce((a, b) => a + b, 0)}` })
      assert.equal(last.ok, true, JSON.stringify(last))
      return { action: 'reply', text: `完成16项插件计算并入库：${last.result.id}` }
    }
  }
  const app = startServer({ port: 0, dataDir: join(root, 'data'), chat: true, chatProvider: provider })
  t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true }) })
  await once(app.server, 'listening')
  const api = async (path, body) => {
    const res = await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${app.auth.cfg.ownerToken}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const result = await res.json()
    assert.equal(res.status, 200, `${path}: ${JSON.stringify(result)}`)
    return result
  }
  const staged = await api('/chat/plugins', { action: 'stage', path: fileURLToPath(new URL('../plugins/packs/batch1/data-lab', import.meta.url)) })
  await api('/chat/plugins', { action: 'activate', id: 'data-lab', digest: staged.digest, trustCode: true })
  if (backend) {
    const workspace = join(root, 'workspace')
    mkdirSync(workspace)
    writeFileSync(join(workspace, 'samples.csv'), 'value\n' + Array.from({ length: 16 }, (_, i) => i + 1).join('\n') + '\n')
    await api('/chat/plugins', { action: 'configure', id: 'data-lab', config: { pythonExecutable: testPython } })
    await api('/chat/policy', { readRoots: [workspace], writeRoots: [workspace] })
  }
  const project = await api('/projects', { name: '受控插件长任务验证' })
  const thread = await api('/threads', { projectId: project.id, title: '16步插件计算及持久交付' })
  const sent = await api(`/threads/${thread.id}/messages`, { text: '执行16项受控插件计算并入库', toolBudget: { softLimit: 30, hardLimit: 30 } })
  let reply
  for (let attempt = 0; attempt < (backend ? 2400 : 400); attempt++) {
    const snapshot = await api(`/threads/${thread.id}`)
    reply = snapshot.messages.find(item => item.role === 'assistant' && item.data?.replyTo === sent.messageId)
    if (reply) break
    await delay(25)
  }
  assert.match(reply?.text ?? '', /完成16项插件计算并入库/, JSON.stringify({ calls, executed,
    job: app.db.prepare('SELECT status FROM chat_jobs WHERE messageId=?').get(sent.messageId),
    messages: (await api(`/threads/${thread.id}`)).messages.slice(-3) }))
  assert.equal(executed, 16)
  assert.equal(calls, backend ? 22 : 20)
  const total = backend ? 816 : 136
  assert.equal(values.reduce((a, b) => a + b, 0), total)
  assert.ok(reply.data.executionStats.intermediateProgressCount >= 16)
  if (backend) {
    assert.equal(exported, true)
    assert.ok(reply.data.executionStats.effectiveProgressCount >= 2, '真实附件产物及记录被守卫识别为业务成果')
    const artifactReceipt = (await api(`/threads/${thread.id}`)).messages.find(item => item.data?.tool === 'data_lab__export_analysis' && item.data?.ok === true)
    for (const artifact of artifactReceipt.data.result.artifacts) {
      const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1/attachments/${artifact.attachmentId}?download=1`,
        { headers: { Authorization: `Bearer ${app.auth.cfg.ownerToken}` } })
      assert.equal(response.status, 200)
      const bytes = Buffer.from(await response.arrayBuffer())
      assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256)
      if (artifact.path.endsWith('.json')) assert.equal(JSON.parse(bytes.toString('utf8')).rows[0][1], 136)
      if (artifact.path.endsWith('.svg')) assert.match(bytes.toString('utf8'), /<svg/)
    }
  }
  const recordId = reply.text.split('：').at(-1)
  const record = app.db.prepare('SELECT snapshot FROM record_revisions WHERE record_id=? ORDER BY rev DESC LIMIT 1').get(recordId)
  assert.ok(JSON.parse(record.snapshot).body.includes(`合计=${total}`))
  const job = app.db.prepare('SELECT status,inFlight,checkpoint FROM chat_jobs WHERE messageId=?').get(sent.messageId)
  assert.equal(job.status, 'done')
  assert.equal(job.inFlight, null)
  const state = JSON.parse(job.checkpoint).progress
  assert.equal(state.receiptReplays, 0)
  assert.equal(state.stepsWithoutProgress, 0)
})
