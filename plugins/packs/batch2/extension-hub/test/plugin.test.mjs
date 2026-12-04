import test from 'node:test'
import assert from 'node:assert/strict'
import { activate, deactivate } from '../index.mjs'

test('activation registers the three declared tools and deactivation revokes them', async () => {
  const active = new Map()
  const context = {
    registerTool(tool) {
      assert.ok(['candidate_check', 'mcp_registry_search', 'github_repository_search'].includes(tool.name))
      assert.equal(tool.risk, 'read')
      active.set(tool.name, tool)
      return () => active.delete(tool.name)
    }
  }

  await activate(context)
  assert.deepEqual([...active.keys()].sort(), ['candidate_check', 'github_repository_search', 'mcp_registry_search'])
  await assert.rejects(activate(context), /already active/)
  const result = await active.get('candidate_check').execute({ candidate: { kind: 'plugin', hostApi: 1, capabilities: ['tools'] } }, {
    signal: new AbortController().signal
  })
  assert.equal(result.checks.hostApi, 'matches Maoqiu SDK v1 metadata')
  await deactivate()
  assert.equal(active.size, 0)
})

test('partial activation failure releases registrations already made', async () => {
  const active = new Set()
  let registrations = 0
  const context = {
    registerTool(tool) {
      registrations += 1
      if (registrations === 2) throw new Error('host rejected registration')
      active.add(tool.name)
      return () => active.delete(tool.name)
    }
  }
  await assert.rejects(activate(context), /host rejected registration/)
  assert.equal(active.size, 0)
  await activate({ registerTool: () => () => {} })
  await deactivate()
})

test('network searches honor an already-aborted host signal', async () => {
  const active = new Map()
  const context = { registerTool(tool) { active.set(tool.name, tool); return () => active.delete(tool.name) } }
  await activate(context)
  const controller = new AbortController()
  controller.abort(new Error('permission revoked'))
  await assert.rejects(
    active.get('mcp_registry_search').execute({ query: 'filesystem', limit: 1 }, { signal: controller.signal }),
    /permission revoked/
  )
  await deactivate()
  assert.equal(active.size, 0)
})
