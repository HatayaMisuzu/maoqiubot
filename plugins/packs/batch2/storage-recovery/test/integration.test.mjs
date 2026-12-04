import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture } from './helpers.mjs'
import { inventory, LocalStorageBackend } from '../lib/storage.mjs'

test('real rclone dry-run, local copy, incremental update, and destination preservation', async () => {
  const f = await fixture()
  try {
    await mkdir(join(f.source, 'nested'))
    await writeFile(join(f.source, 'note.txt'), 'version one\n')
    await writeFile(join(f.source, 'nested', 'data.bin'), Buffer.from([0, 1, 2, 254, 255]))
    const dest = join(f.destination, 'copy')
    const preview = await f.backend.copy(f.source, dest)
    assert.equal(preview.operation, 'copy-preview')
    assert.equal(existsSync(dest), false)
    const copied = await f.backend.copy(f.source, dest, { dryRun: false })
    assert.equal(copied.verifiedFiles, 2)
    assert.deepEqual(await inventory(dest), copied.manifest)
    const sourceStat = await stat(join(f.source, 'note.txt'))
    const sameTimestamp = new Date('2020-01-01T00:00:00Z')
    await utimes(join(f.source, 'note.txt'), sameTimestamp, sameTimestamp)
    await writeFile(join(dest, 'note.txt'), Buffer.alloc(sourceStat.size, 'x'))
    await utimes(join(dest, 'note.txt'), sameTimestamp, sameTimestamp)
    await assert.rejects(f.backend.copy(f.source, dest, { dryRun: false }), /copied target does not match/)
    await writeFile(join(dest, 'preserved.txt'), 'destination-only\n')
    await writeFile(join(f.source, 'note.txt'), 'version two with changed length\n')
    await f.backend.copy(f.source, dest, { dryRun: false })
    assert.equal(await readFile(join(dest, 'note.txt'), 'utf8'), 'version two with changed length\n')
    assert.equal(await readFile(join(dest, 'preserved.txt'), 'utf8'), 'destination-only\n')
    const listed = await f.backend.list(f.source)
    assert.equal(listed.length, 2)
  } finally { await f.cleanup() }
})

test('real restic encrypted snapshots, incremental backup, full check, restart, and verified content restore', async () => {
  const f = await fixture()
  try {
    await mkdir(join(f.source, 'nested'))
    await writeFile(join(f.source, 'note.txt'), 'snapshot one\n')
    await writeFile(join(f.source, 'nested', 'data.bin'), Buffer.from([0, 1, 2, 254, 255]))
    const repo = join(f.repositories, 'repo')
    await f.backend.initRepository(repo)
    const first = await f.backend.backup(f.source, repo)
    await writeFile(join(f.source, 'note.txt'), 'snapshot two changed\n')
    const second = await f.backend.backup(f.source, repo)
    assert.notEqual(first.snapshotId, second.snapshotId)
    assert.ok(second.filesChanged >= 1)
    assert.equal((await f.backend.snapshots(repo)).length, 2)
    assert.equal((await f.backend.check(repo)).repositoryIntegrity, 'verified-by-restic-read-data')
    const restarted = new LocalStorageBackend({
      rclone: f.backend.rclone, restic: f.backend.restic, workDir: f.root,
      sourceRoots: [f.source], destinationRoots: [f.destination], repositoryRoots: [f.repositories],
      authorize: () => true, passwordProvider: f.backend.passwordProvider
    })
    assert.equal((await restarted.snapshots(repo)).length, 2)
    const target = join(f.destination, 'restored')
    const result = await restarted.restoreContents(repo, first, target)
    assert.equal(result.metadataRestored, false)
    assert.equal(result.verifiedFiles, first.manifest.length)
    assert.deepEqual(await inventory(target), first.manifest)
    assert.equal(await readFile(join(target, 'note.txt'), 'utf8'), 'snapshot one\n')
    const badTarget = join(f.destination, 'bad-restore')
    const badReceipt = { ...first, manifest: first.manifest.map((item, index) => index ? item : { ...item, sha256: 'a'.repeat(64) }) }
    await assert.rejects(restarted.restoreContents(repo, badReceipt, badTarget), /does not match the original backup receipt/)
    assert.equal(existsSync(badTarget), false)
    await assert.rejects(restarted.restoreContents(repo, {
      ...first, manifest: [{ path: '../escape', bytes: 1, sha256: 'a'.repeat(64) }]
    }, badTarget), /invalid path/)
    const config = await readFile(join(repo, 'config'), 'utf8')
    assert.ok(!config.includes('isolated-test-secret'))
    assert.ok((await readdir(join(repo, 'snapshots'))).length === 2)
  } finally { await f.cleanup() }
})

test('content restore removes its new target when authorization is revoked mid-operation', async () => {
  const f = await fixture()
  try {
    await writeFile(join(f.source, 'note.txt'), 'revocable restore fixture\n')
    const repo = join(f.repositories, 'revocation-repo')
    await f.backend.initRepository(repo)
    const receipt = await f.backend.backup(f.source, repo)
    let checks = 0
    const revocable = new LocalStorageBackend({
      rclone: f.backend.rclone, restic: f.backend.restic, workDir: f.root,
      sourceRoots: [f.source], destinationRoots: [f.destination], repositoryRoots: [f.repositories],
      authorize: () => ++checks < 3, passwordProvider: f.backend.passwordProvider
    })
    const target = join(f.destination, 'revoked-restore')
    await assert.rejects(revocable.restoreContents(repo, receipt, target), /authorization denied or revoked/)
    assert.equal(existsSync(target), false, 'a revoked restore must remove its newly created partial destination')
  } finally { await f.cleanup() }
})
