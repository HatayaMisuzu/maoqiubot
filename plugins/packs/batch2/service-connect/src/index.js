import { generateHttpTool } from './openapi.js'

export function activate(ctx) {
  ctx.registerTool({
    name: 'openapi_operation_to_http_tool',
    description: '把用户提供的 OpenAPI 3 JSON 中一个简单 operation 转成可审查的 Maoqiu httpTools 草稿。只做本地转换，不访问描述文件或 API。',
    risk: 'read',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['spec', 'operationId'],
      properties: {
        spec: { type: 'object', additionalProperties: true },
        operationId: { type: 'string', minLength: 1, maxLength: 160 },
        baseUrl: { type: 'string', minLength: 1, maxLength: 1000 },
        name: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,31}$' },
        keyEnv: { type: 'string', pattern: '^MAOQIU_PLUGIN_KEY_[A-Z0-9_]{1,80}$' },
        outputPath: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 80 } }
      }
    },
    execute(args, ctx) {
      ctx.signal.throwIfAborted()
      const result = generateHttpTool(args)
      if (new TextEncoder().encode(JSON.stringify(result)).byteLength > (ctx.maxResultBytes ?? 7500))
        throw new Error('生成的 operation 草稿超过宿主工具结果限制；请缩小输入 schema 后重试')
      return result
    }
  })
}

export function deactivate() {}
