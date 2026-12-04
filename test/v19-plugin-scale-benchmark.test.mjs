import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServer } from '../server/index.ts'
import { pluginHost } from '../server/plugins/host.ts'
import { selectActiveTools, toolCall, toolSelectionTelemetry, toolsFor } from '../server/chat/tools.ts'
import { mainUserPrincipal, subbotPrincipal, systemMainPrincipal } from '../server/chat/principal.ts'
import { defaultSubbotPermissions } from '../server/subbots/index.ts'
import { sanitizedPluginEnvironment } from '../server/plugins/sandbox-client.ts'

const mcpFixturePath = fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url))

function createDeclarativePluginDir(root, id, toolCount = 3) {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  const httpTools = Array.from({ length: toolCount }, (_, i) => ({
    name: `op_${i}`,
    description: `Declarative operation ${i} for ${id} analytics lookup`,
    endpoint: `https://api.example.invalid/${id}/op_${i}`,
    method: 'GET',
    query: { q: 'query' },
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: `Search parameter for ${id} op_${i}` },
        page: { type: 'integer' }
      },
      required: ['query'],
      additionalProperties: false
    }
  }))
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify({
      id,
      name: `Plugin ${id}`,
      version: '1.0.0',
      hostApi: 1,
      description: `Synthetic benchmark plugin ${id}`,
      capabilities: ['tools', 'network.api'],
      httpTools
    })
  )
  return dir
}

function createCodePluginDir(root, id, extra = {}) {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  const toolName = extra.toolName || 'compute'
  const delayMs = extra.delayMs || 0
  const parameters = extra.parameters ?? {
    type: 'object', properties: { value: { type: 'string' }, tag: { type: 'string' } },
    required: ['value'], additionalProperties: false
  }
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify({
      id,
      name: `Worker ${id}`,
      version: extra.version || '1.0.0',
      hostApi: 1,
      description: `External JS worker plugin ${id}`,
      capabilities: extra.capabilities || ['tools'],
      entry: 'index.mjs'
    })
  )
  writeFileSync(
    join(dir, 'index.mjs'),
    `
let calls = 0;
export function activate(ctx) {
  ctx.registerTool({
    name: ${JSON.stringify(toolName)},
    description: 'Worker compute tool for ' + ${JSON.stringify(id)},
    risk: 'read',
    parameters: ${JSON.stringify(parameters)},
    async execute(args) {
      calls++;
      ${delayMs ? `await new Promise(r => setTimeout(r, ${delayMs}));` : ''}
      return { plugin: ${JSON.stringify(id)}, pid: process.pid, calls, echo: args.value, hasEnvLeak: Boolean(process.env.OPENAI_API_KEY || process.env.OWNER_TOKEN || process.env.MAOQIU_MODEL_KEY_TEST) };
    }
  });
}
`
  )
  return dir
}

