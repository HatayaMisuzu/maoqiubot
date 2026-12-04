// SDK v1 entry: inline manifests only. No filesystem, network or subprocess imports.
const item = {type:'object', additionalProperties:false, required:['path','size','sha256'], properties:{path:{type:'string',minLength:1,maxLength:220},size:{type:'integer',minimum:0},sha256:{type:'string',pattern:'^[a-f0-9]{64}$'}}};
export const parameters = {type:'object', additionalProperties:false,required:['before','after'],properties:{before:{type:'array',maxItems:500,items:item},after:{type:'array',maxItems:500,items:item}}};
export function compareManifests(args, ctx) {
  ctx.signal.throwIfAborted();
  const read = rows => {
    if (!Array.isArray(rows) || rows.length > 500) throw Error('MANIFEST_INVALID: maximum 500 entries');
    const map = new Map();
    for (const row of rows) {
      ctx.signal.throwIfAborted();
      if (!row || typeof row.path !== 'string' || !row.path || row.path.length > 220 || !Number.isSafeInteger(row.size) || row.size < 0 || !/^[a-f0-9]{64}$/.test(row.sha256)) throw Error('MANIFEST_INVALID');
      if (map.has(row.path)) throw Error('MANIFEST_DUPLICATE: '+row.path);
      map.set(row.path, row);
    }
    return map;
  };
  const before = read(args.before), after = read(args.after);
  const added = [], removed = [], changed = [];
  for (const [path, row] of after) {
    if (!before.has(path)) added.push(path);
    else if (before.get(path).sha256 !== row.sha256 || before.get(path).size !== row.size) changed.push(path);
  }
  for (const path of before.keys()) if (!after.has(path)) removed.push(path);
  const result = {added:added.sort(),removed:removed.sort(),changed:changed.sort(),unchanged:after.size-added.length-changed.length};
  if (new TextEncoder().encode(JSON.stringify(result)).length > ctx.maxResultBytes) throw Error('RESULT_TOO_LARGE: provide smaller manifests');
  return {data:result};
}
let dispose;
export function activate(ctx) {
  if (dispose) throw Error('ALREADY_ACTIVE');
  dispose = ctx.registerTool({name:'compare_manifests',description:'只比较传入的 SHA-256 文件清单；不读取本机路径。返回新增、移除和内容变化。',risk:'read',parameters,execute:compareManifests});
}
export function deactivate() { dispose?.(); dispose = undefined; }
export async function test(_config, input, signal) {return compareManifests(input,{signal,maxResultBytes:7500});}
