import { checkCandidate } from './lib/compatibility.mjs'
import { searchGithubRepositories, searchMcpRegistry } from './lib/discovery.mjs'

const candidateSchema = {
  type: 'object',
  required: ['candidate'],
  properties: { candidate: { type: 'object' } },
  additionalProperties: false
}

const searchSchema = {
  type: 'object',
  required: ['query'],
  properties: {
    query: { type: 'string', minLength: 2, maxLength: 160 },
    limit: { type: 'integer', minimum: 1, maximum: 10 }
  },
  additionalProperties: false
}

export function createTools() {
  return [
    {
      name: 'candidate_check',
      description: '检查调用者提供的扩展元数据与 Maoqiu SDK v1 的兼容线索；不会下载、执行或安装候选代码。',
      parameters: candidateSchema,
      risk: 'read',
      execute: args => checkCandidate(args.candidate)
    },
    {
      name: 'mcp_registry_search',
      description: '只读搜索公开 MCP Registry。请求固定官方 Registry 地址；不连接候选服务。',
      parameters: searchSchema,
      risk: 'read',
      network: 'network.public',
      execute: (args, ctx) => searchMcpRegistry(args.query, { limit: args.limit, signal: ctx.signal })
    },
    {
      name: 'github_repository_search',
      description: '只读搜索 GitHub 公开仓库名称和描述。请求固定 GitHub API 地址；不克隆或执行仓库内容。',
      parameters: searchSchema,
      risk: 'read',
      network: 'network.public',
      execute: (args, ctx) => searchGithubRepositories(args.query, { limit: args.limit, signal: ctx.signal })
    }
  ]
}

let disposers = []

export async function activate(ctx) {
  if (disposers.length) throw new Error('extension-hub is already active')
  const pendingDisposers = []
  try {
    for (const tool of createTools()) pendingDisposers.push(ctx.registerTool(tool))
    disposers = pendingDisposers
  } catch (error) {
    for (const dispose of pendingDisposers.reverse()) dispose()
    throw error
  }
}

export async function deactivate() {
  for (const dispose of disposers.reverse()) dispose()
  disposers = []
}

export async function test(_config, input, signal) {
  if (input?.action === 'candidate_check') return checkCandidate(input.candidate)
  if (input?.action === 'mcp_registry_search') return searchMcpRegistry(input.query, { limit: input.limit, signal })
  if (input?.action === 'github_repository_search') return searchGithubRepositories(input.query, { limit: input.limit, signal })
  return { availableActions: ['candidate_check', 'mcp_registry_search', 'github_repository_search'] }
}
