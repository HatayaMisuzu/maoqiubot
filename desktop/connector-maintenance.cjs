const { existsSync } = require('node:fs')
const { DatabaseSync } = require('node:sqlite')
const { localConnectorStatePath, previewCodexProviderSwitch, probeCodexScope, switchCodexProviderMode } = require('./connector-settings.cjs')

/**
 * @template [T=void]
 * @param {any} lifecycle
 * @param {{ restart?: boolean; keepPaused?: boolean }} [options]
 * @param {() => T | Promise<T>} [operation]
 * @returns {Promise<{ result: T; startError?: Error }>}
 */
async function maintainConnector(lifecycle, { restart = false, keepPaused = false } = {}, operation = /** @type {any} */ (() => {})) {
  const previousPause = lifecycle.pause(true)
  let stopping = false
  let result
  try {
    lifecycle.assertIdle(restart)
    stopping = true
    await lifecycle.stop()
    if (!restart) lifecycle.assertIdle(false)
    result = await operation()
  } catch (error) {
    if (!stopping || error.connectorStillServing) {
      lifecycle.pause(previousPause)
      throw error
    }
    if (lifecycle.running()) {
      lifecycle.resumeAfterExit()
      throw error
    }
    try { lifecycle.resume() }
    catch (recovery) {
      throw Error(error.message + '。连接器恢复失败：' + recovery.message, { cause: error })
    }
    throw error
  }
  if (keepPaused) return { result }
  try {
    lifecycle.resume()
    return { result }
  } catch (startError) {
    return { result, startError }
  }
}

function localConnectorBusy(db, settings, restart) {
  const active = db.prepare(`SELECT 1 FROM runs r JOIN instances i ON r.instanceId=i.id
    WHERE i.nodeId='local' AND (
      r.status IN ('running','waiting_input','cancelling')
      OR (?=0 AND r.status IN ('queued','uncertain'))
      OR (r.status='queued' AND EXISTS(SELECT 1 FROM commands c WHERE c.runId=r.id AND c.status IN ('sent','received')))
      OR (?=0 AND EXISTS(SELECT 1 FROM commands c WHERE c.runId=r.id AND c.status IN ('sent','received','uncertain')))
    ) LIMIT 1`).get(Number(restart), Number(restart))
  if (active || restart) return Boolean(active)
  const filename = localConnectorStatePath(settings)
  if (!existsSync(filename)) return false
  const connectorDb = new DatabaseSync(filename, { readOnly: true })
  try {
    const table = connectorDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='commands'").get()
    return !!table && !!connectorDb.prepare("SELECT 1 FROM commands WHERE status IN ('received','uncertain') LIMIT 1").get()
  } finally {
    connectorDb.close()
  }
}

function codexProviderSettings({ db, settings, lifecycle, view, onStartError }) {
  const identityChanges = new Set()

  function identityChanged(instanceId, registration) {
    const instance = registration.instances.find(item => item.id === instanceId)
    return identityChanges.has(instanceId) || Boolean(instance?.error?.startsWith('原生账号、供应商或 profile 已变化'))
  }

  async function apply(value) {
    const config = settings()
    let preview = previewCodexProviderSwitch(config, db, value)
    const changed = identityChanged(preview.instanceId, view().connectorRegistration)
    const registered = db.prepare("SELECT runtimeScopeId FROM instances WHERE id=? AND nodeId='local' AND adapterKey='codex'").get(preview.instanceId)
    const verifyIdentity = preview.noChange && (preview.previousMode === 'native' || changed) && registered?.runtimeScopeId
    const verifyTarget = !preview.noChange && preview.boundThreads > 0
    function probeTarget() {
      const scope = probeCodexScope(config, preview.instanceId, preview.codexProviderMode)
      return verifyIdentity ? scope : scope.catch(() => undefined)
    }
    if (verifyIdentity || verifyTarget) preview = previewCodexProviderSwitch(config, db, value, await probeTarget())
    if (preview.noChange) {
      identityChanges.delete(preview.instanceId)
      return { ...preview, applied: false, requiresConfirmation: false, view: view() }
    }
    if (verifyIdentity) identityChanges.add(preview.instanceId)
    if ((preview.boundThreads || value.confirmationToken) && value.confirmationToken !== preview.confirmationToken) {
      return { ...preview, applied: false, requiresConfirmation: true, view: view() }
    }
    const { result, startError } = await maintainConnector(lifecycle, {}, async () => {
      const confirmedScope = verifyIdentity || verifyTarget ? await probeTarget() : undefined
      lifecycle.assertIdle(false)
      return switchCodexProviderMode(settings(), db, { ...value, confirmationToken: preview.confirmationToken }, confirmedScope)
    })
    if (result.applied) identityChanges.delete(preview.instanceId)
    if (startError) onStartError(startError)
    return { ...result, view: view() }
  }

  return { apply, identityChanged }
}

module.exports = { codexProviderSettings, localConnectorBusy, maintainConnector }
