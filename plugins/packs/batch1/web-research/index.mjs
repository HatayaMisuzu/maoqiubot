import {queryPlan, sourceTable} from './src/research.mjs';
const str = {type:'string', minLength:1, maxLength:120};
const definitions = [
  {name:'query_plan', description:'仅从输入生成候选检索式，不联网；需核对实际搜索提供商的操作符支持。', parameters:{type:'object',additionalProperties:false,required:['terms'],properties:{terms:{type:'array',minItems:1,maxItems:8,items:str},domains:{type:'array',maxItems:6,items:str},exclude:{type:'array',maxItems:8,items:str},filetype:{enum:['pdf','html','txt']},after:{type:'string'},before:{type:'string'}}}, run:queryPlan},
  {name:'source_table', description:'整理调用者已采集的来源元数据，去除追踪参数并保留去重来源记录；不读取网页。', parameters:{type:'object',additionalProperties:false,required:['sources'],properties:{sources:{type:'array',maxItems:12,items:{type:'object',additionalProperties:false,required:['url','title','retrievedAt'],properties:{url:{type:'string',maxLength:2000},title:{type:'string',minLength:1,maxLength:200},retrievedAt:{type:'string',maxLength:50},tags:{type:'array',maxItems:8,items:{type:'string',maxLength:40}}}}}}}, run:sourceTable}
];
let disposers = [];
export function activate(ctx) {
  deactivate();
  try {
    for (const {run,...tool} of definitions) disposers.push(ctx.registerTool({...tool,risk:'read',execute(args,c){
      c.signal.throwIfAborted();
      const result = run(args,c.signal);
      if (Buffer.byteLength(JSON.stringify(result)) > c.maxResultBytes) throw Error('RESULT_LIMIT: reduce the number or length of records');
      return {data:result};
    }}));
  } catch (error) {
    deactivate();
    throw error;
  }
}
export function deactivate(){for(const dispose of disposers.splice(0).reverse())dispose();}
export async function test(_config,input,signal){return {data:queryPlan({terms:input.terms??['research']},signal)};}
