import test from 'node:test'
import assert from 'node:assert/strict'
import { link, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture } from './helpers.mjs'
import { LocalStorageBackend } from '../lib/storage.mjs'
import { run } from '../lib/process.mjs'

test('explicit authorization bridge is mandatory', () => {
  assert.throws(() => new LocalStorageBackend({}), /authorization bridge/)
})

test('file scopes, revocation, secrets, symlinks, and active databases are rejected', async () => {
  const f = await fixture()
  try {
    await assert.rejects(f.backend.list(f.root), /outside the explicitly supplied scope/)
    await symlink(join(f.root, 'does-not-exist'), join(f.destination, 'dangling'), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(f.backend.copy(f.source, join(f.destination, 'dangling')), /symbolic links/)
    await writeFile(join(f.source, '.env'), 'test-data-only')
    await assert.rejects(f.backend.list(f.source), /excluded credentials/)
    await import('node:fs/promises').then(fs => fs.rm(join(f.source, '.env')))
    await writeFile(join(f.source, 'active.sqlite'), 'not-a-real-db')
    await assert.rejects(f.backend.list(f.source), /database material/)
    await import('node:fs/promises').then(fs => fs.rm(join(f.source, 'active.sqlite')))
    await symlink(f.root, join(f.source, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(f.backend.list(f.source), /symbolic links/)
    await import('node:fs/promises').then(fs => fs.rm(join(f.source, 'escape')))
    f.revoke()
    await assert.rejects(f.backend.list(f.source), /authorization denied or revoked/)
  } finally { await f.cleanup() }
})

test('restore rejects implicit latest and existing targets before invoking a CLI', async () => {
  const f = await fixture()
  try {
    const repo = join(f.repositories, 'repo')
    await mkdir(repo)
    await assert.rejects(f.backend.restore(repo, 'latest', join(f.destination, 'restore')), /explicit hexadecimal/)
    await assert.rejects(f.backend.restore(repo, 'a'.repeat(64), f.destination), /new directory/)
    f.backend.roots.destination.push(f.source)
    await assert.rejects(f.backend.restore(repo, 'a'.repeat(64), join(f.source, 'nested-restore')), /source roots must not overlap/)
  } finally { await f.cleanup() }
})

test('ordinary names cannot use hard links to read files outside the source scope', async () => {
  const f = await fixture()
  try {
    const outside = join(f.root, 'outside.txt')
    const linked = join(f.source, 'ordinary.txt')
    await writeFile(outside, 'fixture outside the explicitly granted source')
    await link(outside, linked)
    await assert.rejects(f.backend.list(f.source), /AUTHORIZATION_DENIED:.*hard links/)
    await assert.rejects(f.backend.copy(f.source, join(f.destination, 'new-copy'), { dryRun: false }), /AUTHORIZATION_DENIED:.*hard links/)
    await rm(linked)
  } finally { await f.cleanup() }
})

test('missing CLI reports a dependency error without pretending to have operated', async () => {
  const f = await fixture()
  try {
    f.backend.rclone = join(f.root, 'missing-cli')
    await assert.rejects(f.backend.list(f.source), /rclone executable is missing/)
  } finally { await f.cleanup() }
})

test('actual long-lived process is cancelled and reaped', async () => {
  const f = await fixture()
  try {
    const controller = new AbortController()
    const started = Date.now()
    const timer = setTimeout(() => controller.abort(new Error('test revoked in flight')), 150)
    await assert.rejects(run(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], {
      cwd: f.root, signal: controller.signal
    }), /test revoked in flight/)
    clearTimeout(timer)
    assert.ok(Date.now() - started < 3000)
  } finally { await f.cleanup() }
})
