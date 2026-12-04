import { watch, lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

function inside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function safeFileState(path) {
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('watched target is no longer a regular file')
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
  } catch (error) {
    if (error?.code === 'ENOENT') return 'missing'
    throw error
  }
}

/**
 * Watch one explicitly selected file under an explicitly selected root.
 * The source never reads file contents and emits no path or contents.
 * @param {string} file
 * @param {{root:string}} options
 */
export function watchFileSource(file, { root }) {
  if (typeof file !== 'string' || typeof root !== 'string') throw new TypeError('file and root are required')
  const canonicalRoot = realpathSync(root)
  const requested = resolve(file)
  if (!inside(canonicalRoot, requested)) throw new Error('file is outside the authorized root')
  const canonicalFile = realpathSync(requested)
  if (!inside(canonicalRoot, canonicalFile)) throw new Error('file resolves outside the authorized root')
  if (safeFileState(canonicalFile) === 'missing') throw new Error('file must exist when the watch is created')
  const directory = dirname(canonicalFile)
  const filename = basename(canonicalFile)
  const identity = createHash('sha256').update(canonicalFile).digest('hex')

  return {
    identity,
    start(emit, signal) {
      if (signal?.aborted) throw signal.reason ?? new Error('watch cancelled')
      let previous = safeFileState(canonicalFile)
      let closed = false
      const watcher = watch(directory, (_kind, changedName) => {
        if (closed || signal?.aborted) return
        if (changedName !== null && changedName !== undefined && String(changedName) !== filename) return
        let next
        try {
          const currentPath = realpathSync(canonicalFile)
          if (!inside(canonicalRoot, currentPath) || currentPath !== canonicalFile) return
          next = safeFileState(canonicalFile)
        } catch (error) {
          if (error?.code === 'ENOENT') next = 'missing'
          else return
        }
        if (next === previous) return
        previous = next
        const eventId = randomUUID()
        emit({ eventId, summary: next === 'missing' ? 'A watched file was removed.' : 'A watched file changed.' })
      })
      const stop = () => {
        if (closed) return
        closed = true
        watcher.close()
        signal?.removeEventListener('abort', stop)
      }
      signal?.addEventListener('abort', stop, { once: true })
      watcher.on('error', stop)
      return stop
    }
  }
}
