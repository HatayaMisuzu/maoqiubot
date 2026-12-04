import assert from 'node:assert/strict';
import {test} from 'node:test';
import * as plugin from '../index.mjs';
const h='a'.repeat(64), k='b'.repeat(64);
const ctx=()=>({signal:new AbortController().signal,maxResultBytes:7500});
const before=[{path:'same',size:1,sha256:h},{path:'change',size:1,sha256:h},{path:'remove',size:1,sha256:h}];
const after=[{path:'same',size:1,sha256:h},{path:'change',size:1,sha256:k},{path:'add',size:1,sha256:h}];
test('A inline manifest comparison and lifecycle release/re-activation',()=>{
 const tools=new Map();
 plugin.activate({registerTool(def){tools.set(def.name,def);return()=>tools.delete(def.name)}});
 assert.deepEqual(tools.get('compare_manifests').execute({before,after},ctx()).data,{added:['add'],removed:['remove'],changed:['change'],unchanged:1});
 assert.throws(()=>plugin.activate({}),/ALREADY_ACTIVE/);
 plugin.deactivate();assert.equal(tools.size,0);plugin.deactivate();
 plugin.activate({registerTool(def){tools.set(def.name,def);return()=>tools.delete(def.name)}});plugin.deactivate();assert.equal(tools.size,0);
});
test('A cancellation invalid data duplicate and output bounds',()=>{
 const signal=AbortSignal.abort();
 assert.throws(()=>plugin.compareManifests({before,after},{signal,maxResultBytes:7500}),{name:'AbortError'});
 assert.throws(()=>plugin.compareManifests({before:[...before,before[0]],after},ctx()),/MANIFEST_DUPLICATE/);
 assert.throws(()=>plugin.compareManifests({before:[{path:'x',size:-1,sha256:h}],after},ctx()),/MANIFEST_INVALID/);
 assert.throws(()=>plugin.compareManifests({before,after},{...ctx(),maxResultBytes:1}),/RESULT_TOO_LARGE/);
});
test('A connection test performs real pure computation',async()=>assert.equal((await plugin.test({}, {before,after},ctx().signal)).data.unchanged,1));
import {checkPython} from '../backend/check-dependency.mjs';
test('C dependency detection uses real interpreter and explicit missing message',()=>{
 assert.equal(checkPython(process.platform==='win32'?'python':'python3').supported,true);
 assert.throws(()=>checkPython('file-workbench-python-missing'),/DEPENDENCY_MISSING: Python >=3.12 required/);
});
