import { managedReport } from '../../contracts/managed-report.ts'
import type { Run } from '../types.ts'

// A completed item or an ACP flush remains the authoritative source of the full text.
// During a long operation, forward only complete report lines. The host deduplicates
// these against item completion, native history recovery and reconnect replays.
const buffered = new WeakMap<Run, Map<string, string>>()
export function reportChunk(run: Run, delta: string, itemId = '') {
  if (!run.command?.payload?.communication?.managed || typeof delta !== 'string') return
  let items = buffered.get(run)
  if (!items) buffered.set(run, items = new Map())
  const lines = ((items.get(itemId) ?? '') + delta).split('\n')
  const tail = lines.pop()!
  if (items.size < 64 || items.has(itemId)) items.set(itemId, tail.length <= 8000 ? tail : '…')
  // Store reserves itemId for the complete native item. Marking a partial report
  // with it would swallow all later text and recovery of that item.
  for (const line of lines) if (managedReport(line)) run.emit('message', { text: line })
}

export function endReportChunk(run: Run, itemId = '') {
  const items = buffered.get(run)
  const tail = items?.get(itemId)
  items?.delete(itemId)
  return tail
}

export function finishReportChunks(run: Run, nativeItems: unknown) {
  const pending = buffered.get(run)
  if (!pending?.size) return
  // A reconnect may deliver turn/completed without item/completed.
  for (const [itemId, tail] of pending) {
    const item = Array.isArray(nativeItems) && nativeItems.find(i => i?.id === itemId && i.type === 'agentMessage')
    const text = item?.text || tail
    if (text && text !== '…') run.emit('message', { text, itemId })
  }
  buffered.delete(run)
}
