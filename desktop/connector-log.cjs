const { appendFileSync, mkdirSync, renameSync, rmSync, statSync } = require('node:fs')
const { dirname, join } = require('node:path')
const { redactSensitiveText } = require('../server/runtime-diagnostics.ts')

/** @param {string} dataDir */
function createConnectorLog(
  dataDir,
  { file = join(dataDir, 'diagnostics', 'connector.log'), maxBytes = 1024 * 1024, nodeToken = '' } = {}
) {
  const dir = dirname(file)
  const maxLine = 16 * 1024
  let pending = ''
  let inPrivateKey = false

  function writeLine(line) {
    if (!line || line.length > maxLine) return
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(line)) inPrivateKey = true
    if (inPrivateKey) {
      if (/-----END [A-Z0-9 ]*PRIVATE KEY-----/.test(line)) inPrivateKey = false
      return
    }
    if (nodeToken) line = line.replaceAll(nodeToken, '[REDACTED]')
    line = line.replace(
      /\b((?:[A-Z0-9]+[_-])*(?:TOKEN|API[_-]?KEY|PASSWORD|SECRET|CREDENTIAL)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi,
      '$1[REDACTED]'
    )
    const entry = `${new Date().toISOString()} ${redactSensitiveText(line, 4000)}\n`
    const bytes = Buffer.byteLength(entry)
    if (bytes > maxBytes) return
    try {
      mkdirSync(dir, { recursive: true })
      if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) + bytes > maxBytes) {
        rmSync(file + '.1', { force: true })
        renameSync(file, file + '.1')
      }
      appendFileSync(file, entry, { mode: 0o600 })
    } catch {
      // Diagnostics must not interfere with connector lifecycle.
    }
  }

  return {
    /** @param {string} chunk */
    write(chunk) {
      const lines = chunk.split('\n')
      for (const [index, line] of lines.entries()) {
        // Keep an over-limit marker and discard the entire line at its boundary.
        if (pending.length <= maxLine) pending += line.slice(0, maxLine + 1 - pending.length)
        if (index === lines.length - 1) break
        writeLine(pending.replace(/\r$/, ''))
        pending = ''
      }
    },
    end() {
      writeLine(pending)
      pending = ''
    }
  }
}

module.exports = { createConnectorLog }
