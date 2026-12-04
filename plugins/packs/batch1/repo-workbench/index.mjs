let unregister;
export function summarizeDiff(patch, signal) {
  signal?.throwIfAborted();
  if (typeof patch !== 'string' || Buffer.byteLength(patch) > 262144) throw Error('INVALID_DIFF: 最多 256 KiB');
  const files = [];
  let current;
  let inHunk = false;
  for (const line of patch.split('\n')) {
    signal?.throwIfAborted();
    if (line.startsWith('diff --git ')) {
      current = { header: line.slice(0, 500), additions: 0, deletions: 0, binary: false };
      files.push(current);
      inHunk = false;
    } else if (current && (line.startsWith('Binary files ') || line === 'GIT binary patch')) {
      current.binary = true;
      inHunk = false;
    } else if (current && line.startsWith('@@ ')) {
      inHunk = true;
    } else if (current && inHunk) {
      if (line.startsWith('+')) current.additions++;
      if (line.startsWith('-')) current.deletions++;
    }
  }
  return { fileCount: files.length, additions: files.reduce((s, f) => s + f.additions, 0), deletions: files.reduce((s, f) => s + f.deletions, 0), files };
}
export function activate(ctx) {
  deactivate();
  unregister = ctx.registerTool({ name: 'diff_summary', description: '统计用户提供的 unified Git diff；不读取本地仓库或调用 Git。',
    parameters: { type: 'object', properties: { patch: { type: 'string', maxLength: 262144 } }, required: ['patch'], additionalProperties: false }, risk: 'read',
    execute(args, call) {
      const result = { data: summarizeDiff(args.patch, call.signal) };
      if (Buffer.byteLength(JSON.stringify(result)) > call.maxResultBytes) throw Error('RESULT_LIMIT');
      return result;
    }
  });
}
export function deactivate() { unregister?.(); unregister = undefined; }
export async function test(_config, input, signal) { return summarizeDiff(input.patch ?? '', signal); }
