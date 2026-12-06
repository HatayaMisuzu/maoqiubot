import { spawn } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fail } from '../db/primitives.ts'

export const documentDependencies = {
  markitdown: {
    source: 'https://github.com/microsoft/markitdown', license: 'MIT', version: '0.1.9',
    windows: ['markitdown', 'Scripts', 'python.exe'], unix: ['markitdown', 'bin', 'python'],
    probes: ['-I', '-c', 'from importlib.metadata import version; import markitdown,mammoth,openpyxl,pptx,pdfplumber,pandas; print(version("markitdown"))']
  },
  pandoc: {
    source: 'https://github.com/jgm/pandoc/releases/tag/3.14', license: 'GPL-2.0-or-later', version: '3.14',
    windows: ['pandoc-3.14', 'pandoc.exe'], unix: ['pandoc'], probes: ['--version']
  },
  ripgrep: {
    source: 'https://github.com/BurntSushi/ripgrep/releases/tag/16.0.0', license: 'Unlicense OR MIT', version: '16.0.0',
    windows: ['ripgrep-16.0.0-x86_64-pc-windows-msvc', 'rg.exe'], unix: ['rg'], probes: ['--version']
  },
  libreoffice: {
    source: 'https://www.libreoffice.org/download/download-libreoffice/', license: 'MPL-2.0',
    version: null, windows: ['libreoffice', 'program', 'soffice.com'], unix: ['soffice'], probes: ['--version']
  }
} as const

export type DocumentDependency = keyof typeof documentDependencies

const isWindows = process.platform === 'win32'
const developmentTools = fileURLToPath(new URL('../../build/document-tools/', import.meta.url))
const processEnvironment = /^(?:SYSTEMROOT|WINDIR|PATH|PATHEXT|COMSPEC|TEMP|TMP|TMPDIR|LANG|LANGUAGE|LC_[A-Z_]+)$/i

function regularExecutable(path: string) {
  if (!isAbsolute(path)) return undefined
  try {
    const actual = realpathSync(path)
    if (statSync(actual).isFile()) return actual
  } catch {}
}

export function documentExecutable(dir: string, dependency: DocumentDependency): string | undefined {
  const info = documentDependencies[dependency]
  const configured = process.env['MAOQIU_' + dependency.toUpperCase() + '_EXECUTABLE']
  if (configured) return regularExecutable(configured)
  const installationPath = isWindows ? info.windows : info.unix
  const candidates = [join(dir, 'document-tools', ...installationPath), join(developmentTools, ...installationPath)]
  if (isWindows && dependency === 'libreoffice' && process.env.ProgramFiles) {
    candidates.push(join(process.env.ProgramFiles, 'LibreOffice', 'program', 'soffice.com'))
  }
  if (dependency !== 'markitdown') {
    const executable = installationPath.at(-1)!
    for (const path of (process.env.PATH ?? '').split(delimiter)) {
      if (isAbsolute(path)) candidates.push(join(path, executable))
    }
  }
  for (const candidate of candidates) {
    const path = regularExecutable(candidate)
    if (path) return path
  }
}

export function runDocumentProcess(executable: string, args: string[], options: {
  cwd?: string; input?: Buffer; signal?: AbortSignal; timeoutMs?: number; maxOutputBytes?: number; windowsTree?: boolean
} = {}): Promise<{ stdout: Buffer; code: number }> {
  const { signal, input, timeoutMs = 20000, maxOutputBytes = 2 * 1024 * 1024 } = options
  signal?.throwIfAborted()
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => processEnvironment.test(name)))
  const taskkill = env.SystemRoot ? join(env.SystemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe'
  return new Promise((resolve, reject) => {
    const process = spawn(executable, args, {
      cwd: options.cwd ?? tmpdir(), env, shell: false, windowsHide: true, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'ignore']
    })
    let failure: Error | undefined
    let size = 0
    const chunks: Buffer[] = []
    const stop = (error: Error) => {
      if (failure) return
      failure = error
      if (isWindows && options.windowsTree && process.pid) {
        const killer = spawn(taskkill, ['/PID', String(process.pid), '/T', '/F'], { env, windowsHide: true, stdio: 'ignore' })
        killer.once('error', () => process.kill())
        killer.once('exit', () => { if (process.exitCode === null) process.kill() })
      } else {
        process.kill('SIGKILL')
      }
    }
    const abort = () => stop(Object.assign(new Error('文档工具已取消'), { name: 'AbortError' }))
    const timer = setTimeout(() => stop(Object.assign(new Error('工具执行超时，请缩小文件或搜索范围'), { status: 504 })), timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    process.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxOutputBytes) {
        stop(Object.assign(new Error('工具输出超出安全上限，请缩小处理范围'), { status: 413 }))
      } else {
        chunks.push(chunk)
      }
    })
    process.stdin?.on('error', () => {})
    process.stdin?.end(input)
    process.once('error', (error: Error) => { failure ??= error })
    process.once('close', code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (failure) reject(failure)
      else resolve({ stdout: Buffer.concat(chunks), code: code ?? -1 })
    })
  })
}

export function requireDocumentExecutable(dir: string, dependency: DocumentDependency) {
  const executable = documentExecutable(dir, dependency)
  if (!executable) fail('缺少本机文档依赖 ' + dependency + '。请在扩展页面查看安装方式。', 503)
  return executable
}

export async function documentToolStatus(dir: string, signal?: AbortSignal) {
  return Promise.all((Object.keys(documentDependencies) as DocumentDependency[]).map(async id => {
    const { source, license, version: pinnedVersion, probes } = documentDependencies[id]
    const metadata = { id, source, license, pinnedVersion, network: false }
    const path = documentExecutable(dir, id)
    if (!path) return { ...metadata, available: false, version: null, path: null, reason: '未找到可执行依赖' }
    try {
      const { stdout, code } = await runDocumentProcess(path, [...probes], { signal, timeoutMs: 10000, maxOutputBytes: 8192 })
      const version = stdout.toString('utf8').split(/\r?\n/, 1)[0].trim()
      if (code !== 0 || !version) throw Error()
      return { ...metadata, available: true, version, path }
    } catch {
      signal?.throwIfAborted()
      return { ...metadata, available: false, version: null, path, reason: '检测命令未成功执行' }
    }
  }))
}
