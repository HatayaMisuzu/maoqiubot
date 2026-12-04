import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { LocalStorageBackend } from '../lib/storage.mjs'

export const packageRoot = fileURLToPath(new URL('../', import.meta.url))
export const batchRoot = resolve(packageRoot, '../..')

export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'maoqiu-storage-recovery-'))
  const source = join(root, 'source')
  const destination = join(root, 'destinations')
  const repositories = join(root, 'repositories')
  for (const path of [source, destination, repositories]) await mkdir(path)
  let allowed = true
  const backend = new LocalStorageBackend({
    rclone: process.env.RCLONE_TEST_BIN || join(batchRoot, '.tools', process.platform === 'win32' ? 'rclone.exe' : 'rclone'),
    restic: process.env.RESTIC_TEST_BIN || join(batchRoot, '.tools', process.platform === 'win32' ? 'restic.exe' : 'restic'),
    workDir: root, sourceRoots: [source], destinationRoots: [destination], repositoryRoots: [repositories],
    authorize: () => allowed,
    passwordProvider: () => 'isolated-test-secret-only-not-a-real-account'
  })
  return { root, source, destination, repositories, backend, revoke: () => { allowed = false }, cleanup: () => rm(root, { recursive: true, force: true }) }
}
