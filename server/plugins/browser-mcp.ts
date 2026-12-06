import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { createRequire } from 'node:module'
import { connect, isIP, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { InMemoryTransport } from '@modelcontextprotocol/client'
import { createConnection } from '@playwright/mcp'
import type { LaunchOptions } from 'playwright'
import { fail } from '../db/primitives.ts'
import { addressAllowed, checkedAddresses, networkUrl } from './http.ts'

type BrowserContext=Awaited<ReturnType<NonNullable<Parameters<typeof createConnection>[1]>>>
type Browser=NonNullable<ReturnType<BrowserContext['browser']>>
const {chromium}=createRequire(import.meta.resolve('@playwright/mcp'))('playwright') as {
  chromium:{
    executablePath():string
    launch(options:LaunchOptions):Promise<Browser>
    launchPersistentContext(userDataDir:string,options:LaunchOptions&Record<string,unknown>):Promise<BrowserContext>
  }
}
const prefix='maoqiu-browser-'
export const browserVersion='0.0.86'

export type PersistentBrowserOptions={
  profileDir:string
  downloadDir?:string
}

function isPidAlive(pid:number){
  if(!Number.isSafeInteger(pid)||pid<=0)return false
  try{process.kill(pid,0);return true}catch(e:any){return e?.code==='EPERM'}
}

function acquireProfileLock(profileDir:string){
  mkdirSync(profileDir,{recursive:true,mode:0o700})
  const lockFile=join(profileDir,'.maoqiu-profile.lock')
  const writeLock=()=>writeFileSync(lockFile,JSON.stringify({pid:process.pid,at:new Date().toISOString()}),{flag:'wx',mode:0o600})
  try{writeLock()}catch(e:any){
    if(e?.code!=='EEXIST')throw e
    let ownerPid=0
    try{ownerPid=Number(JSON.parse(readFileSync(lockFile,'utf8')).pid)}catch{}
    if(ownerPid&&ownerPid!==process.pid&&isPidAlive(ownerPid)){
      fail(`持久化浏览器配置目录正被进程 PID ${ownerPid} 占用，请关闭另一会话或使用独立 profile`,409)
    }
    try{unlinkSync(lockFile)}catch{}
    try{writeLock()}catch{fail('持久化浏览器配置目录正在被占用，请稍后重试',409)}
  }
  return ()=>{try{unlinkSync(lockFile)}catch{}}
}

export async function resetPersistentBrowserProfile(profileDir:string,allowedBaseDir:string){
  const resolvedBase=resolve(allowedBaseDir),resolvedTarget=resolve(profileDir)
  if(!resolvedTarget.startsWith(resolvedBase+join('a','b').slice(1,2))||resolvedTarget===resolvedBase){
    fail('浏览器配置目录不在隔离目录范围内',403)
  }
  if(!existsSync(resolvedTarget))return {removed:false,profileDir:resolvedTarget}
  const lockFile=join(resolvedTarget,'.maoqiu-profile.lock')
  if(existsSync(lockFile)){
    let ownerPid=0
    try{ownerPid=Number(JSON.parse(readFileSync(lockFile,'utf8')).pid)}catch{}
    if(ownerPid&&isPidAlive(ownerPid))fail(`持久化浏览器配置正被进程 PID ${ownerPid} 使用，请先停用再清除`,409)
  }
  await rm(resolvedTarget,{recursive:true,force:true,maxRetries:3})
  return {removed:true,profileDir:resolvedTarget}
}

export const browserTools=new Set([
  'browser_navigate','browser_snapshot','browser_click','browser_type','browser_fill_form','browser_press_key',
  'browser_tabs','browser_take_screenshot'
])
export const browserWrites=new Set(['browser_click','browser_type','browser_fill_form'])

export function browserLaunchOptions(): Pick<LaunchOptions,'channel'|'executablePath'> {
  const executablePath=chromium.executablePath()
  if(existsSync(executablePath))return {executablePath}
  if(process.platform==='win32'){
    const roots=[process.env['ProgramFiles(x86)'],process.env.ProgramFiles,process.env.LOCALAPPDATA]
    if(roots.some(root=>root&&existsSync(join(root,'Microsoft','Edge','Application','msedge.exe'))))return {channel:'msedge'}
  }
  fail('未找到 Chromium 或 Microsoft Edge，请先安装浏览器依赖',409)
}

export function browserOrigin(value:string,testOrigin?:string){
  const url=URL.parse(value)
  if(!url||url.username||url.password||url.pathname!=='/'||url.search||url.hash)fail('请填写完整的浏览器站点来源')
  if(url.origin===testOrigin)return url.origin
  const safe=networkUrl(url.href,'api'),host=safe.hostname.replace(/^\[|\]$/g,'')
  if(isIP(host)&&!addressAllowed(host,'api'))fail('浏览器站点超出公网范围',403)
  return safe.origin
}

export function checkBrowserArgs(name:string,args:Record<string,unknown>,origins:ReadonlySet<string>){
  if(name==='browser_navigate'||name==='browser_tabs'&&args.url!==undefined){
    const url=typeof args.url==='string'?URL.parse(args.url):null
    if(!url||url.username||url.password||!origins.has(url.origin)||!['https:','http:'].includes(url.protocol)||url.href.length>2000)
      fail('浏览器导航只能访问授权站点',403)
  }
  if(name==='browser_press_key'&&!['PageUp','PageDown','Home','End','ArrowUp','ArrowDown'].includes(String(args.key)))
    fail('此工具只允许滚动按键',403)
  if(name==='browser_type'&&(args.submit===true||args.slowly===true))fail('填写与提交需分别操作',403)
  if(('filename' in args)||('filePath' in args)||args.fullPage===true)fail('浏览器输出使用工作台附件',403)
  if(name==='browser_take_screenshot'&&args.type!=null&&args.type!=='png')fail('此工具支持 PNG 截图')
  if(name==='browser_tabs'&&(!['list','new','close','select'].includes(String(args.action))||args.isolatedContext!==undefined))
    fail('未知的标签操作')
}

/** Terminate at this local proxy. Pin the validated address on each tunnel, including redirects. */
async function browserProxy(origins:ReadonlySet<string>,testOrigin?:string){
  const sockets=new Set<Socket>()
  function track(socket:Socket){
    sockets.add(socket)
    socket.on('error',()=>socket.destroy()).once('close',()=>sockets.delete(socket))
    return socket
  }
  const server=createServer((req,res)=>{
    const url=URL.parse(req.url??'')
    // Only the explicitly injected local HTTP test site can use plain HTTP.
    if(!url||!testOrigin||url.origin!==testOrigin||url.protocol!=='http:'||!origins.has(url.origin)||url.username||url.password){
      res.writeHead(403).end();return
    }
    const upstream=request(url,{method:req.method,headers:{...req.headers,host:url.host,connection:'close'},timeout:10000},response=>{
      res.writeHead(response.statusCode??502,response.headers)
      response.pipe(res)
    })
    upstream.on('socket',track).on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end()})
      .on('timeout',()=>upstream.destroy())
    req.on('aborted',()=>upstream.destroy())
    req.pipe(upstream)
  })
  server.on('connection',track)
  server.on('connect',(req,incoming,head)=>{
    const client=incoming as Socket
    const target=URL.parse('https://'+(req.url??''))
    const reject=()=>client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    if(!target||target.username||target.password||target.pathname!=='/'||target.search||target.hash||!origins.has(target.origin)){
      reject();return
    }
    void checkedAddresses(networkUrl(target.href,'api'),'api').then(addresses=>{
      if(client.destroyed)return
      const destination=addresses.find(a=>a.family===4)??addresses[0]
      const upstream=track(connect({host:destination.address,family:destination.family,port:Number(target.port||443)}))
      client.once('close',()=>upstream.destroy())
      upstream.once('error',()=>client.destroy())
      upstream.once('close',()=>client.destroy())
      upstream.setTimeout(45_000,()=>upstream.destroy())
      upstream.once('connect',()=>{
        if(client.destroyed){upstream.destroy();return}
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if(head.length)upstream.write(head)
        client.pipe(upstream).pipe(client)
      })
    }).catch(reject)
  })
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
  const address=server.address()
  if(!address||typeof address==='string')fail('浏览器代理启动失败',502)
  return {url:`http://127.0.0.1:${address.port}`,async close(){
    for(const socket of sockets)socket.destroy()
    await new Promise<void>(resolve=>server.close(()=>resolve()))
  }}
}

