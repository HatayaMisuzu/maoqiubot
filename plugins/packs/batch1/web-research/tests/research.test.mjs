import test from 'node:test';
import assert from 'node:assert/strict';
import {queryPlan,sourceTable} from '../src/research.mjs';
import {activate,deactivate} from '../index.mjs';
test('query filters and per-domain queries',()=>{
  const r=queryPlan({terms:['trial results'],domains:['EXAMPLE.ORG','example.com'],exclude:['sponsored'],filetype:'pdf',after:'2024-01-01',before:'2025-01-01'});
  assert.equal(r.queries.length,2);assert.match(r.queries[0],/site:example.org/);assert.match(r.queries[0],/-"sponsored"/);
  assert.throws(()=>queryPlan({terms:['x'],domains:['https://bad']}),/domain/);
  assert.throws(()=>queryPlan({terms:['x'],after:'2025-02-30'}),/date/);
});
test('dedup retains query meaning and real provenance',()=>{
  const source=url=>({url,title:'Original',retrievedAt:'2026-12-04T12:00:00Z',tags:['primary']});
  const r=sourceTable({sources:[source('https://example.org/a?b=2&utm_source=x&a=1#p'),source('https://example.org/a?a=1&b=2'),source('https://example.org/a?a=2&b=2')]});
  assert.equal(r.sources.length,2);assert.equal(r.sources[0].provenance.length,2);assert.equal(r.duplicates.length,1);assert.equal(r.verified,false);
  for(const url of ['file:///etc/passwd','javascript:alert(1)','https://user:pass@example.org'])assert.throws(()=>sourceTable({sources:[source(url)]}));
  assert.throws(()=>sourceTable({sources:[{...source('https://example.org'),retrievedAt:'2026-02-31T05:00:00Z'}]}),/calendar/);
  assert.throws(()=>sourceTable({sources:[{...source('https://example.org'),retrievedAt:'2026-12-04T24:00:00Z'}]}));
});
test('cancellation, byte limit, deactivate and repeat activation',async()=>{
  const c=new AbortController();c.abort();assert.throws(()=>queryPlan({terms:['x']},c.signal));
  const tools=new Map();const ctx={registerTool(t){assert(!tools.has(t.name));tools.set(t.name,t);return()=>tools.delete(t.name)}};
  activate(ctx);assert.equal(tools.size,2);activate(ctx);assert.equal(tools.size,2);
  assert.throws(()=>tools.get('source_table').execute({sources:[]},{signal:new AbortController().signal,maxResultBytes:1}),/RESULT_LIMIT/);
  deactivate();assert.equal(tools.size,0);deactivate();
});
test('activation rolls back earlier registrations if a later registration fails',()=>{
  const tools=new Map();let registrations=0;
  const ctx={registerTool(t){
    if(++registrations===2)throw Error('simulated host registry failure');
    tools.set(t.name,t);return()=>tools.delete(t.name);
  }};
  assert.throws(()=>activate(ctx),/registry failure/);
  assert.equal(tools.size,0);
  deactivate();
});
