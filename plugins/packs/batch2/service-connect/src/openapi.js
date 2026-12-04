const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete'])
const SCALAR_TYPES = new Set(['string', 'integer', 'number', 'boolean'])

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(message) {
  throw new Error(message)
}

function resolvePointer(document, value, trail = new Set()) {
  if (!object(value) || typeof value.$ref !== 'string') return value
  const ref = value.$ref
  if (!ref.startsWith('#/') || trail.has(ref)) fail('只支持无循环的 OpenAPI 文档内引用')
  const target = ref.slice(2).split('/').map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'))
    .reduce((current, key) => object(current) ? current[key] : undefined, document)
  if (!object(target)) fail('OpenAPI 引用目标不存在或不是对象：' + ref)
  const nextTrail = new Set(trail)
  nextTrail.add(ref)
  const resolved = resolvePointer(document, target, nextTrail)
  const siblings = Object.fromEntries(Object.entries(value).filter(([key]) => key !== '$ref'))
  return Object.keys(siblings).length ? { ...resolved, ...siblings } : resolved
}

function cleanSchema(document, raw, label) {
  const schema = resolvePointer(document, raw)
  if (!object(schema)) fail(label + ' 缺少 JSON Schema')
  confirmNoDroppedConstraints(schema, label)
  const types = Array.isArray(schema.type) ? schema.type : [schema.type]
  if (types.length !== 1 || !SCALAR_TYPES.has(types[0])) fail(label + ' 只支持 string、integer、number、boolean 标量')
  const result = { type: types[0] }
  if (Array.isArray(schema.enum)) {
    if (!schema.enum.length || schema.enum.some(item => !['string', 'number', 'boolean'].includes(typeof item)))
      fail(label + ' 的 enum 必须包含基本值')
    result.enum = schema.enum
  }
  if (typeof schema.description === 'string') result.description = schema.description.slice(0, 240)
  if (types[0] === 'string') {
    for (const key of ['minLength', 'maxLength']) if (Number.isInteger(schema[key]) && schema[key] >= 0) result[key] = schema[key]
    if (typeof schema.pattern === 'string') {
      if (schema.pattern.length > 160) fail(label + ' pattern 过长')
      try { new RegExp(schema.pattern) } catch { fail(label + ' pattern 无效') }
      result.pattern = schema.pattern
    }
  }
  if (['integer', 'number'].includes(types[0])) {
    for (const key of ['minimum', 'maximum']) if (typeof schema[key] === 'number' && Number.isFinite(schema[key])) result[key] = schema[key]
  }
  return result
}

function fieldName(prefix, original) {
  const slug = String(original).normalize('NFKD').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'value'
  return (prefix + '_' + slug).slice(0, 64)
}

function addField(properties, required, proposed, schema, isRequired) {
  let name = proposed
  let suffix = 2
  while (Object.hasOwn(properties, name)) name = proposed.slice(0, 60) + '_' + suffix++
  properties[name] = schema
  if (isRequired) required.push(name)
  return name
}

function selectedOperation(document, operationId) {
  if (typeof operationId !== 'string' || !operationId.trim()) fail('必须指定 operationId')
  const matches = []
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    if (!object(item)) continue
    for (const [method, operation] of Object.entries(item)) {
      if (METHODS.has(method.toLowerCase()) && object(operation) && operation.operationId === operationId)
        matches.push({ path, method: method.toLowerCase(), operation, pathItem: item })
    }
  }
  if (matches.length !== 1) fail(matches.length ? 'operationId 不唯一' : '找不到指定 operationId')
  return matches[0]
}

function checkedBaseUrl(document, supplied) {
  let value = supplied
  if (!value) {
    const server = document.servers?.[0]?.url
    if (typeof server === 'string' && /^https:\/\//i.test(server) && !server.includes('{')) value = server
  }
  if (typeof value !== 'string' || value.length > 1000) fail('必须提供固定 HTTPS baseUrl')
  let url
  try { url = new URL(value) } catch { fail('baseUrl 不是有效 URL') }
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      (url.port && url.port !== '443') || !host.includes('.') || host === 'localhost' ||
      host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') ||
      /^[0-9.]+$/.test(host) || host.includes(':'))
    fail('baseUrl 仅允许无凭据、无查询、无片段的 HTTPS 公网域名；私网服务请通过已授权 MCP 配置')
  url.pathname = url.pathname.replace(/\/$/, '')
  return url.href.replace(/\/$/, '')
}

function confirmNoDroppedConstraints(schema, label) {
  for (const keyword of ['$ref', 'allOf', 'oneOf', 'anyOf', 'not', 'if', 'then', 'else', 'const', 'nullable', 'default', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'format']) {
    if (Object.hasOwn(schema, keyword)) fail(label + ' 包含当前转换器不支持的约束 ' + keyword)
  }
}

