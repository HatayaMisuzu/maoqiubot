const SDK_CAPABILITIES = new Set([
  'tools', 'providers', 'skills', 'events', 'network.public', 'network.api',
  'summarizers', 'embeddings', 'retrievers', 'condition_checkers', 'event_adapters', 'mcp.bridge'
])

const KINDS = new Set(['plugin', 'skill', 'mcp', 'declarative-http'])

function text(value, limit = 200) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : ''
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Check caller-supplied metadata only; this never reads or runs candidate code. */
export function checkCandidate(candidate) {
  if (!plainObject(candidate)) throw new TypeError('candidate must be an object')

  const kind = text(candidate.kind, 40).toLowerCase()
  const findings = []
  const checks = {
    source: 'caller-supplied metadata; source was not fetched',
    integrity: 'unverified',
    license: 'unverified',
    maintenance: 'unverified',
    securityAdvisories: 'unverified'
  }

  if (!KINDS.has(kind)) findings.push('kind must be one of plugin, skill, mcp, declarative-http')

  if (kind === 'plugin') {
    if (candidate.hostApi === 1) checks.hostApi = 'matches Maoqiu SDK v1 metadata'
    else {
      checks.hostApi = 'incompatible or unspecified'
      findings.push('Plugin hostApi must be exactly 1 for Maoqiu SDK v1')
    }
    const capabilities = Array.isArray(candidate.capabilities) ? candidate.capabilities : []
    const unknownCapabilities = capabilities.filter(cap => typeof cap !== 'string' || !SDK_CAPABILITIES.has(cap))
    if (unknownCapabilities.length) findings.push(`unsupported capability declarations (${unknownCapabilities.length}): ${unknownCapabilities.slice(0, 12).map(v => String(v).slice(0, 60)).join(', ')}`)
    if (candidate.entry) findings.push('executable entry requires source review and explicit owner trust before activation')
    if (capabilities.some(cap => cap === 'network.api' || cap === 'network.public')) {
      findings.push('network capability requires separate review and host authorization')
    }
    if (Array.isArray(candidate.requires) && candidate.requires.length) {
      findings.push('requires lists Maoqiu plugin IDs only; it does not install package-manager dependencies')
    }
    checks.importability = 'metadata-compatible only; package files and schema have not been validated'
  } else if (kind === 'skill') {
    checks.installPath = 'B: standard Skill can be reviewed and imported through the host workflow'
    findings.push('Skill instructions are untrusted input and do not grant tools or permissions')
  } else if (kind === 'mcp') {
    checks.installPath = 'B: configure an existing MCP connection through host settings'
    findings.push('MCP endpoint, tool list, data scope, credentials, and owner approvals require separate review')
  } else if (kind === 'declarative-http') {
    checks.installPath = 'B: candidate may fit the host declarative httpTools subset'
    findings.push('endpoint, methods, parameter mapping, private-network policy, and credential source were not checked')
  }

  const license = text(candidate.license, 80)
  if (license) checks.license = `candidate claims ${license}; SPDX and bundled dependency obligations not verified`
  else findings.push('license is missing from the supplied metadata')

  const updatedAt = text(candidate.pushedAt ?? candidate.updatedAt, 40)
  if (updatedAt && Number.isFinite(Date.parse(updatedAt))) {
    const ageDays = Math.floor((Date.now() - Date.parse(updatedAt)) / 86_400_000)
    checks.maintenance = { lastUpdated: updatedAt, ageDays }
    if (ageDays > 365) findings.push('last update is more than one year old; assess maintenance status manually')
  } else findings.push('no valid repository update timestamp was supplied')

  const digest = typeof candidate.sha256 === 'string' ? candidate.sha256.trim() : ''
  if (/^[a-f0-9]{64}$/i.test(digest)) checks.integrity = 'SHA-256 value supplied; contents were not hashed here'
  else findings.push('no valid SHA-256 digest was supplied')

  if (Array.isArray(candidate.securityAdvisories)) {
    checks.securityAdvisories = `${candidate.securityAdvisories.length} advisory record(s) supplied; completeness and status not verified`
  } else findings.push('security advisory status is unknown; absence of a supplied list is not a clean scan')

  return {
    kind: KINDS.has(kind) ? kind : 'unknown',
    name: text(candidate.name, 120) || null,
    version: text(candidate.version, 80) || null,
    checks,
    findings,
    decision: 'review-required',
    statement: 'This report checks supplied metadata only. It does not establish code safety or authorize installation.'
  }
}
