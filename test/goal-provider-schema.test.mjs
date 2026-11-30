import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Ajv from 'ajv'
import { compatibleProvider } from '../server/chat/compatible.ts'
import { systemTurnWorker } from '../server/chat/system-turn.ts'
import { saveChatPolicy } from '../server/chat/tools.ts'
import { openDatabase } from '../server/db/index.ts'
import { createGoal, getGoal, goalWorker } from '../server/goals/index.ts'
import { createThread } from '../server/tasks/index.ts'

const goalSchema = JSON.parse(readFileSync(new URL('../server/chat/goal-decision.json', import.meta.url), 'utf8'))
const ajv = new Ajv()
function blank(schema) {
  if (Array.isArray(schema.type) && schema.type.includes('null')) return null
  if (schema.enum) return schema.enum[0]
  if (schema.type === 'object') return Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, blank(value)]))
  if (schema.type === 'array') return []
  if (schema.type === 'boolean') return false
  return ''
}
function model(protocol, baseUrl) {
  return { id: 'schema-fixture', name: 'Schema fixture', protocol, baseUrl, model: 'fixture',
    chatPath: protocol === 'gemini' ? '/models/{model}' : '/chat', modelsPath: '/models', headers: {},
    inputChars: 24000, outputTokens: 2000, timeoutMs: 5000,
    structured: true, tools: false, vision: false, stream: false,
    shareProject: true, sharePersonal: true, shareAttachments: false }
}
function requestSchema(protocol, body) {
  if (protocol === 'openai-responses') return body.text.format.schema
  if (protocol === 'anthropic') return body.output_config.format.schema
  if (protocol === 'gemini') return body.generationConfig.responseJsonSchema
  return body.response_format.json_schema.schema
}
function answer(protocol, decision) {
  const text = JSON.stringify(decision)
  if (protocol === 'openai-responses') return { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] }
  if (protocol === 'anthropic') return { stop_reason: 'end_turn', content: [{ type: 'text', text }] }
  if (protocol === 'gemini') return { candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] }
  return { choices: [{ finish_reason: 'stop', message: { content: text } }] }
}
async function endpoint(t, handle) {
  const server = createServer(async (req, res) => {
    try {
      let text = ''
      for await (const chunk of req) text += chunk
      const result = handle(JSON.parse(text))
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result))
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: error.message }))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done) }))
  return `http://127.0.0.1:${server.address().port}`
}

test('目标决策 schema 允许全部后台动作，严格对象声明完整并支持授权评估', () => {
  const strict = schema => {
    if (schema.type === 'object') {
      assert.equal(schema.additionalProperties, false)
      assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort())
      for (const property of Object.values(schema.properties)) strict(property)
    }
    if (schema.items) strict(schema.items)
  }
  strict(goalSchema)
  const valid = ajv.compile(goalSchema)
  for (const action of ['reply', 'tool', 'delegate', 'wait', 'request_approval', 'propose_complete', 'block', 'schedule_next']) {
    const decision = { ...blank(goalSchema), action,
      evidence: [{ summary: '已读取交付文件', evidenceKind: 'file_read', refId: 'host-receipt' }],
      acceptanceAssessments: [{ criterion: '说明清晰', met: true, rationale: '按明确授权评估表达质量' }] }
    assert.equal(valid(decision), true, JSON.stringify(valid.errors))
  }
})

for (const protocol of ['openai-compatible', 'openai-responses', 'anthropic', 'gemini']) {
  test(`${protocol} 实际 HTTP provider 按调用选择目标 schema，普通聊天保持原 schema`, async t => {
    const schemas = []
    const baseUrl = await endpoint(t, body => {
      const schema = requestSchema(protocol, body)
      schemas.push(schema)
      const goal = schema.properties.action.enum.includes('propose_complete')
      return answer(protocol, { ...blank(schema), action: goal ? 'propose_complete' : 'reply', text: '完成' })
    })
    const provider = compatibleProvider({ model: model(protocol, baseUrl) })
    assert.equal((await provider.generate('普通聊天\n你好', [])).action, 'reply')
    assert.equal((await provider.generate('目标推进\n汇报', [], { decisionMode: 'goal' })).action, 'propose_complete')
    assert.equal(schemas[0].properties.action.enum.includes('propose_complete'), false)
    assert.deepEqual(schemas[1], goalSchema)
    assert.equal((await provider.generate('普通聊天\n再次问候', [])).action, 'reply')
    assert.deepEqual(schemas[2], schemas[0])
  })
}

test('真实 structured HTTP 路径读取文件并提交授权评估后在末轮自动完成目标', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-goal-schema-'))
  const workspace = mkdtempSync(join(tmpdir(), 'maoqiu-goal-schema-files-'))
  const db = openDatabase(dir)
  t.after(() => {
    db.close()
    for (const path of [dir, workspace]) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  writeFileSync(join(workspace, 'deliverable.txt'), 'Verified deliverable\n')
  saveChatPolicy(dir, { readRoots: [workspace] })
  let calls = 0
  const baseUrl = await endpoint(t, body => {
    const schema = requestSchema('openai-compatible', body)
    assert.deepEqual(schema, goalSchema)
    const decision = ++calls === 1
      ? { ...blank(schema), action: 'tool', tool: 'local_files_read', arguments: '{"root":0,"path":"deliverable.txt"}' }
      : { ...blank(schema), action: 'propose_complete', text: '文件已读取，说明已按授权评估',
        acceptanceAssessments: [{ criterion: '说明清晰', met: true, rationale: '交付说明表达清楚且提供读取依据' }] }
    assert.equal(ajv.validate(schema, decision), true, JSON.stringify(ajv.errors))
    return answer('openai-compatible', decision)
  })
  const origin = createThread(db, dir, { instanceId: 'main', title: 'Schema integration' })
  const goals = goalWorker(db, dir)
  const goal = createGoal(db, dir, { title: 'Schema integration', goalText: '读取文件并自主评估说明', originThreadId: origin.id,
    acceptanceCriteria: ['交付文件可读', '说明清晰'],
    acceptanceChecks: [{ criterion: '交付文件可读', kind: 'file', path: 'deliverable.txt' }, { criterion: '说明清晰', kind: 'model' }],
    allowedTools: ['local_files_read'], budgetConfig: { maxIterations: 1, maxTotalModelCalls: 3, maxTotalSteps: 2 } })
  const worker = systemTurnWorker(db, dir, { providerOverride: compatibleProvider({ model: model('openai-compatible', baseUrl) }),
    onGoalOutcome: goals.applyGoalTurnOutcome })
  t.after(() => worker.close())
  assert.ok(goals.wakeGoal(goal.id, 'schema:http', 'manual'))
  await worker.tick()
  const result = getGoal(db, goal.id)
  assert.equal(result.status, 'completed')
  assert.equal(calls, 2)
  assert.deepEqual(result.acceptanceResults.map(item => [item.status, item.met]), [['verified', true], ['model_assessed', true]])
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE kind='review'").get().n, 0)
})
