import { hubResearchForTask, recordHubResearchEvidence } from '../../workbench/evidence-research.ts'
import { define, type Tool } from './shared.ts'

export const modelEvidenceTools: Tool[] = [
  define(
    'model_hub_record_evidence',
    '仅在当前已授权的模型能力研究任务中归档实际读取的来源。先调用网页搜索和读取，再提交 capability、kind(official/independent/community)、url、quote(精确原文)、conditions、conclusion、result 和 confidence。宿主核对本次运行读取回执、准确模型版本和原始发布日期。没有日期保持未知；公开资料不等于本渠道实测。',
    {
      capability: 'string',
      kind: 'string',
      url: 'string',
      quote: 'string',
      conditions: 'string',
      conclusion: 'string',
      result: 'string',
      confidence: 'string',
      publishedAt: 'string'
    },
    ['capability', 'kind', 'url', 'quote', 'conditions', 'conclusion'],
    { allowed: c => hubResearchForTask(c) !== null, execute: recordHubResearchEvidence }
  )
]
