import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zipSync } from 'fflate'
import { fingerprint } from '../server/plugins/files.ts'
import { packFiles } from '../server/plugins/pack-files.ts'

const source = fileURLToPath(new URL('../plugins/packs/', import.meta.url))
const checksum = bytes => createHash('sha256').update(bytes).digest('hex')
const zip = entries => Buffer.from(zipSync(entries, { mtime: new Date(2000, 0, 1), level: 9 }))

export function buildPluginPacks(outputDirectory) {
  const original = JSON.parse(readFileSync(join(source, 'original-packages.json'), 'utf8'))
  const packages = []
  const bundles = []
  mkdirSync(outputDirectory, { recursive: true })
  for (const batch of ['batch1', 'batch2', 'workbench']) {
    const entries = {}
    const manifest = []
    for (const name of readdirSync(join(source, batch)).sort()) {
      const files = packFiles(join(source, batch, name))
      const plugin = JSON.parse(files.get('plugin.json').toString('utf8'))
      const { id, version } = plugin
      if (id !== name) throw new Error(`Plugin folder differs from ID: ${name}`)
      const input = original.plugins.find(item => item.batch === batch && item.id === id)
      if (!input && !plugin.hostFeature) throw new Error(`Missing original package record: ${id}`)
      const filename = `${id}-${version}.zip`
      const archive = zip(Object.fromEntries(files))
      if (!files.has('LICENSE')) throw new Error(`Missing plugin license: ${id}`)
      const record = { id, batch, ...(input ? { ...input, originalVersion: input.version, originalSha256: input.sha256 } : { hostFeature: plugin.hostFeature }),
        version, filename, sha256: checksum(archive), bytes: archive.length,
        contentDigest: fingerprint(files), hostApi: plugin.hostApi, capabilities: plugin.capabilities,
        requires: plugin.requires ?? [], skills: plugin.skills ?? [],
        permissions: { codeTrust: Boolean(plugin.entry || plugin.controlledBackend), network: plugin.capabilities.filter(cap => cap.startsWith('network.')),
          background: 'separate-owner-grant', filesAndAccounts: 'operation-specific-authorization' },
        dependencies: [...files.keys()].filter(path => /^(?:requirements.*\.(?:lock|txt)|package-lock\.json|runtime-lock\.json|DEPS_LOCK\.md|LOCKED-DEPENDENCIES\.md)$/.test(path)),
        files: [...files].map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: checksum(bytes) })) }
      manifest.push(record)
      writeFileSync(join(outputDirectory, filename), archive)
      entries[filename] = archive
      packages.push({ ...record, path: join(outputDirectory, filename) })
    }
    entries['packages.json'] = Buffer.from(JSON.stringify(manifest, null, 2) + '\n')
    const filename = batch === 'workbench' ? 'maoqiubot-workbench-plugins.zip' : `maoqiubot-v19-plugins-${batch}.zip`
    const archive = zip(entries)
    writeFileSync(join(outputDirectory, filename), archive)
    bundles.push({ filename, sha256: checksum(archive), bytes: archive.length })
  }
  const release = { schemaVersion: 1, source: 'HatayaMisuzu/maoqiubot/plugins/packs',
    original: { archive: original.archive, sha256: original.sha256 }, bundles,
    packages: packages.map(({ path, ...record }) => record) }
  writeFileSync(join(outputDirectory, 'plugin-packs.json'), JSON.stringify(release, null, 2) + '\n')
  return { packages, bundles }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outputDirectory = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('../build/plugin-packs/', import.meta.url))
  const { packages } = buildPluginPacks(outputDirectory)
  process.stdout.write(`Built ${packages.length} verified-input plugin archives in ${outputDirectory}\n`)
}
