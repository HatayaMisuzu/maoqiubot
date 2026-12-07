import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fail, id } from '../db/primitives.ts'

const defaultPersona='你叫小毛球。用中文自然交流，语气温和直接。能简洁说明时优先简洁，需要做选择时说清依据与不确定性。'
const limit=4000
const personaCache=new Map<string,{mtimeMs:number;ctimeMs:number;size:number;text:string}>()

export function persona(dir:string){
  const path=resolve(dir,'persona.md')
  try{
    const {mtimeMs,ctimeMs,size}=statSync(path)
    const cached=personaCache.get(path)
    if(cached&&cached.mtimeMs===mtimeMs&&cached.ctimeMs===ctimeMs&&cached.size===size){
      return cached.text?{text:cached.text,source:'custom' as const}:{text:defaultPersona,source:'default' as const}
    }
    const text=readFileSync(path,'utf8').trim().slice(0,limit)
    personaCache.delete(path)
    if(personaCache.size>=64)personaCache.delete(personaCache.keys().next().value!)
    personaCache.set(path,{mtimeMs,ctimeMs,size,text})
    if(text)return {text,source:'custom' as const}
  }catch(e){
    personaCache.delete(path)
    if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e
  }
  return {text:defaultPersona,source:'default' as const}
}

export function savePersona(dir:string,b:any){
  const path=resolve(dir,'persona.md')
  if(b.reset===true){rmSync(path,{force:true});personaCache.delete(path);return persona(dir)}
  if(typeof b.text!=='string'||!b.text.trim()||b.text.length>limit)fail('人格文本须为 1 至 4000 字符')
  const temp=join(dir,'.persona-'+id())
  try{
    writeFileSync(temp,b.text.trim()+'\n',{mode:0o600,flag:'wx'})
    renameSync(temp,path)
    personaCache.delete(path)
  }finally{rmSync(temp,{force:true})}
  return persona(dir)
}
