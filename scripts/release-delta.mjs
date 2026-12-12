import { createRequire } from 'node:module'
import { createPublicKey, verify } from 'node:crypto'
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkedDirectory } from './package-desktop.mjs'

const { dependencyRoots, fileDigest, installedReleases, releaseFiles, releasePath, validRelease, verifyCandidate,
  verifyDependencies, assertRuntime } = createRequire(import.meta.url)('../desktop/launcher/release-layout.cjs')
const current = root => readFileSync(join(root, 'current'), 'utf8').trim()
const bytes = files => Object.values(files).reduce((sum, f) => sum + f.size, 0)
const lock = dir => fileDigest(join(dir, 'package-lock.json'))
const hashName = /^[0-9a-f]{64}$/

export function prepareDelta(root, reviewed, bundle, target) {
  root = checkedDirectory(root)
  if (!validRelease(target) || releasePath(root, target)) throw Error('请选择新的版本标签')
  const base = current(root)
  const baseDir = checkedDirectory(releasePath(root, base))
  const candidate = checkedDirectory(releasePath(root, reviewed))
  if (!verifyCandidate(root, candidate)) throw Error('请先按新格式制备并核验候选')
  const existing = releaseFiles(baseDir)
  const revision = JSON.parse(readFileSync(join(candidate, 'source-revision.json'), 'utf8'))
  mkdirSync(checkedDirectory(bundle))
  mkdirSync(join(bundle, 'files'))
  let changedBytes = 0
  const copied = new Set()
  for (const [name, file] of Object.entries(revision.files)) {
    if (existing[name]?.sha256 === file.sha256 || copied.has(file.sha256)) continue
    copyFileSync(join(candidate, name), join(bundle, 'files', file.sha256), constants.COPYFILE_EXCL)
    changedBytes += file.size
    copied.add(file.sha256)
  }
  const manifest = { base, target, revision, dependencyLock: lock(dirname(candidate)), changedBytes }
  writeFileSync(join(bundle, 'delta.json'), JSON.stringify(manifest), { flag: 'wx' })
  return { base, target, changedBytes, installedBytes: bytes(revision.files) }
}

async function fetchBytes(url, max, offset = 0) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: offset ? { Range: 'bytes=' + offset + '-' } : {} })
  if (response.status !== (offset ? 206 : 200) || (offset &&
      response.headers.get('content-range') !== 'bytes ' + offset + '-' + (offset + max - 1) + '/' + (offset + max))) {
    await response.body?.cancel()
    throw Error('下载源响应或续传范围不符')
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > max) throw Error('下载超出声明大小')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export async function stageDelta(root, source, publicKey) {
  root = checkedDirectory(root)
  const remote = !isAbsolute(source)
  let raw
  if (remote) {
    const url = new URL(source.endsWith('/') ? source : source + '/')
    if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))) throw Error('需要 HTTPS 或回环模拟源')
    if (publicKey?.asymmetricKeyType !== 'ed25519') throw Error('请配置独立可信的 Ed25519 公钥')
    source = url.href
    raw = await fetchBytes(source + 'delta.json', 8 * 1024 * 1024)
    if (!verify(null, raw, publicKey, await fetchBytes(source + 'delta.sig', 64))) throw Error('差异清单签名不正确')
  } else raw = readFileSync(join(checkedDirectory(source), 'delta.json'))
  const { base, target, revision, dependencyLock } = JSON.parse(raw)
  if (!validRelease(base) || current(root) !== base || !validRelease(target) || releasePath(root, target)) throw Error('差异基线或目标版本不符')
  assertRuntime(root, revision.required)
  const parent = dependencyRoots(root).find(dir => existsSync(join(dir, 'package-lock.json')) && lock(dir) === dependencyLock)
  if (!parent) throw Error('须先离线制备对应生产依赖')
  verifyDependencies(checkedDirectory(parent))
  const original = checkedDirectory(releasePath(root, base))
  const existing = releaseFiles(original)
  const cache = checkedDirectory(join(root, '.delta-cache'))
  mkdirSync(cache, {recursive:true})
  const stage = mkdtempSync(join(parent, '.prepare-'))
  let downloadedBytes = 0
  try {
    for (const [name, {sha256, size}] of Object.entries(revision.files)) {
      if (name.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\0]/.test(part)) ||
        !hashName.test(sha256) || !Number.isSafeInteger(size) || size < 0 || size > 256 * 1024 * 1024) throw Error('差异文件声明非法')
      const output = join(stage, name)
      mkdirSync(checkedDirectory(dirname(output)), {recursive:true})
      let input = join(original, name)
      if (existing[name]?.sha256 !== sha256) {
        input = join(cache, sha256)
        if (!existsSync(input) && remote) {
          const part = input + '.part'
          const stat = existsSync(part) ? lstatSync(part) : null
          if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('拒绝非独立续传文件')
          const offset = stat?.size ?? 0
          if (offset < size || !stat) {
            const data = await fetchBytes(source + 'files/' + sha256, size - offset, offset)
            downloadedBytes += data.length
            writeFileSync(part, data, {flag:stat?'a':'wx'})
          }
          if (lstatSync(part).size < size) throw Error('下载中断，请重试以续传')
          if (fileDigest(part) !== sha256) {
            rmSync(part)
            throw Error('差异文件摘要不正确')
          }
          renameSync(part, input)
        } else if (!remote) input = join(checkedDirectory(join(source, 'files')), sha256)
      }
      if (!lstatSync(input).isFile() || lstatSync(input).size !== size || fileDigest(input) !== sha256) throw Error('差异文件摘要不正确')
      copyFileSync(input, output, constants.COPYFILE_EXCL)
    }
    writeFileSync(join(stage, 'source-revision.json'), JSON.stringify(revision), {flag:'wx'})
    if (!verifyCandidate(root, stage) || current(root) !== base || existsSync(join(root,'updating.json')) ||
      existsSync(join(root,'runtime-maintenance.json')) || releasePath(root, target)) throw Error('安装状态变化，请重新核对')
    renameSync(stage, join(parent, target))
    return { target, downloadedBytes, installedBytes:bytes(revision.files) }
  } finally {
    if (existsSync(stage)) rmSync(stage, {recursive:true})
  }
}

export function cachePreview(root) {
  const cache = checkedDirectory(join(root, '.delta-cache'))
  const retained = installedReleases(root).map(({release,path}) => ({release, bytes:bytes(releaseFiles(path))}))
  const inUse = existsSync(join(root,'updating.json')) || existsSync(join(root,'runtime-maintenance.json'))
  const files = !inUse && existsSync(cache) ? readdirSync(cache).filter(name => {
    if (!hashName.test(name)) return false
    const file = join(cache,name)
    return lstatSync(file).isFile() && lstatSync(file).nlink === 1 && fileDigest(file) === name
  }) : []
  return { current:current(root), retained, files, reclaimableBytes:files.reduce((n,f)=>n+lstatSync(join(cache,f)).size,0) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [action, root, arg, path, target] = process.argv.slice(2)
  if (!isAbsolute(root ?? '')) throw Error('请指定独立安装绝对路径')
  if (action === 'prepare') console.log(prepareDelta(root, arg, path, target))
  else if (action === 'stage') console.log(await stageDelta(root, arg, path && createPublicKey(readFileSync(path))))
  else if (action === 'preview') console.log(cachePreview(root))
  else throw Error('请指定 prepare、stage 或 preview')
}
