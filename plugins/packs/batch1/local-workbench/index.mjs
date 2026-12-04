import os from 'node:os';

let unregister;
export function systemSummary(signal) {
  signal?.throwIfAborted();
  const cpus = os.cpus();
  return {
    platform: os.platform(), arch: os.arch(), release: os.release(),
    cpu: { model: cpus[0]?.model ?? 'unavailable', logicalCores: cpus.length },
    memory: { totalBytes: os.totalmem(), freeBytes: os.freemem() },
    uptimeSeconds: Math.floor(os.uptime())
  };
}
export function activate(ctx) {
  deactivate();
  unregister = ctx.registerTool({
    name: 'system_summary', description: '只读系统、CPU、内存摘要；不读取用户名、主机名、目录、进程或网络配置。',
    parameters: { type: 'object', properties: {}, additionalProperties: false }, risk: 'read',
    execute(_args, call) {
      const result = { data: systemSummary(call.signal) };
      if (Buffer.byteLength(JSON.stringify(result)) > call.maxResultBytes) throw Error('RESULT_LIMIT: 系统摘要超过结果额度');
      return result;
    }
  });
}
export function deactivate() { unregister?.(); unregister = undefined; }
export async function test(_config, _input, signal) { return systemSummary(signal); }
