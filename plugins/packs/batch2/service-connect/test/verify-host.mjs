import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { generateHttpTool } from '../src/openapi.js'

const hostSource = resolve(process.argv[2] ?? '')
if (!process.argv[2]) throw new Error('Provide the read-only Maoqiu source root as argument')
const { pluginHost } = await import(pathToFileURL(join(hostSource, 'server/plugins/host.ts')).href)
const { declarativeTool } = await import(pathToFileURL(join(hostSource, 'server/plugins/api-tool.ts')).href)
const { tree, writeTree } = await import(pathToFileURL(join(hostSource, 'server/plugins/files.ts')).href)
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const files = tree(packageRoot)
const scratch = join(packageRoot, '.work')
await mkdir(scratch, { recursive: true })
const data = await mkdtemp(join(scratch, 'host-'))
const source = join(data, 'source')
writeTree(source, files)
let host
const signal = new AbortController().signal
const args = {
  spec: {
    openapi: '3.1.0',
    paths: {
      '/health': {
        get: { operationId: 'health', summary: 'Service health', responses: { '200': { description: 'ok' } } }
      }
    }
  },
  operationId: 'health',
  baseUrl: 'https://api.example.org'
}
try {
  host = pluginHost(data)
  await host.ready
  const stage = await host.manage({ action: 'stage', path: source }, signal)
  assert.equal(stage.id, 'service-connect')
  const validation = await host.manage({ action: 'validate', id: stage.id }, signal)
  assert.deepEqual(validation.checks, ['plugin.json', 'JSON Schema', 'JavaScript / TypeScript 语法', 'SKILL.md'])
  await host.manage({ action: 'activate', id: stage.id, digest: stage.digest, trustCode: true }, signal)
  assert.equal(host.list().plugins.find(plugin => plugin.id === stage.id).loaded, true)
  assert.equal(host.skills().filter(skill => skill.id === 'service-connect/service-connect').length, 1)
  const tool = host.tools.get('service_connect__openapi_operation_to_http_tool')
  assert.ok(tool)
  const result = await tool.execute({
    actor: 'user',
    thread: { id: 'test-thread', projectId: null },
    current: { id: 'test-message', text: 'convert supplied OpenAPI JSON' },
    signal
  }, args)
  assert.equal(result.httpTool.method, 'GET')
  declarativeTool(result.httpTool)
  declarativeTool(generateHttpTool(args).httpTool)

  await host.manage({ action: 'disable', id: stage.id }, signal)
  assert.equal(host.tools.has('service_connect__openapi_operation_to_http_tool'), false)
  await host.manage({ action: 'activate', id: stage.id, digest: stage.digest, trustCode: true }, signal)
  await host.close()
  host = pluginHost(data)
  await host.ready
  assert.equal(host.list().plugins.find(plugin => plugin.id === stage.id).loaded, true)
  const again = await host.manage({ action: 'stage', path: source }, signal)
  assert.equal(again.digest, stage.digest)
  await host.manage({ action: 'activate', id: again.id, digest: again.digest, trustCode: true }, signal)
  assert.equal([...host.tools.keys()].filter(name => name === 'service_connect__openapi_operation_to_http_tool').length, 1)
  await host.manage({ action: 'uninstall', id: again.id }, signal)
  assert.equal(host.list().plugins.some(plugin => plugin.id === again.id), false)
  console.log('PASS actual host stage/validate/activate/call/disable/restart/reimport/uninstall; generated httpTools validated')
} finally {
  await host?.close()
  await rm(data, { recursive: true, force: true })
  await rm(scratch, { recursive: true, force: true })
}
