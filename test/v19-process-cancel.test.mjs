import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { ProcessManager } from '../plugins/packs/batch1/local-workbench/src/process-manager.mjs'

async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), 'maoqiu-process-cancel-'))
  const manager = new ProcessManager({ roots: [root], recipes: {
    tree: { executable: process.execPath, cwd: root,
      args: ['-e', "const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log('child:'+child.pid);setInterval(()=>{},1000)"] },
    orphan: { executable: process.execPath, cwd: root,
      args: ['-e', "const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',detached:true});child.unref();console.log('child:'+child.pid);setInterval(()=>{},1000)"] }
  } })
  let failure
  try { await run(manager) } catch (error) { failure = error }
  try { await manager.close() } catch (error) { failure ??= error }
  await delay(100)
  try { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch (error) { failure ??= error }
  if (failure) throw failure
}

async function runningTree(manager, signal, recipeId = 'tree') {
  const job = await manager.start(recipeId, { signal })
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const match = /child:(\d+)/.exec(manager.tail(job.id).output)
    if (match) return { ...job, childPid: Number(match[1]) }
    await delay(10)
  }
  assert.fail('real diagnostic parent must start its child before cancellation')
}

async function waitForProcessExit(pid) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    try { process.kill(pid, 0) } catch (error) { if (error.code === 'ESRCH') return; throw error }
    await delay(10)
  }
  assert.fail(`process ${pid} did not exit`)
}

test('N03/N13: abort、显式cancel和close共享一次真实Windows进程树回收', { skip: process.platform !== 'win32' }, async t => fixture(async manager => {
  const controller = new AbortController()
  const job = await runningTree(manager, controller.signal)
  const original = childProcess.execFile
  let kills = 0
  let treeConfirmed = false
  const interception = t.mock.method(childProcess, 'execFile', function (...args) {
    if (args[0] === 'taskkill.exe') {
      kills++
      const callback = args.pop()
      return original.call(this, ...args, (...result) => setTimeout(() => {
        treeConfirmed = true
        callback(...result)
      }, 30))
    }
    return original.apply(this, args)
  })
  syncBuiltinESMExports()
  try {
    const done = manager.wait(job.id).then(receipt => {
      assert.equal(treeConfirmed, true, 'parent close alone must not confirm process-tree cleanup')
      return receipt
    })
    controller.abort()
    const explicit = manager.cancel(job.id, 'timeout')
    const closing = manager.close()
    const [receipt, sameReceipt] = await Promise.all([done, explicit, closing])
    assert.equal(kills, 1, 'concurrent cancellation must not race two taskkill commands')
    assert.equal(receipt.state, 'cancelled', 'the first cancellation reason remains authoritative')
    assert.equal(sameReceipt.state, 'cancelled')
    for (const pid of [job.pid, job.childPid]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  } finally { interception.mock.restore(); syncBuiltinESMExports() }
}))

test('N03/N13: 自动停止失败由wait和close返回，活进程保持running并可重试回收', { skip: process.platform !== 'win32' }, async t => fixture(async manager => {
  const controller = new AbortController()
  const job = await runningTree(manager, controller.signal)
  const original = childProcess.execFile
  const interception = t.mock.method(childProcess, 'execFile', function (...args) {
    if (args[0] !== 'taskkill.exe') return original.apply(this, args)
    queueMicrotask(() => args.at(-1)(Object.assign(new Error('injected access denied'), { code: 1 })))
  })
  syncBuiltinESMExports()
  try {
    const failed = assert.rejects(manager.wait(job.id), /PROCESS_TREE_TERMINATION_FAILED/)
    controller.abort()
    await failed
    assert.equal(manager.status(job.id).state, 'running')
    assert.equal(manager.status(job.id).endedAt, null)
    assert.doesNotThrow(() => process.kill(job.pid, 0))
    await assert.rejects(manager.close(), /PROCESS_TREE_TERMINATION_FAILED/)
    assert.equal(manager.status(job.id).state, 'running')
  } finally { interception.mock.restore(); syncBuiltinESMExports() }
  await manager.close()
  for (const pid of [job.pid, job.childPid]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
}))

test('N03/N13: 父进程先退出而taskkill失败时仍可重试确认进程树回收', { skip: process.platform !== 'win32' }, async t => fixture(async manager => {
  const job = await runningTree(manager, undefined, 'orphan')
  const original = childProcess.execFile
  let kills = 0
  const interception = t.mock.method(childProcess, 'execFile', function (...args) {
    if (args[0] !== 'taskkill.exe') return original.apply(this, args)
    const callback = args.at(-1)
    kills++
    if (kills === 1) {
      process.kill(job.pid, 'SIGTERM')
      const deadline = Date.now() + 5000
      const reportFailureAfterParentClose = () => {
        // A vanished Windows PID can precede Node's child-process close event.
        if (manager.status(job.id).state === 'cancelled') {
          callback(Object.assign(new Error('injected taskkill race'), { code: 1 }))
        } else if (Date.now() < deadline) {
          setTimeout(reportFailureAfterParentClose, 10)
        } else {
          callback(Error('parent process failed to close'))
        }
      }
      reportFailureAfterParentClose()
      return
    }
    // Model taskkill confirming the still-live descendant on a retry after its
    // parent has exited; keep this test focused on ProcessManager's retry state.
    try { process.kill(job.childPid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
    queueMicrotask(() => callback(null, '', ''))
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(manager.cancel(job.id), /PROCESS_TREE_TERMINATION_FAILED/)
    assert.equal(manager.status(job.id).state, 'cancelled')
    assert.doesNotThrow(() => process.kill(job.childPid, 0), 'the unconfirmed descendant remains live after the first failure')
    await assert.rejects(manager.wait(job.id), /PROCESS_TREE_TERMINATION_FAILED/)
    await manager.cancel(job.id, 'disposed')
    assert.equal(kills, 2, 'a completed parent with an unconfirmed process tree can be retried')
    assert.equal((await manager.wait(job.id)).state, 'cancelled')
    await waitForProcessExit(job.childPid)
    assert.doesNotThrow(() => manager.release(job.id))
  } finally {
    await manager.cancel(job.id, 'disposed').catch(() => {})
    interception.mock.restore(); syncBuiltinESMExports()
    await waitForProcessExit(job.childPid).catch(() => {})
  }
}))
