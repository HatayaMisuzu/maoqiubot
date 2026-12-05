export const pluginApiVersion=1
export const workbenchFeatures=['workboard','model-hub'] as const
export type WorkbenchFeature=typeof workbenchFeatures[number]
export type PluginCapability=
  |'tools'|'providers'|'skills'|'events'|'network.public'|'network.api'
  |'summarizers'|'embeddings'|'retrievers'|'condition_checkers'|'event_adapters'|'mcp.bridge'
export type PluginManifest={
  id:string; name:string; version:string; hostApi:typeof pluginApiVersion; description:string;
  entry?:string; skills?:string[]; requires?:string[]; capabilities:PluginCapability[];
  /** Optional release-reviewed backend. Old hosts reject this explicitly. */
  controlledBackend?:boolean;
  hostFeature?:WorkbenchFeature;
  configSchema?:object; httpTools?:DeclarativeTool[];
}
export type BackgroundWebAuth={
  enabled:boolean
  sourceKind:'schedule'|'goal'
  sourceId:string
  topic:string
  allowedDomains?:readonly string[]
  seedUrls?:readonly string[]
}
export type ToolContext={
  actor:'user'|'work_bot'|'system'|'subbot'
  executorId?:string
  threadId:string; messageId:string; projectId:string|null; taskId?:string; runId?:string
  requestText?:string; signal:AbortSignal; maxResultBytes:number
  authorizedDestinations:readonly string[]
  backgroundWebAuth?:BackgroundWebAuth
}
export type ToolDefinition={
  name:string; description:string; parameters:object; risk:'read'|'confirm';
  network?:'network.public'|'network.api';
  execute(args:Record<string,unknown>,ctx:ToolContext):unknown|Promise<unknown>
}
export type ToolReference={id:string;url:string;title:string;retrievedAt:string}
export type ToolResult={summary?:string;data?:unknown;references?:ToolReference[];attachments?:string[];error?:{code:string;message:string}}
export type SkillResource={path:string}
export type PluginEvent={
  type:'tool.finished'|'task.communication'|'task.delivery';
  threadId:string; messageId:string; projectId:string|null; name?:string; ok?:boolean
}
export type PluginProvider={
  id:string; name:string;
  generate(input:{instruction:string; context:string; signal?:AbortSignal}):Promise<string>
}
export type PluginSummarizer={
  id:string; name:string;
  summarize(input:{threadId:string; projectId:string|null; messages:{id:string;role:string;kind:string;createdAt:string;text:string}[]; signal?:AbortSignal}):Promise<Record<string,unknown>>
}
export type PluginEmbeddingProvider={
  id:string; name:string; model:string; version?:string;
  embed(input:{texts:string[]; signal?:AbortSignal}):Promise<number[][]>
}
export type PluginRetriever={
  id:string; name:string;
  retrieve(input:{query:string; threadId:string; projectId:string|null; limit:number; signal?:AbortSignal}):Promise<{kind:'message'|'segment'; id:string; score?:number}[]>
}
export type PluginConditionChecker={
  id:string; name:string; description?:string;
  check(input:{args:Record<string,unknown>; projectId:string|null; threadId:string; signal?:AbortSignal}):Promise<{matched:boolean; summary:string; evidence?:unknown; digest?:string}>
}
export type PluginEmittedEvent={
  type:string; eventId:string; projectId?:string|null; taskId?:string|null; summary?:string; data?:Record<string,unknown>
}
export type PluginEventAdapter={
  id:string; name:string; eventTypes:string[];
  start?(emit:(event:PluginEmittedEvent)=>void):void|Promise<void>;
  stop?():void|Promise<void>;
}
export type Disposable=()=>void
export type PluginContext={
  readonly config:Readonly<Record<string,unknown>>
  readonly dataDir:string
  registerTool(tool:ToolDefinition):Disposable
  registerProvider(provider:PluginProvider):Disposable
  registerSkill(skill:SkillResource):Disposable
  on(type:PluginEvent['type'],handler:(event:PluginEvent)=>void|Promise<void>):Disposable
  registerSummarizer?(summarizer:PluginSummarizer):Disposable
  registerEmbeddingProvider?(provider:PluginEmbeddingProvider):Disposable
  registerRetriever?(retriever:PluginRetriever):Disposable
  registerConditionChecker?(checker:PluginConditionChecker):Disposable
  registerEventAdapter?(adapter:PluginEventAdapter):Disposable
}
export type PluginModule={activate(ctx:PluginContext):void|Promise<void>;deactivate?():void|Promise<void>;
  test?(config:Readonly<Record<string,unknown>>,input:Record<string,unknown>,signal:AbortSignal):Promise<unknown>}

export type DeclarativeTool={
  name:string; description:string; parameters:object;
  endpoint:string; method:'GET'|'POST'|'PUT'|'PATCH'|'DELETE'; privateLan?:boolean;
  path?:string; query?:Record<string,string>; body?:Record<string,string>; outputPath?:string[];
  keyEnv?:string; timeoutMs?:number; maxBytes?:number;
}
