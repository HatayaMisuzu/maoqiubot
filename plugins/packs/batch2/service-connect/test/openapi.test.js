import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { activate } from '../src/index.js'
import { generateHttpTool } from '../src/openapi.js'

const spec = {
  openapi: '3.1.0',
  info: { title: 'Inventory', version: '1.0' },
  paths: {
    '/v1/items/{item-id}': {
      parameters: [{ name: 'item-id', in: 'path', required: true, schema: { type: 'string' } }],
      get: {
        operationId: 'getItem',
        summary: 'Read an inventory item',
        parameters: [{ name: 'expand', in: 'query', required: false, schema: { type: 'boolean' } }],
        responses: { '200': { description: 'ok' } }
      }
    },
    '/v1/items': {
      post: {
        operationId: 'createItem',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { label: { type: 'string', maxLength: 50 }, count: { type: 'integer', minimum: 0 } },
                required: ['label']
              }
            }
          }
        },
        responses: { '201': { description: 'created' } }
      }
    }
  }
}

test('converts a supplied read operation into a fixed, scalar httpTools draft', () => {
  const result = generateHttpTool({ spec, operationId: 'getItem', baseUrl: 'https://api.example.org', outputPath: ['data', 'item'] })
  assert.equal(result.kind, 'httpToolDraft')
  assert.deepEqual(result.httpTool, {
    name: 'get_item',
    description: 'Read an inventory item',
    parameters: {
      type: 'object',
      properties: {
        path_item_id: { type: 'string' },
        query_expand: { type: 'boolean' }
      },
      additionalProperties: false,
      required: ['path_item_id']
    },
    endpoint: 'https://api.example.org',
    method: 'GET',
    path: '/v1/items/{path_item_id}',
    query: { expand: 'query_expand' },
    outputPath: ['data', 'item'],
    timeoutMs: 9000,
    maxBytes: 262144
  })
})

test('maps JSON body fields and requires owner-provided bearer environment variable names', () => {
  const protectedSpec = {
    ...spec,
    components: { securitySchemes: { token: { type: 'http', scheme: 'bearer' } } },
    paths: { '/v1/items': { post: { ...spec.paths['/v1/items'].post, security: [{ token: [] }] } } }
  }
  assert.throws(() => generateHttpTool({ spec: protectedSpec, operationId: 'createItem', baseUrl: 'https://api.example.org' }), /指定宿主支持的 keyEnv/)
  const result = generateHttpTool({
    spec: protectedSpec,
    operationId: 'createItem',
    baseUrl: 'https://api.example.org/v1',
    keyEnv: 'MAOQIU_PLUGIN_KEY_INVENTORY'
  })
  assert.equal(result.httpTool.method, 'POST')
  assert.equal(result.httpTool.endpoint, 'https://api.example.org/v1')
  assert.deepEqual(result.httpTool.body, { label: 'body_label', count: 'body_count' })
  assert.deepEqual(result.httpTool.parameters.required, ['body_label'])
  assert.equal(result.httpTool.keyEnv, 'MAOQIU_PLUGIN_KEY_INVENTORY')
  assert.equal(JSON.stringify(result).includes('secret'), false)
})

test('rejects unsupported auth, non-HTTPS endpoints, external refs, and complex query parameters', () => {
  assert.throws(() => generateHttpTool({ spec, operationId: 'getItem', baseUrl: 'http://api.example.org' }), /HTTPS 公网域名/)
  assert.throws(() => generateHttpTool({ spec, operationId: 'getItem', baseUrl: 'https://127.0.0.1' }), /HTTPS 公网域名/)
  const withHeader = structuredClone(spec)
  withHeader.paths['/v1/items/{item-id}'].get.parameters.push({ name: 'x-key', in: 'header', schema: { type: 'string' } })
  assert.throws(() => generateHttpTool({ spec: withHeader, operationId: 'getItem', baseUrl: 'https://api.example.org' }), /header\/cookie/)
  const withArray = structuredClone(spec)
  withArray.paths['/v1/items/{item-id}'].get.parameters.push({ name: 'tags', in: 'query', schema: { type: 'array', items: { type: 'string' } } })
  assert.throws(() => generateHttpTool({ spec: withArray, operationId: 'getItem', baseUrl: 'https://api.example.org' }), /标量/)
  const withExternalRef = structuredClone(spec)
  withExternalRef.paths['/v1/items/{item-id}'].get.parameters[0] = { $ref: 'https://example.org/parameters.json#/id' }
  assert.throws(() => generateHttpTool({ spec: withExternalRef, operationId: 'getItem', baseUrl: 'https://api.example.org' }), /文档内引用/)
})

test('SDK converter remains local; reviewed host backend declares its separate API capability', async () => {
  const tools = []
  await activate({
    registerTool(tool) { tools.push(tool); return () => tools.splice(tools.indexOf(tool), 1) }
  })
  assert.equal(tools.length, 1)
  const manifest = JSON.parse(await readFile(new URL('../plugin.json', import.meta.url), 'utf8'))
  assert.deepEqual(manifest.skills, ['skills/service-connect'])
  assert.equal(manifest.controlledBackend, true)
  assert.ok(manifest.capabilities.includes('network.api'))
  assert.equal(tools[0].network, undefined)
  assert.equal(tools[0].risk, 'read')
  const result = await tools[0].execute({ spec, operationId: 'getItem', baseUrl: 'https://api.example.org' }, { signal: new AbortController().signal })
  assert.equal(result.httpTool.name, 'get_item')
})

test('rejects request body composition and unsupported top-level constraints instead of dropping requirements', () => {
  const composed = structuredClone(spec)
  const body = composed.paths['/v1/items'].post.requestBody.content['application/json'].schema
  body.allOf = [{ required: ['count'] }]
  assert.throws(() => generateHttpTool({ spec: composed, operationId: 'createItem', baseUrl: 'https://api.example.org' }), /allOf/)
  delete body.allOf
  body.minProperties = 2
  assert.throws(() => generateHttpTool({ spec: composed, operationId: 'createItem', baseUrl: 'https://api.example.org' }), /minProperties/)
  delete body.minProperties
  body.additionalProperties = { type: 'string' }
  assert.throws(() => generateHttpTool({ spec: composed, operationId: 'createItem', baseUrl: 'https://api.example.org' }), /additionalProperties/)
  delete body.additionalProperties
  body.required = ['absent']
  assert.throws(() => generateHttpTool({ spec: composed, operationId: 'createItem', baseUrl: 'https://api.example.org' }), /required.*未定义/)
})

test('uses OpenAPI operation server, path server, document server precedence and an explicit base URL override', () => {
  const scoped = structuredClone(spec)
  scoped.servers = [{ url: 'https://document.example.org' }]
  const itemPath = scoped.paths['/v1/items/{item-id}']
  itemPath.servers = [{ url: 'https://path.example.org' }]
  itemPath.get.servers = [{ url: 'https://operation.example.org' }]
  const convert = baseUrl => generateHttpTool({ spec: scoped, operationId: 'getItem', ...(baseUrl ? { baseUrl } : {}) }).httpTool.endpoint
  assert.equal(convert(), 'https://operation.example.org')
  assert.equal(convert('https://explicit.example.org'), 'https://explicit.example.org')
  delete itemPath.get.servers
  assert.equal(convert(), 'https://path.example.org')
  delete itemPath.servers
  assert.equal(convert(), 'https://document.example.org')
  itemPath.get.servers = [{ url: 'http://127.0.0.1' }]
  assert.throws(() => convert(), /HTTPS/)
})
