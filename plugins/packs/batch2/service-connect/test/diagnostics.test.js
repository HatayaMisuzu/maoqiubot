import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { diagnoseEndpoint, resolveAuthorizedHost } from '../src/diagnostics.js'

async function listen(handler) {
  const server = createServer(handler)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  return { server, url: `http://127.0.0.1:${port}/health` }
}

test('DNS lookup returns real localhost records after exact URL authorization', async () => {
  const result = await resolveAuthorizedHost({
    url: 'http://localhost:8080/health',
    allowedUrls: ['http://localhost:8080/health'],
    allowPrivateNetwork: true
  })
  assert.equal(result.url, 'http://localhost:8080/health')
  assert.ok(result.addresses.some(address => address === '::1' || address === '127.0.0.1'))
})

test('health probe performs a bounded GET to an actual isolated local service', async t => {
  const { server, url } = await listen((_request, response) => {
    response.writeHead(204, { 'cache-control': 'no-store' })
    response.end()
  })
  t.after(() => new Promise(resolve => server.close(resolve)))
  const result = await diagnoseEndpoint({ url, allowedUrls: [url], allowPrivateNetwork: true })
  assert.equal(result.status, 204)
  assert.equal(result.ok, true)
  assert.deepEqual(result.resolvedAddresses, ['127.0.0.1'])
  assert.equal(result.tls, null)
})

test('rejects an unlisted target, a redirect, and a private target without explicit grant', async t => {
  const redirect = await listen((_request, response) => {
    response.writeHead(302, { location: 'https://example.org/next' })
    response.end()
  })
  t.after(() => new Promise(resolve => redirect.server.close(resolve)))
  await assert.rejects(diagnoseEndpoint({ url: redirect.url, allowedUrls: [], allowPrivateNetwork: true }), /allowedUrls/)
  await assert.rejects(diagnoseEndpoint({ url: redirect.url, allowedUrls: ['http://127.0.0.1:1/health'], allowPrivateNetwork: true }), /精确授权列表/)
  await assert.rejects(diagnoseEndpoint({ url: redirect.url, allowedUrls: [redirect.url] }), /HTTP 仅允许/)
  await assert.rejects(diagnoseEndpoint({ url: redirect.url, allowedUrls: [redirect.url], allowPrivateNetwork: true }), /重定向/)
})

test('blocks cloud metadata destinations even when a private network is authorized', async () => {
  for (const address of ['169.254.169.254', '169.254.170.2', '169.254.0.23', '100.100.100.200', 'fd00:ec2::254']) {
    await assert.rejects(resolveAuthorizedHost({
      url: 'https://metadata-alias.example/health',
      allowedUrls: ['https://metadata-alias.example/health'],
      allowPrivateNetwork: true
    }, {
      lookupHost: async () => [{ address, family: address.includes(':') ? 6 : 4 }]
    }), /云元数据/)
  }

  await assert.rejects(resolveAuthorizedHost({
    url: 'https://ordinary.example/health',
    allowedUrls: ['https://ordinary.example/health'],
    allowPrivateNetwork: true
  }, {
    lookupHost: async () => [{ address: '::ffff:169.254.170.2', family: 6 }]
  }), /云元数据/)

  await assert.rejects(resolveAuthorizedHost({
    url: 'http://metadata.google.internal./health',
    allowedUrls: ['http://metadata.google.internal./health'],
    allowPrivateNetwork: true
  }), /明确授权/)
})

test('an AbortSignal stops an in-flight local health request', async t => {
  let requestStarted
  const started = new Promise(resolve => { requestStarted = resolve })
  const { server, url } = await listen((_request, response) => {
    response.writeHead(200)
    response.flushHeaders()
    requestStarted()
  })
  t.after(() => new Promise(resolve => server.close(resolve)))
  const controller = new AbortController()
  const pending = diagnoseEndpoint({ url, allowedUrls: [url], allowPrivateNetwork: true, signal: controller.signal })
  await started
  controller.abort(new Error('test cancellation'))
  await assert.rejects(pending)
})
