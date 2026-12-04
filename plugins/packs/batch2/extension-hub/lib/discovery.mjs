const REGISTRY_URL = 'https://registry.modelcontextprotocol.io/v0/servers'
const GITHUB_SEARCH_URL = 'https://api.github.com/search/repositories'
const MAX_RESPONSE_BYTES = 1_000_000

function boundedQuery(value, maxLength = 160) {
  if (typeof value !== 'string') throw new TypeError('query must be a string')
  const query = value.trim()
  if (query.length < 2 || query.length > maxLength) throw new RangeError(`query must contain 2-${maxLength} characters`)
  return query
}

function boundedCount(value) {
  const count = Number(value ?? 5)
  if (!Number.isInteger(count) || count < 1 || count > 10) throw new RangeError('limit must be an integer from 1 to 10')
  return count
}

async function readLimited(response) {
  const statedSize = Number(response.headers.get('content-length'))
  if (Number.isFinite(statedSize) && statedSize > MAX_RESPONSE_BYTES) throw new Error('public metadata response exceeded the 1 MiB limit')
  const reader = response.body?.getReader()
  if (!reader) throw new Error('public metadata response had no body')
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel()
        throw new Error('public metadata response exceeded the 1 MiB limit')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const body = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
  } catch {
    throw new Error('public metadata endpoint did not return valid UTF-8 JSON')
  }
}

async function getJson(url, { signal, userAgent }) {
  const timeout = AbortSignal.timeout(10_000)
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'error',
    signal: combinedSignal,
    headers: { Accept: 'application/json', 'User-Agent': userAgent }
  })
  if (!response.ok) throw new Error(`public metadata request failed with HTTP ${response.status}`)
  if (!String(response.headers.get('content-type') ?? '').toLowerCase().includes('json')) {
    throw new Error('public metadata endpoint returned an unexpected content type')
  }
  return readLimited(response)
}

function description(value) {
  return typeof value === 'string' ? value.slice(0, 320) : ''
}

export async function searchMcpRegistry(query, { limit = 5, signal } = {}) {
  const term = boundedQuery(query)
  const count = boundedCount(limit)
  const url = new URL(REGISTRY_URL)
  url.searchParams.set('search', term)
  url.searchParams.set('limit', String(count))
  const result = await getJson(url, { signal, userAgent: 'maoqiu-extension-hub/1.0.0' })
  if (!Array.isArray(result?.servers)) throw new Error('MCP Registry response did not contain a servers array')
  return {
    source: 'MCP Registry',
    query: term,
    results: result.servers.slice(0, count).map(row => {
      const server = row?.server ?? {}
      const official = row?._meta?.['io.modelcontextprotocol.registry/official']
      return {
        name: description(server.name).slice(0, 160),
        title: description(server.title).slice(0, 160) || null,
        description: description(server.description),
        version: description(server.version).slice(0, 80) || null,
        repository: description(server.repository?.url).slice(0, 400) || null,
        registryStatus: description(official?.status).slice(0, 40) || 'unknown',
        registryUpdatedAt: description(official?.updatedAt).slice(0, 40) || null,
        remoteCount: Array.isArray(server.remotes) ? server.remotes.length : 0,
        packageCount: Array.isArray(server.packages) ? server.packages.length : 0
      }
    }),
    nextCursor: description(result.metadata?.nextCursor).slice(0, 240) || null,
    warning: 'Registry listing is discovery metadata. Review the source, endpoint, permissions, and package before configuring MCP.'
  }
}

export async function searchGithubRepositories(query, { limit = 5, signal } = {}) {
  const term = boundedQuery(query)
  const count = boundedCount(limit)
  const url = new URL(GITHUB_SEARCH_URL)
  url.searchParams.set('q', `${term} in:name,description`)
  url.searchParams.set('sort', 'updated')
  url.searchParams.set('order', 'desc')
  url.searchParams.set('per_page', String(count))
  const result = await getJson(url, {
    signal,
    userAgent: 'maoqiu-extension-hub/1.0.0 (read-only public repository search)'
  })
  if (!Array.isArray(result?.items)) throw new Error('GitHub response did not contain an items array')
  return {
    source: 'GitHub public repository search',
    query: term,
    results: result.items.slice(0, count).map(repo => ({
      name: description(repo.full_name).slice(0, 180),
      description: description(repo.description),
      url: description(repo.html_url).slice(0, 400),
      updatedAt: description(repo.pushed_at).slice(0, 40) || null,
      archived: repo.archived === true,
      license: description(repo.license?.spdx_id).slice(0, 80) || 'unknown',
      stars: Number.isSafeInteger(repo.stargazers_count) ? repo.stargazers_count : null
    })),
    warning: 'Repository search metadata does not verify code safety, license obligations, or security advisories. GitHub search may be rate-limited.'
  }
}
