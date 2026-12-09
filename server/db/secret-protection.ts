import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fail } from './primitives.ts'

export type SecretProtector = {
  protectSecret(plaintext: string): string
  unprotectSecret(ciphertext: string): string
  unprotectLegacySecret?(ciphertext: string): string | null
}

export type StoredSecret = {
  protected?: 'electron_safe_storage' | 'win_dpapi' | 'local_file_0600'
  ciphertext?: string
  value?: string
}

type SavedSecret = StoredSecret & { secretHeaders?: Record<string, StoredSecret> }
const credentialFiles = ['agent-model-keys.json', 'chat-model-keys.json']
const credentialEntries = (entry: SavedSecret | null) => [entry, ...Object.values(entry?.secretHeaders ?? {})]

const desktopProtectors = new Map<string, Partial<SecretProtector>>()
const independentWindowsDirs = new Set<string>()
const windowsDpapiEnabled = () => process.platform === 'win32' && process.env.MAOQIU_DISABLE_DPAPI !== '1'
const hashCiphertext = (value: string) => createHash('sha256').update(value).digest('hex')
const dpapiCache = new Map<string, { value: string; expires: NodeJS.Timeout }>()
let dpapiAvailable: boolean | undefined

const dpapiOptions = { encoding: 'utf8', windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024 } as const
function dpapiArgs(operation: 'Protect' | 'Unprotect') {
  const input = operation === 'Protect' ? '[Text.Encoding]::UTF8.GetBytes($raw)' : '[Convert]::FromBase64String($raw.Trim())'
  const output = operation === 'Protect' ? '[Convert]::ToBase64String($result)' : '[Text.Encoding]::UTF8.GetString($result)'
  const script =
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    '[Console]::InputEncoding = [Text.Encoding]::UTF8; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ' +
    `$raw = [Console]::In.ReadToEnd(); $bytes = ${input}; ` +
    `$result = [Security.Cryptography.ProtectedData]::${operation}($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); ` +
    `[Console]::Out.Write(${output})`
  return ['-NoProfile', '-NonInteractive', '-Command', script]
}

function runDpapi(operation: 'Protect' | 'Unprotect', input: string) {
  try {
    return execFileSync('powershell.exe', dpapiArgs(operation), { ...dpapiOptions, input, stdio: 'pipe' }) || null
  } catch {
    return null
  }
}

function forgetDpapi(hash: string) {
  clearTimeout(dpapiCache.get(hash)?.expires)
  dpapiCache.delete(hash)
}

function unprotectDpapi(ciphertext: string) {
  if (!windowsDpapiEnabled()) return null
  const hash = hashCiphertext(ciphertext)
  const existing = dpapiCache.get(hash)
  if (existing) return existing.value
  const value = runDpapi('Unprotect', ciphertext)
  if (value) {
    if (dpapiCache.size >= 128) forgetDpapi(dpapiCache.keys().next().value!)
    dpapiCache.set(hash, { value, expires: setTimeout(() => forgetDpapi(hash), 60_000).unref() })
  }
  return value
}

export function registerDesktopSecretProtector(dir: string, protector: Partial<SecretProtector>) {
  const path = resolve(dir)
  desktopProtectors.set(path, protector)
  return () => {
    desktopProtectors.delete(path)
  }
}

// Older Windows blobs use raw DPAPI, whereas Electron ciphertext has its own format.
// Load older credentials asynchronously before serving synchronous model lookups.
export async function loadLegacyDesktopSecrets(dir: string): Promise<NonNullable<SecretProtector['unprotectLegacySecret']>> {
  const values = new Map<string, string>()
  if (windowsDpapiEnabled()) {
    const ciphertexts = new Set<string>()
    for (const name of credentialFiles) {
      try {
        const map = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, SavedSecret | null>
        for (const entry of Object.values(map ?? {})) {
          for (const secret of credentialEntries(entry)) {
            if (secret?.protected === 'win_dpapi' && typeof secret.ciphertext === 'string' && secret.ciphertext) {
              ciphertexts.add(secret.ciphertext)
            }
          }
        }
      } catch {
        // Leave an unreadable file untouched.
      }
    }
    for (const ciphertext of ciphertexts) {
      const value = await new Promise<string | null>(done => {
        const child = execFile('powershell.exe', dpapiArgs('Unprotect'), dpapiOptions, (error, output) =>
          done(error ? null : output || null)
        )
        child.stdin?.on('error', () => {}).end(ciphertext)
      })
      if (value) values.set(hashCiphertext(ciphertext), value)
    }
  }
  return ciphertext => values.get(hashCiphertext(ciphertext)) ?? null
}

