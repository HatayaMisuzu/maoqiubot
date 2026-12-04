import test from 'node:test';import assert from 'node:assert/strict';
import {chartSpec,activate,deactivate,test as pluginTest} from '../index.mjs';
test('real Vega-Lite spec uses inline fields only',()=>{
  const result=chartSpec({values:[{label:'a',value:2,ignored:'no'}],x:'label',y:'value'});
  assert.deepEqual(result.data.values,[{label:'a',value:2}]);assert.equal(result.encoding.y.type,'quantitative');
  assert.throws(()=>chartSpec({values:[{label:'a',value:NaN}],x:'label',y:'value'}));
  assert.throws(()=>chartSpec({values:[{a:1,b:2}],x:'a.b',y:'b'}));
});
test('cancel, result cap and resource disposal',()=>{
  const abort=new AbortController();abort.abort();assert.throws(()=>chartSpec({values:[],x:'x',y:'y'},abort.signal));
  const tools=new Map();const ctx={registerTool(tool){assert(!tools.has(tool.name));tools.set(tool.name,tool);return()=>tools.delete(tool.name)}};
  activate(ctx);activate(ctx);assert.equal(tools.size,1);
  assert.throws(()=>tools.get('chart_spec').execute({values:[{x:'a',y:1}],x:'x',y:'y'},{signal:new AbortController().signal,maxResultBytes:1}),/RESULT_LIMIT/);
  deactivate();assert.equal(tools.size,0);deactivate();
});
test('plugin runtime test uses the caller-provided chart fields',async()=>{
  const result=await pluginTest({}, {values:[{category:'a',metric:4}],x:'category',y:'metric',mark:'point'},new AbortController().signal);
  assert.deepEqual(result.data.data.values,[{category:'a',metric:4}]);
  assert.equal(result.data.encoding.x.field,'category');assert.equal(result.data.encoding.y.field,'metric');assert.equal(result.data.mark,'point');
});