function parametersFor(document, pathItem, operation) {
  const combined = new Map()
  for (const raw of [...(pathItem.parameters ?? []), ...(operation.parameters ?? [])]) {
    const param = resolvePointer(document, raw)
    if (!object(param) || typeof param.name !== 'string' || !['path', 'query'].includes(param.in))
      fail('仅支持 path 和 query 参数；header/cookie 参数需使用已有 MCP 或宿主适配')
    combined.set(param.in + '\0' + param.name, param)
  }
  return [...combined.values()]
}

function bodySchema(document, operation) {
  if (!operation.requestBody) return null
  const requestBody = resolvePointer(document, operation.requestBody)
  const schema = resolvePointer(document, requestBody?.content?.['application/json']?.schema)
  if (!object(schema) || schema.type !== 'object' || !object(schema.properties))
    fail('仅支持 application/json 且为内联或文档内引用的 object 请求体')
  confirmNoDroppedConstraints(schema, '请求体')
  const supportedBodyFields = new Set(['type', 'properties', 'required', 'additionalProperties', 'title', 'description',
    'deprecated', 'readOnly', 'writeOnly', 'example', 'examples', '$comment'])
  const unsupportedBodyField = Object.keys(schema).find(key => !supportedBodyFields.has(key))
  if (unsupportedBodyField) fail('请求体包含当前转换器不支持的顶层字段 ' + unsupportedBodyField)
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean')
    fail('请求体 additionalProperties 仅支持 boolean，不能转换额外字段 schema')
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some(name => typeof name !== 'string')))
    fail('请求体 required 必须是字段名称数组')
  if (Object.keys(schema.properties).length > 20) fail('请求体字段超过宿主 20 项上限')
  if (Array.isArray(schema.required) && schema.required.some(name => !Object.hasOwn(schema.properties, name)))
    fail('请求体 required 引用了 properties 中未定义的字段')
  const properties = {}
  const required = []
  const fields = Object.create(null)
  for (const [original, raw] of Object.entries(schema.properties)) {
    const name = addField(properties, required, fieldName('body', original), cleanSchema(document, raw, '请求体字段 ' + original),
      Array.isArray(schema.required) && schema.required.includes(original))
    fields[original] = name
  }
  return { properties, required, fields }
}

function authSettings(document, operation, requestedKeyEnv) {
  const security = operation.security ?? document.security ?? []
  if (!Array.isArray(security) || security.length === 0) return requestedKeyEnv ? { keyEnv: checkKeyEnv(requestedKeyEnv) } : {}
  if (security.length !== 1 || !object(security[0]) || Object.keys(security[0]).length !== 1)
    fail('只支持单一 HTTP Bearer 认证方案；复合/可选认证请使用官方 MCP')
  const [schemeName] = Object.keys(security[0])
  const scheme = document.components?.securitySchemes?.[schemeName]
  if (!object(scheme) || scheme.type !== 'http' || String(scheme.scheme).toLowerCase() !== 'bearer')
    fail('当前声明式 HTTP 宿主只支持 Bearer 环境变量认证；此 API 的认证方式需由官方 MCP 提供')
  if (!requestedKeyEnv) fail('此 operation 需要 Bearer 认证；请指定宿主支持的 keyEnv 环境变量名，不要传入密钥值')
  return { keyEnv: checkKeyEnv(requestedKeyEnv) }
}

function checkKeyEnv(value) {
  if (typeof value !== 'string' || !/^MAOQIU_PLUGIN_KEY_[A-Z0-9_]{1,80}$/.test(value))
    fail('keyEnv 只能是 MAOQIU_PLUGIN_KEY_* 环境变量名，不能填写密钥值')
  return value
}

