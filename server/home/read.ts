import type { DatabaseSync } from 'node:sqlite'
import { owner } from '../db/primitives.ts'
import { homeApi } from './index.ts'

export function homeRead(db:DatabaseSync,dir:string,path:string,projectId:string|null=null,query='') {
  const principal=projectId?{id:'',owner:false,projects:[projectId]}:owner
  return homeApi(db,{method:'GET',path,body:{},query:new URLSearchParams(query),principal,dataDir:dir}) as any
}
