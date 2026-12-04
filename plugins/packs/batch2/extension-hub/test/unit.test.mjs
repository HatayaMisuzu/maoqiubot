import test from 'node:test'
import assert from 'node:assert/strict'
import { checkCandidate } from '../lib/compatibility.mjs'

test('SDK v1 metadata reports a match while retaining the code and trust warnings', () => {
  const result = checkCandidate({
    kind: 'plugin', name: 'example', version: '1.2.3', hostApi: 1,
    entry: 'index.mjs', capabilities: ['tools', 'network.public']
  })
  assert.equal(result.checks.hostApi, 'matches Maoqiu SDK v1 metadata')
  assert.equal(result.decision, 'review-required')
  assert.ok(result.findings.some(item => item.includes('explicit owner trust')))
  assert.ok(result.findings.some(item => item.includes('network capability')))
  assert.ok(result.findings.some(item => item.includes('license is missing')))
  assert.equal(result.checks.securityAdvisories, 'unverified')
})

test('unsupported hostApi and undeclared audit fields stay visibly unknown', () => {
  const result = checkCandidate({ kind: 'plugin', hostApi: 2, capabilities: ['tools'] })
  assert.equal(result.checks.hostApi, 'incompatible or unspecified')
  assert.equal(result.checks.integrity, 'unverified')
  assert.equal(result.checks.maintenance, 'unverified')
  assert.equal(result.checks.securityAdvisories, 'unverified')
  assert.ok(result.findings.some(item => item.includes('must be exactly 1')))
})

test('Skill, MCP, and HTTP candidates receive integration guidance without safety certification', () => {
  for (const [kind, route] of [
    ['skill', 'B: standard Skill'],
    ['mcp', 'B: configure an existing MCP'],
    ['declarative-http', 'B: candidate may fit']
  ]) {
    const result = checkCandidate({ kind, license: 'MIT', pushedAt: '2026-01-01T00:00:00Z', sha256: 'a'.repeat(64), securityAdvisories: [] })
    assert.ok(result.checks.installPath.startsWith(route))
    assert.equal(result.decision, 'review-required')
    assert.match(result.statement, /does not establish code safety/)
  }
})

test('invalid candidate types are rejected', () => {
  assert.throws(() => checkCandidate(null), /must be an object/)
  assert.throws(() => checkCandidate([]), /must be an object/)
})