export function generateHttpTool({ spec, operationId, baseUrl, name, keyEnv, outputPath } = {}) {
  if (!object(spec)) fail('spec 必须是 JSON OpenAPI 对象')
  let serialized
  try { serialized = JSON.stringify(spec) } catch { fail('spec 不是有效的 JSON 数据') }
  if (serialized.length > 256_000) fail('OpenAPI JSON 超过 256 KiB 上限')
  if (!/^3\.(?:0|1)\./.test(String(spec.openapi ?? ''))) fail('只支持 OpenAPI 3.0.x 和 3.1.x JSON 描述')
  if (!object(spec.paths)) fail('OpenAPI paths 必须是对象')

  const selected = selectedOperation(spec, operationId)
  const endpoint = checkedBaseUrl({ servers: selected.operation.servers ?? selected.pathItem.servers ?? spec.servers }, baseUrl)
  const safeName = name ?? fieldName('', operationId).replace(/^_+/, '')
  if (typeof safeName !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(safeName)) fail('name 须匹配 [a-z][a-z0-9_]{0,31}')
  const path = selected.path
  if (!path.startsWith('/') || path.length > 200 || path.includes('?') || path.includes('#')) fail('operation path 格式不受支持')
  if (path !== '/' && path.split('/').slice(1).some(segment => !/^(?:[\w.~-]+|\{[^{}]+\})$/.test(segment)))
    fail('path 只支持固定路径段或完整段参数')

  const properties = {}
  const required = []
  const query = Object.create(null)
  const pathParamNames = new Set()
  const pathFields = Object.create(null)
  for (const param of parametersFor(spec, selected.pathItem, selected.operation)) {
    if (typeof param.name !== 'string' || !param.name || param.name.length > 100) fail('参数名称无效')
    const style = param.style ?? (param.in === 'path' ? 'simple' : 'form')
    const explode = param.explode ?? (style === 'form')
    if (param.in === 'query' && (style !== 'form' || explode !== true)) fail('只支持 form/explode query 参数')
    if (param.in === 'path' && style !== 'simple') fail('只支持 simple path 参数')
    const rawField = cleanSchema(spec, param.schema, '参数 ' + param.name)
    const prefix = param.in === 'path' ? 'path' : 'query'
    const field = addField(properties, required, fieldName(prefix, param.name), rawField, param.in === 'path' || param.required === true)
    if (param.in === 'query') query[param.name] = field
    else {
      pathParamNames.add(param.name)
      pathFields[param.name] = field
    }
  }

  const templates = [...path.matchAll(/\{([^{}]+)\}/g)].map(match => match[1])
  const withoutTemplates = path.replace(/\{[^{}]+\}/g, 'parameter')
  if (!/^[\w.~/-]+$/.test(withoutTemplates) || /%|\/\.\.?($|\/)/.test(path)) fail('path 含宿主不支持的编码或特殊路径段')
  if (templates.some(param => !pathParamNames.has(param)) || [...pathParamNames].some(param => !templates.includes(param)))
    fail('path 模板参数与 OpenAPI required path 参数不匹配')

  const mappedPath = path.replace(/\{([^{}]+)\}/g, (_match, param) => '{' + pathFields[param] + '}')

  const request = bodySchema(spec, selected.operation)
  if (Object.keys(query).length > 20) fail('query 参数超过宿主 20 项上限')
  if (request) {
    if (selected.method === 'get') fail('宿主声明式 API 不支持 GET 请求体')
    for (const [original, field] of Object.entries(request.fields)) {
      let unique = field
      let suffix = 2
      while (Object.hasOwn(properties, unique)) unique = field.slice(0, 60) + '_' + suffix++
      properties[unique] = request.properties[field]
      if (request.required.includes(field)) required.push(unique)
      request.fields[original] = unique
    }
  }

  const parameters = { type: 'object', properties, additionalProperties: false }
  if (required.length) parameters.required = [...new Set(required)]
  const httpTool = {
    name: safeName,
    description: String(selected.operation.summary || selected.operation.description || operationId).trim().slice(0, 400) || operationId,
    parameters,
    endpoint,
    method: selected.method.toUpperCase(),
    ...(mappedPath !== '/' ? { path: mappedPath } : {}),
    ...(Object.keys(query).length ? { query: Object.fromEntries(Object.entries(query)) } : {}),
    ...(request ? { body: Object.fromEntries(Object.entries(request.fields)) } : {}),
    ...(outputPath === undefined ? {} : { outputPath: checkOutputPath(outputPath) }),
    ...authSettings(spec, selected.operation, keyEnv),
    timeoutMs: 9000,
    maxBytes: 262144
  }

  return {
    kind: 'httpToolDraft',
    operationId,
    source: 'OpenAPI 3 JSON supplied in this request',
    httpTool,
    review: [
      '将此对象加入插件清单的 httpTools 前，核对服务域名、方法、参数和响应字段。',
      '宿主会对 POST/PUT/PATCH/DELETE 请求逐次要求确认；网络授权仍由宿主执行。',
      '该转换器不访问 API、不读取文件、不检验 DNS/TLS，也不获取或输出凭据。'
    ],
    unsupported: ['分页、重试/退避、请求头映射、OAuth 刷新、复杂/嵌套请求体、响应 schema 校验需使用官方 MCP 或后续宿主适配。']
  }
}

function checkOutputPath(value) {
  if (!Array.isArray(value) || value.length > 8 || value.some(part => typeof part !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(part)))
    fail('outputPath 只支持最多 8 层简单 JSON 对象字段')
  return value
}