export async function openBrowserMcp(origins:ReadonlySet<string>,writeOrigin?:string,testOrigin?:string,persistent?:PersistentBrowserOptions){
  const launch=browserLaunchOptions(),[transport,peer]=InMemoryTransport.createLinkedPair()
  const isPersistent=Boolean(persistent?.profileDir)
  const releaseLock=isPersistent?acquireProfileLock(persistent!.profileDir):null
  const profile=isPersistent?persistent!.profileDir:await mkdtemp(join(tmpdir(),prefix))
  const downloadsPath=persistent?.downloadDir?resolve(persistent.downloadDir):profile
  if(persistent?.downloadDir)mkdirSync(downloadsPath,{recursive:true,mode:0o700})
  let browser:Browser|undefined,persistentCtx:BrowserContext|undefined,context:Promise<BrowserContext>|undefined,closing=false,write=false
  let proxy:Awaited<ReturnType<typeof browserProxy>>|undefined
  async function attachGuards(opened:BrowserContext){
    await opened.routeWebSocket('**/*',route=>route.close())
    await opened.route('**/*',route=>{
      const req=route.request(),url=URL.parse(req.url())
      if(!url||!['http:','https:'].includes(url.protocol)||!origins.has(url.origin))return route.abort('blockedbyclient')
      if(!['GET','HEAD','OPTIONS'].includes(req.method())){
        if(!write||url.origin!==writeOrigin||!req.isNavigationRequest()||req.method()!=='POST')return route.abort('blockedbyclient')
        write=false
      }
      return route.continue()
    })
    return opened
  }
  async function startContext(){
    proxy=await browserProxy(origins,testOrigin)
    const env=Object.fromEntries(Object.entries(process.env).filter(([key,value])=>value!==undefined&&
      /^(?:PATH|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|LANG|DISPLAY|XAUTHORITY)$/i.test(key)))
    const commonArgs=[
      '--disable-quic','--dns-prefetch-disable','--disable-background-networking','--no-pings',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--force-webrtc-ip-handling-policy=disable_non_proxied_udp'
    ]
    if(isPersistent){
      persistentCtx=await chromium.launchPersistentContext(profile,{...launch,headless:true,chromiumSandbox:true,timeout:12_000,env,
        downloadsPath,acceptDownloads:Boolean(persistent?.downloadDir),serviceWorkers:'block',viewport:{width:1100,height:768},
        proxy:{server:proxy.url,bypass:'<-loopback>'},args:commonArgs})
      if(closing){await persistentCtx.close().catch(()=>{});throw Error('浏览器会话已关闭')}
      return attachGuards(persistentCtx)
    }
    browser=await chromium.launch({...launch,headless:true,chromiumSandbox:true,timeout:12_000,env,
      downloadsPath,proxy:{server:proxy.url,bypass:'<-loopback>'},args:commonArgs})
    if(closing)throw Error('浏览器会话已关闭')
    const opened=await browser.newContext({acceptDownloads:false,serviceWorkers:'block',viewport:{width:1100,height:768}})
    return attachGuards(opened)
  }
  const server=await createConnection({outputDir:downloadsPath,ignoreRoots:true,webmcp:false,capabilities:['core'],
    timeouts:{action:7000,navigation:12000}},()=>context??=(startContext()))
  try{await server.connect(peer as Parameters<typeof server.connect>[0])}
  catch(e){
    releaseLock?.()
    if(!isPersistent&&dirname(profile)===tmpdir())await rm(profile,{recursive:true,force:true}).catch(()=>{})
    throw e
  }
  return {transport,persistent:isPersistent,profileDir:profile,allowWrite(value:boolean){write=value},async close(){
    closing=true
    await server.close().catch(()=>{})
    await context?.catch(()=>{})
    await persistentCtx?.close().catch(()=>{})
    await browser?.close().catch(()=>{})
    await proxy?.close()
    releaseLock?.()
    if(!isPersistent&&dirname(profile)===tmpdir())await rm(profile,{recursive:true,force:true,maxRetries:2}).catch(()=>{})
  }}
}