test('R11 & 第5-10节: 小/中/百插件规模基准、按需工具发现、目录末端工具检索、懒启动并发与休眠重唤醒', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'maoqiu-scale-bench-'))
  const pkgSrc = join(scratch, 'pkgs')
  mkdirSync(pkgSrc, { recursive: true })

  // 1) Measure small (5), medium (30), and large (90 declarative + 4 real JS workers = 94 plugins, 280+ tools)
  const dataDir = join(scratch, 'data')
  const host1 = pluginHost(dataDir, { idleTimeoutMs: 200, maxExternalPlugins: 250 })
  let host2 = null
  t.after(async () => {
    try { await host1.close() } catch {}
    try { if (host2) await host2.close() } catch {}
    rmSync(scratch, { recursive: true, force: true })
  })
  await host1.ready
  const ac = new AbortController()

  // Stage & activate 4 real JS worker plugins + 90 declarative API plugins (274 external tools)
  const workerIds = ['wk-alpha', 'wk-beta', 'wk-gamma', 'wk-tail-99']
  for (const wid of workerIds) {
    const pdir = createCodePluginDir(pkgSrc, wid, { toolName: wid === 'wk-tail-99' ? 'tail_needle_lookup' : 'compute', delayMs: 25 })
    const staged = await host1.manage({ action: 'stage', path: pdir }, ac.signal)
    await host1.manage({ action: 'activate', id: wid, digest: staged.digest, trustCode: true, idleTimeoutMs: 200 }, ac.signal)
  }

  const benchPoints = {}
  const captureScale = label => {
    const mockCore = {
      db: null,
      dir: dataDir,
      thread: { id: 't-main', projectId: null },
      current: { id: 'm1', text: '今天天气不错，顺便聊聊' },
      allowedInstances: [],
      materials: [],
      attachmentIds: [],
      signal: ac.signal,
      actor: 'user',
      principal: mainUserPrincipal(null),
      plugins: host1,
      discoveredTools: new Set()
    }
    const allTools = toolsFor(mockCore)
    const activeTools = selectActiveTools(mockCore)
    const tel = toolSelectionTelemetry(mockCore, activeTools)
    benchPoints[label] = {
      totalAuthorizedTools: allTools.length,
      allToolsSchemaChars: JSON.stringify(allTools).length,
      casualExposedTools: activeTools.length,
      casualExposedChars: tel.exposedChars,
      casualExposedPlugins: tel.exposedPluginCount
    }
  }

  captureScale('small_5')

  for (let i = 1; i <= 90; i++) {
    const pid = `decl-p${String(i).padStart(3, '0')}`
    const pdir = createDeclarativePluginDir(pkgSrc, pid, 3)
    const staged = await host1.manage({ action: 'stage', path: pdir }, ac.signal)
    await host1.manage({ action: 'activate', id: pid, digest: staged.digest, allowNetwork: true }, ac.signal)
    if (i === 30) captureScale('medium_35')
  }
  captureScale('large_95')

  // Verify casual chat payload does NOT grow linearly with 90+ unrelated plugins!
  assert.ok(benchPoints.large_95.totalAuthorizedTools >= 280, `expected >=280 tools, got ${benchPoints.large_95.totalAuthorizedTools}`)
  assert.ok(benchPoints.large_95.allToolsSchemaChars > 80_000, 'raw full schema dump should be huge (>80KB)')
  assert.ok(
    benchPoints.large_95.casualExposedChars < 12_000,
    `casual chat exposed schema should stay compact (<12KB), got ${benchPoints.large_95.casualExposedChars}`
  )
  assert.equal(benchPoints.large_95.casualExposedPlugins, 0, 'casual chat should expose 0 unrelated plugin tools')
  assert.equal(
    benchPoints.large_95.casualExposedTools,
    benchPoints.small_5.casualExposedTools,
    'casual chat tool count must stay constant regardless of 90+ unrelated plugins'
  )

  await host1.close()

  // 2) Cold restart host with all 95 enabled plugins -> measure startup time & verify 0 eager external JS worker processes!
  const restartStart = performance.now()
  host2 = pluginHost(dataDir, { idleTimeoutMs: 220, maxExternalPlugins: 250 })
  await host2.ready
  const restartElapsedMs = Math.round(performance.now() - restartStart)

  const afterRestart = host2.list()
  assert.equal(afterRestart.summary.runningWorkers, 0, 'lazy catalog cache must start 0 eager external JS worker processes')
  assert.equal(afterRestart.summary.idlePlugins, 4, 'all 4 external JS tool plugins should be idle & discoverable')

  // 3) Discover tool at the very tail of the 280+ tool catalog -> read schema -> next step available -> concurrent single-flight wake -> hibernate -> re-wake!
  const discoveredTools = new Set()
  const core = {
    db: null,
    dir: dataDir,
    thread: { id: 't-main', projectId: null },
    current: { id: 'm2', text: '帮我查一下 tail_needle_lookup' },
    allowedInstances: [],
    materials: [],
    attachmentIds: [],
    signal: ac.signal,
    actor: 'user',
    principal: mainUserPrincipal(null),
    plugins: host2,
    discoveredTools
  }

  const catalogRes = toolCall(core, 'tool_catalog_search', JSON.stringify({ query: 'tail_needle_lookup', limit: 5 })).execute()
  assert.equal(catalogRes.items[0]?.name, 'wk_tail_99__tail_needle_lookup')
  assert.equal(catalogRes.items[0]?.runtimeState, 'idle')

  const schemaRes = toolCall(core, 'tool_schema_read', JSON.stringify({ name: 'wk_tail_99__tail_needle_lookup' })).execute()
  assert.equal(schemaRes.name, 'wk_tail_99__tail_needle_lookup')
  assert.ok(discoveredTools.has('wk_tail_99__tail_needle_lookup'))

  const nextActive = selectActiveTools(core)
  assert.ok(nextActive.some(t => t.name === 'wk_tail_99__tail_needle_lookup'), 'tool_schema_read must make tool available on next step')

  const requested = toolsFor(core).filter(tool => tool.name.startsWith('decl_p')).slice(0, 70)
  assert.equal(requested.length, 70)
  for (const { name } of requested) toolCall(core, 'tool_schema_read', JSON.stringify({ name })).execute()
  const afterMany = selectActiveTools(core, { contextWindow: 16_000 })
  assert.ok(afterMany.some(tool => tool.name === requested.at(-1).name))
  assert.ok(!afterMany.some(tool => tool.name === requested[0].name))
  assert.ok(afterMany.length <= 24 && JSON.stringify(afterMany).length <= 11_200)
  toolCall(core, 'tool_schema_read', JSON.stringify({ name: requested[0].name })).execute()
  assert.ok(selectActiveTools(core, { contextWindow: 16_000 }).some(tool => tool.name === requested[0].name))

  // Concurrent first-call single-flight check: 3 parallel invocations must spawn ONLY ONE worker process!
  const coldStart = performance.now()
  const [r1, r2, r3] = await Promise.all([
    toolCall(core, 'wk_tail_99__tail_needle_lookup', JSON.stringify({ value: 'c1' })).execute(),
    toolCall(core, 'wk_tail_99__tail_needle_lookup', JSON.stringify({ value: 'c2' })).execute(),
    toolCall(core, 'wk_tail_99__tail_needle_lookup', JSON.stringify({ value: 'c3' })).execute()
  ])
  const coldCallMs = Math.round(performance.now() - coldStart)
  assert.equal(r1.pid, r2.pid)
  assert.equal(r2.pid, r3.pid)
  assert.equal(r1.hasEnvLeak, false, 'sandbox env must strip OPENAI_API_KEY / OWNER_TOKEN / MAOQIU_*')

  const hotStart = performance.now()
  const r4 = await toolCall(core, 'wk_tail_99__tail_needle_lookup', JSON.stringify({ value: 'hot' })).execute()
  const hotCallMs = Math.round(performance.now() - hotStart)
  assert.equal(r4.pid, r1.pid, 'hot call reuses running worker')
  assert.equal(host2.list().plugins.find(p => p.id === 'wk-tail-99').metrics.startCount, 1, 'single-flight must start worker exactly once')

  // Wait for idle hibernation -> worker stops, enabled stays true, runtimeState becomes 'idle'
  await new Promise(r => setTimeout(r, 450))
  const afterIdle = host2.list().plugins.find(p => p.id === 'wk-tail-99')
  assert.equal(afterIdle.enabled, true)
  assert.equal(afterIdle.runtimeState, 'idle')
  assert.equal(afterIdle.workerActive, false)

  // Re-wake after hibernation -> spawns fresh worker and executes normally
  const r5 = await toolCall(core, 'wk_tail_99__tail_needle_lookup', JSON.stringify({ value: 'after-wake' })).execute()
  assert.equal(r5.echo, 'after-wake')
  assert.notEqual(r5.pid, r1.pid, 're-wake after hibernation starts a fresh worker')
  assert.equal(host2.list().plugins.find(p => p.id === 'wk-tail-99').metrics.startCount, 2)

  // Disable plugin -> immediately blocked from execution
  await host2.manage({ action: 'disable', id: 'wk-tail-99' }, ac.signal)
  assert.throws(() => toolCall(core, 'wk_tail_99__tail_needle_lookup', JSON.stringify({ value: 'after-disable' })), /未授权|不可用/)

  const properties = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`field_${i}`, {
    type: 'string', description: `Field ${i}: ` + 'Additional input documentation. '.repeat(8)
  }]))
  properties.value = { type: 'string' }
  const oversized = { type: 'object', properties, required: ['value'], additionalProperties: false }
  assert.ok(JSON.stringify(oversized).length > 30_000)
  const oversizedDir = createCodePluginDir(pkgSrc, 'wk-oversized', { parameters: oversized })
  const reviewed = await host2.manage({ action: 'stage', path: oversizedDir }, ac.signal)
  await host2.manage({ action: 'activate', id: 'wk-oversized', digest: reviewed.digest, trustCode: true }, ac.signal)
  const name = 'wk_oversized__compute'
  const pages = []
  let offset = 0
  do {
    const page = toolCall(core, 'tool_schema_read', JSON.stringify({ name, offset })).execute()
    assert.equal(page.offset, offset)
    pages.push(page.schemaJson)
    offset = page.nextOffset
  } while (offset !== null)
  assert.deepEqual(JSON.parse(pages.join('')), oversized)
  const active = selectActiveTools(core, { contextWindow: 16_000 })
  assert.ok(JSON.stringify(active).length <= 11_200)
  assert.deepEqual(active.find(tool => tool.name === name).parameters, { type: 'object', additionalProperties: true })
  assert.throws(() => toolCall(core, name, '{}'), /参数不符合定义/)
  assert.equal((await toolCall(core, name, JSON.stringify({ value: 'still-validated' })).execute()).echo, 'still-validated')
  await host2.manage({ action: 'disable', id: 'wk-oversized' }, ac.signal)
  assert.ok(!selectActiveTools(core, { contextWindow: 16_000 }).some(tool => tool.name === name))

  // Verify env sanitizer strips generic cloud/LLM credentials
  const prevOpenAi = process.env.OPENAI_API_KEY
  const prevAws = process.env.AWS_SECRET_ACCESS_KEY
  process.env.OPENAI_API_KEY = 'sk-test-should-never-leak'
  process.env.AWS_SECRET_ACCESS_KEY = 'aws-secret-test'
  try {
    const cleanEnv = sanitizedPluginEnvironment()
    assert.equal(cleanEnv.OPENAI_API_KEY, undefined)
    assert.equal(cleanEnv.AWS_SECRET_ACCESS_KEY, undefined)
  } finally {
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = prevOpenAi
    if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY
    else process.env.AWS_SECRET_ACCESS_KEY = prevAws
  }

  console.log(
    JSON.stringify({
      benchmark: 'v19-plugin-scale',
      nodeVersion: process.version,
      platform: process.platform,
      restartWith95PluginsMs: restartElapsedMs,
      coldCallMs,
      hotCallMs,
      scales: benchPoints
    })
  )
})

