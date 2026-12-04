import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture } from './helpers.mjs'

const f = await fixture()
try {
  await writeFile(join(f.source, 'sample.txt'), 'metadata restoration probe\n')
  const repo = join(f.repositories, 'repo')
  await f.backend.initRepository(repo)
  const receipt = await f.backend.backup(f.source, repo)
  const target = join(f.destination, 'metadata-restore')
  try {
    await f.backend.restore(repo, receipt.snapshotId, target)
  } catch (error) {
    if (existsSync(target)) throw new Error('failed full restore left a partial destination behind', { cause: error })
    throw error
  }
  console.log('Full metadata restore completed and restic verified file content.')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  await f.cleanup()
}
