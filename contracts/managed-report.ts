// Only informational fields cross the native text boundary. The host binds every ID.
export function managedReport(line: string) {
  if (line.length > 8000 || !line.trimStart().startsWith('{')) return
  try {
    const value = JSON.parse(line)
    if (!['progress', 'notice', 'question', 'blocked', 'checkpoint', 'delivery'].includes(value.type) ||
        typeof value.summary !== 'string' || !value.summary.trim() || value.summary.length > 6000) return
    return {
      type: String(value.type), summary: value.summary.trim(),
      current: typeof value.current === 'string' ? value.current.slice(0, 1000) : undefined,
      needsDecision: value.needsDecision === true
    }
  } catch { return }
}
