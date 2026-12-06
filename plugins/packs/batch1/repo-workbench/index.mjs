let unregister;
export function summarizeDiff(patch, signal) {
  signal?.throwIfAborted();
  if (typeof patch !== 'string' || Buffer.byteLength(patch) > 262144) throw Error('INVALID_DIFF: 最多 256 KiB');
  const files = [];
  let current;
  let oldLines = 0;
  let newLines = 0;
  for (const line of patch.split('\n')) {
    signal?.throwIfAborted();
    if (line.startsWith('diff --git ')) {
      current = { header: line.slice(0, 500), additions: 0, deletions: 0, binary: false };
      files.push(current);
      oldLines = newLines = 0;
    } else if (current && (line.startsWith('Binary files ') || line === 'GIT binary patch')) {
      current.binary = true;
      oldLines = newLines = 0;
    } else if (current && line.startsWith('@@ ')) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      oldLines = hunk ? Number(hunk[1] ?? 1) : 0;
      newLines = hunk ? Number(hunk[2] ?? 1) : 0;
    } else if (current && (oldLines || newLines)) {
      if (line[0] === '+' && newLines > 0) {
        current.additions++;
        newLines--;
      } else if (line[0] === '-' && oldLines > 0) {
        current.deletions++;
        oldLines--;
      } else if (line[0] === ' ' && oldLines > 0 && newLines > 0) {
        oldLines--;
        newLines--;
      } else if (!line.startsWith('\\ ')) {
        oldLines = newLines = 0;
      }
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
