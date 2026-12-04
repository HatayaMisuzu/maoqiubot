import test from 'node:test'
import assert from 'node:assert/strict'
import { searchGithubRepositories, searchMcpRegistry } from '../lib/discovery.mjs'

test('live MCP Registry returns public filesystem discovery metadata', async () => {
  const result = await searchMcpRegistry('filesystem', { limit: 3 })
  assert.equal(result.source, 'MCP Registry')
  assert.ok(result.results.length > 0)
  assert.ok(result.results.every(item => typeof item.name === 'string' && item.name.length > 0))
  assert.match(result.warning, /Review the source/)
})

test('live GitHub search returns public repository metadata', async () => {
  const result = await searchGithubRepositories('agentskills', { limit: 3 })
  assert.equal(result.source, 'GitHub public repository search')
  assert.ok(result.results.length > 0)
  assert.ok(result.results.every(item => item.url.startsWith('https://github.com/')))
  assert.match(result.warning, /does not verify code safety/)
})
