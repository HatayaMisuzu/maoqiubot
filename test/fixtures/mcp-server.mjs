import { Server } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { setTimeout as delay } from 'node:timers/promises'

export function fixtureMcpServer(observe=()=>{}){
  const mcp=new Server({name:'maoqiu-protocol-fixture',version:'1.0.0'},{capabilities:{tools:{}}})
  mcp.setRequestHandler('tools/list',({params})=>params?.cursor==='remaining'?{tools:[{
    name:'fixture_fail',description:'Report an upstream tool error',inputSchema:{type:'object',additionalProperties:false}
  }]}:{nextCursor:'remaining',tools:[{
    name:'fixture_echo',description:'Echo a fixture string from the actual service process',inputSchema:{type:'object',
      properties:{text:{type:'string'},delayMs:{type:'integer',minimum:0,maximum:3000}},required:['text'],additionalProperties:false}
  }]})
  mcp.setRequestHandler('tools/call',async({params},context)=>{
    observe(params)
    if(params.name==='fixture_fail')return {isError:true,content:[{type:'text',text:'upstream fixture failure'}]}
    if(params.arguments?.delayMs)await delay(params.arguments.delayMs,undefined,{signal:context.signal})
    return {content:[{type:'text',text:String(params.arguments?.text)}],structuredContent:{pid:process.pid}}
  })
  return mcp
}

if(process.argv[2]==='stdio-fixture')await fixtureMcpServer().connect(new StdioServerTransport())