test('第7节: 持久后台预授权允许定时任务与小毛球真实调用受控 MCP 与声明式扩展，越权与撤权严格拦截', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-bg-mcp-'))
  const app = startServer({ port: 0, dataDir: dir, chat: false })
  await once(app.server, 'listening')
  let host = null
  t.after(async () => {
    try { if (host) await host.close() } catch {}
    try { await app.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  })

  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`
  const api = async (path, body, expected = 200) => {
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${app.auth.cfg.ownerToken}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    })
    const json = await res.json()
    assert.equal(res.status, expected, `${path}: ${JSON.stringify(json)}`)
    return json
  }

  const proj = await api('/projects', { name: '受控MCP项目' })
  const otherProj = await api('/projects', { name: '其他隔离项目' })
  const ac = new AbortController()

  // Configure & enable real stdio MCP server with allowBackground + allowSubbots + autoApproveReads
  host = pluginHost(dir, { idleTimeoutMs: 250 })
  await host.ready

  const profile = {
      action: 'mcp_configure',
      id: 'mcp-lab',
      kind: 'stdio',
      command: process.execPath,
      args: [mcpFixturePath, 'stdio-fixture', '400'],
      projectId: proj.id,
      tools: ['fixture_echo'],
      authorize: true,
      allowBackground: true,
      allowSubbots: true,
      autoApproveReads: true,
      idleTimeoutMs: 250
  }
  await host.manage(profile, ac.signal, true)
  await host.manage({ action: 'mcp_test', id: 'mcp-lab' }, ac.signal, true)
  await host.manage({ ...profile, autoApproveReadTools: ['fixture_echo'] }, ac.signal, true)
  await host.manage({ action: 'mcp_enable', id: 'mcp-lab' }, ac.signal, true)

  // Create a subbot in proj with mcp-lab + mcp_lab__fixture_echo allowed
  const sub = await api('/subbots', {
    displayName: 'MCP研究员',
    rolePrompt: '调用受控 MCP',
    projectIds: [proj.id],
    permissions: {
      ...defaultSubbotPermissions(),
      allowedPlugins: ['mcp-lab'],
      allowedTools: [...defaultSubbotPermissions().allowedTools, 'mcp_lab__fixture_echo']
    }
  })

  // 1. Subbot can invoke authorized stdio MCP tool without confirmation!
  const subCore = {
    db: app.db,
    dir,
    thread: { id: 'th-sub', projectId: proj.id, instanceId: sub.id },
    current: { id: 'm-sub', text: '调用 fixture_echo' },
    allowedInstances: [],
    materials: [],
    attachmentIds: [],
    signal: ac.signal,
    actor: 'subbot',
    principal: subbotPrincipal({
      subbotId: sub.id,
      subbotRevision: sub.revision,
      initiator: 'main_bot',
      instructionOrigin: 'main_delegated',
      projectId: proj.id,
      permissions: sub.permissions
    }),
    plugins: host
  }
  const subCall = toolCall(subCore, 'mcp_lab__fixture_echo', JSON.stringify({ text: 'hello-subbot' }))
  assert.equal(subCall.confirm, false, 'pre-authorized read-only MCP must skip per-call confirmation')
  const subOut = await subCall.execute()
  assert.match(JSON.stringify(subOut), /hello-subbot/)

  // 2. Background system turn (schedule/goal) can invoke pre-authorized MCP in matching project!
  const bgCore = {
    db: app.db,
    dir,
    thread: { id: 'th-bg', projectId: proj.id },
    current: { id: 'm-bg', text: '后台定时检查' },
    allowedInstances: [],
    materials: [],
    attachmentIds: [],
    signal: ac.signal,
    actor: 'system',
    backgroundProjectId: proj.id,
    principal: systemMainPrincipal({
      instructionOrigin: 'schedule',
      projectId: proj.id,
      allowedToolsOverride: new Set(['mcp_lab__fixture_echo']),
      backgroundAuth: {
        sourceKind: 'schedule',
        sourceId: 'sched-1',
        sourceRevision: 1,
        authVersion: 1,
        projectId: proj.id,
        allowedTools: ['mcp_lab__fixture_echo']
      }
    }),
    plugins: host
  }
  const bgOut = await toolCall(bgCore, 'mcp_lab__fixture_echo', JSON.stringify({ text: 'hello-schedule' })).execute()
  assert.match(JSON.stringify(bgOut), /hello-schedule/)

  // 3. Cross-project invocation MUST be blocked (403)!
  const wrongProjCore = {
    ...bgCore,
    thread: { id: 'th-other', projectId: otherProj.id },
    backgroundProjectId: otherProj.id,
    principal: systemMainPrincipal({
      instructionOrigin: 'schedule',
      projectId: otherProj.id,
      allowedToolsOverride: new Set(['mcp_lab__fixture_echo']),
      backgroundAuth: {
        sourceKind: 'schedule',
        sourceId: 'sched-2',
        sourceRevision: 1,
        authVersion: 1,
        projectId: otherProj.id,
        allowedTools: ['mcp_lab__fixture_echo']
      }
    })
  }
  assert.throws(() => toolCall(wrongProjCore, 'mcp_lab__fixture_echo', JSON.stringify({ text: 'cross-proj' })), /未授权/)

  // 4. Revoke (disable) MCP -> immediately blocks subsequent background & subbot calls
  await host.manage({ action: 'mcp_disable', id: 'mcp-lab' }, ac.signal, true)
  assert.throws(() => toolCall(bgCore, 'mcp_lab__fixture_echo', JSON.stringify({ text: 'after-revoke' })), /未授权/)
})