export function secretProtectionMode(dir: string): NonNullable<StoredSecret['protected']> {
  if (process.env.MAOQIU_DISABLE_DPAPI === '1') return 'local_file_0600'
  const desktop = desktopProtectors.get(resolve(dir))
  if (desktop) return desktop.protectSecret && desktop.unprotectSecret ? 'electron_safe_storage' : 'local_file_0600'
  if (windowsDpapiEnabled()) {
    if (dpapiAvailable === undefined) {
      const probe = runDpapi('Protect', 'maoqiu-dpapi-probe')
      dpapiAvailable = Boolean(probe && unprotectDpapi(probe) === 'maoqiu-dpapi-probe')
    }
    if (dpapiAvailable) return 'win_dpapi'
  }
  return 'local_file_0600'
}

export function requireIndependentWindowsSecrets(dir: string) {
  if (secretProtectionMode(dir) !== 'win_dpapi') throw Error('独立宿主需要可用的 Windows DPAPI 凭据保护')
  for (const name of credentialFiles) {
    const entries = readCredentialMap(join(dir, name))
    for (const entry of Object.values(entries)) {
      if (credentialEntries(entry).some(secret => secret?.protected === 'electron_safe_storage')) {
        throw Error('独立宿主需要先在原 Electron 配置下迁移已保存的凭据')
      }
    }
  }
  independentWindowsDirs.add(resolve(dir))
}

function readCredentialMap(file: string): Record<string, SavedSecret | null> {
  try {
    const entries = JSON.parse(readFileSync(file, 'utf8'))
    if (entries && typeof entries === 'object' && !Array.isArray(entries)) return entries
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
  }
  throw Error('独立宿主无法读取现有凭据存储')
}

export function migrateElectronCredentialsForIndependentHost(dir: string, decrypt: (ciphertext: string) => string) {
  if (secretProtectionMode(dir) !== 'win_dpapi') throw Error('独立宿主需要可用的 Windows DPAPI 凭据保护')
  const updated = []
  let converted = 0
  for (const name of credentialFiles) {
    const path = join(dir, name)
    const entries = readCredentialMap(path)
    const initialCount = converted
    for (const entry of Object.values(entries)) {
      for (const secret of credentialEntries(entry)) {
        if (secret?.protected !== 'electron_safe_storage') continue
        if (!secret.ciphertext) throw Error('Electron 凭据存储缺少密文')
        const value = decrypt(secret.ciphertext)
        const replacement = value && runDpapi('Protect', value)
        if (!replacement || unprotectDpapi(replacement) !== value) throw Error('无法使用 Windows DPAPI 重新保护 Electron 凭据')
        secret.protected = 'win_dpapi'
        secret.ciphertext = replacement
        delete secret.value
        converted++
      }
    }
    if (converted > initialCount) updated.push({ path, entries })
  }
  for (const { path, entries } of updated) {
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
      renameSync(temporary, path)
    } finally {
      rmSync(temporary, { force: true })
    }
  }
  return converted
}

export function protectLocalSecret(dir: string, value: string): StoredSecret {
  const mode = secretProtectionMode(dir)
  if (mode === 'electron_safe_storage') {
    try {
      const protector = desktopProtectors.get(resolve(dir))!
      const ciphertext = protector.protectSecret!(value)
      if (ciphertext && protector.unprotectSecret!(ciphertext) === value) return { protected: mode, ciphertext }
    } catch {}
    fail('无法使用系统保护模型凭据，请重试', 503)
  }
  if (mode === 'win_dpapi') {
    const ciphertext = runDpapi('Protect', value)
    if (ciphertext && unprotectDpapi(ciphertext) === value) return { protected: mode, ciphertext }
  }
  if (independentWindowsDirs.has(resolve(dir))) fail('独立宿主无法使用 Windows DPAPI 保存凭据，请重试', 503)
  return { protected: 'local_file_0600', value }
}

export function unprotectLocalSecret(dir: string, entry: StoredSecret): string | null {
  if (!entry.protected || entry.protected === 'local_file_0600') {
    return typeof entry.value === 'string' ? entry.value || null : null
  }
  const ciphertext = entry.ciphertext
  if (typeof ciphertext !== 'string' || !ciphertext) return null
  const desktop = desktopProtectors.get(resolve(dir))
  try {
    if (entry.protected === 'electron_safe_storage') return desktop?.unprotectSecret?.(ciphertext) || null
    if (entry.protected === 'win_dpapi') {
      return desktop ? (desktop.unprotectLegacySecret?.(ciphertext) ?? null) : unprotectDpapi(ciphertext)
    }
  } catch {}
  return null
}
