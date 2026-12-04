export function chartSpec({values,x,y,mark='bar'},signal){
  signal?.throwIfAborted();
  if(!Array.isArray(values)||!values.length||values.length>100)throw Error('values must contain 1..100 rows');
  if(!['bar','line','point'].includes(mark)||typeof x!=='string'||typeof y!=='string'||x===y||x.length>80||y.length>80||/[.\[\]\\]/.test(x+y))throw Error('Unsupported chart fields or mark');
  const data=values.map(row=>{
    signal?.throwIfAborted();
    if(!Object.hasOwn(row,x)||!Object.hasOwn(row,y)||!['string','number'].includes(typeof row[x])||typeof row[y]!=='number'||!Number.isFinite(row[y])||typeof row[x]==='number'&&!Number.isFinite(row[x]))throw Error('Each row needs a scalar x and a finite numeric y');
    if(String(row[x]).length>200)throw Error('Category too long');
    if(typeof row[x]!==typeof values[0][x])throw Error('Every x value must use the same type: string or number');
    return {[x]:row[x],[y]:row[y]};
  });
  return {$schema:'https://vega.github.io/schema/vega-lite/v6.json',data:{values:data},mark,encoding:{x:{field:x,type:typeof data[0][x]==='number'?'quantitative':'nominal'},y:{field:y,type:'quantitative'}}};
}
let dispose;
export function activate(ctx){
  deactivate();
  dispose=ctx.registerTool({name:'chart_spec',description:'从少量内联数据生成 Vega-Lite 6 图表声明；不读取文件、不联网、不渲染。',risk:'read',parameters:{type:'object',additionalProperties:false,required:['values','x','y'],properties:{values:{type:'array',minItems:1,maxItems:100,items:{type:'object'}},x:{type:'string',minLength:1,maxLength:80},y:{type:'string',minLength:1,maxLength:80},mark:{enum:['bar','line','point']}}},execute(args,c){const spec=chartSpec(args,c.signal);if(Buffer.byteLength(JSON.stringify(spec))>c.maxResultBytes)throw Error('RESULT_LIMIT: reduce inline data');return {data:spec};}});
}
export function deactivate(){dispose?.();dispose=undefined;}
export async function test(_config,input,signal){return {data:chartSpec({values:input.values??[{label:'sample',value:1}],x:input.x??'label',y:input.y??'value',mark:input.mark},signal)};}
