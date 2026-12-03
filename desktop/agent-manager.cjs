const { createHash } = require('node:crypto')
const { readdirSync, statSync } = require('node:fs')
const { join } = require('node:path')
const { DatabaseSync } = require('node:sqlite')

/**
 * Native Agent Model Management compatibility layer.
 * External Agent (Codex / DSH / Hermes) provider & model management is now built natively
 * into Maoqiu (`server/agent-models/` and `web-demo/agent-management.js`).
 * This module retains read-only legacy `cc-switch.db` discovery for migration and historical
 * DSH usage log inspection without spawning any standalone `agent-manager.exe` binary or
 * stopping the local connector.
 */
function createAgentManager({ userData }) {
  const stateDir = join(userData, 'agent-manager')

  function scope(value) {
    return createHash('sha256')
      .update(JSON.stringify(value.map(path => (process.platform === 'win32' ? path.toLowerCase() : path))))
      .digest('hex')
  }

  function dshScope(home) {
    return join(stateDir, scope([home]))
  }

  function dshDatabases(home) {
    try {
      const directory = dshScope(home)
      return readdirSync(directory, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name))
        .map(entry => join(directory, entry.name, 'cc-switch.db'))
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
  }

  function codexProviders(homes) {
    if (!homes?.DSH_HOME || !homes?.CODEX_HOME || !homes?.HERMES_HOME) return []
    const dbPath = join(dshScope(homes.DSH_HOME), scope([homes.CODEX_HOME, homes.HERMES_HOME]), 'cc-switch.db')
    if (!statSync(dbPath, { throwIfNoEntry: false })?.isFile()) return []
    let db
    try {
      db = new DatabaseSync(dbPath, { open: true, readOnly: true })
      const rows = db.prepare(`SELECT id, name, category, is_current
        FROM providers
        WHERE app_type = 'codex'
        ORDER BY is_current DESC, rowid ASC`).all()
      return rows.map(row => ({
        id: String(row.id),
        name: String(row.name),
        category: row.category == null ? null : String(row.category),
        isCurrent: Boolean(row.is_current)
      }))
    } catch {
      return []
    } finally {
      try { db?.close() } catch {}
    }
  }

  function legacyRoots() {
    return [stateDir]
  }

  function status() {
    return { available: true, active: false, native: true }
  }

  async function open() {
    return {
      available: true,
      active: false,
      native: true,
      message: '外接 Agent 模型与供应商已原生集成在小毛球「Agent 设置」中，无需启动外部管理窗口。'
    }
  }

  function setTheme() {}

  async function stop() {}

  return { status, open, setTheme, stop, dshDatabases, codexProviders, legacyRoots }
}

module.exports = { createAgentManager }
