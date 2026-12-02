import { readFileSync, realpathSync, statSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'

export type ResolvedWindowsLaunch = {
  executable: string
  args: string[]
  viaCmd: boolean
  extraEnv?: Record<string, string>
}

// Strict allowlist for any command path or argument that must still fall back to cmd.exe.
const SAFE_WIN_CMD_PATH = /^[A-Za-z]:\\[\p{L}\p{N}_ .~\\()[\]-]{1,512}\.cmd$/iu
const SAFE_FALLBACK_ARG = /^[\p{L}\p{N}_ .~:\\/()[\]=-]{1,512}$/u
const SHELL_META = /[%!&|^"<>\r\n\0]/
const MAX_SHIM_BYTES = 64 * 1024

function isUnc(target: string): boolean {
  return /^[\\/]{2}/.test(target)
}

function isFile(target: string): boolean {
  try {
    return statSync(target, { throwIfNoEntry: false })?.isFile() === true
  } catch {
    return false
  }
}

function findOnPath(filename: string, env: Record<string, string | undefined>): string | null {
  if (isAbsolute(filename)) return !isUnc(filename) && isFile(filename) ? filename : null
  const pathValue = env.Path ?? env.PATH ?? ''
  for (const rawDir of pathValue.split(delimiter)) {
    const dir = rawDir.replace(/^"|"$/g, '').trim()
    if (!dir || !isAbsolute(dir) || isUnc(dir)) continue
    const candidate = join(dir, filename)
    if (isFile(candidate)) return candidate
  }
  return null
}

function resolveBatchFile(command: string, env: Record<string, string | undefined>): string | null {
  const direct = findOnPath(command, env)
  if (!direct) return null
  try {
    const real = realpathSync.native(direct)
    return !isUnc(real) && isFile(real) ? real : null
  } catch {
    return null
  }
}

function expandDp0(value: string, baseDir: string): string {
  const withSlash = baseDir.endsWith('\\') || baseDir.endsWith('/') ? baseDir : baseDir + '\\'
  return value.replace(/%~dp0\\?|%dp0%\\?/gi, withSlash)
}

function tokenizeSimpleLine(line: string): string[] | null {
  const tokens: string[] = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      inQuotes = !inQuotes
      continue
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    if (!inQuotes && /[|&<>^!]/.test(ch)) return null
    current += ch
  }
  if (inQuotes) return null
  if (current) tokens.push(current)
  return tokens
}

function resolveExecutableToken(
  token: string,
  baseDir: string,
  env: Record<string, string | undefined>
): { executable: string; extraEnv?: Record<string, string> } | null {
  const expanded = expandDp0(token, baseDir)
  if (SHELL_META.test(expanded) || isUnc(expanded)) return null
  const lower = expanded.toLowerCase()
  if (lower === 'node' || lower === 'node.exe') {
    const localNode = join(baseDir, 'node.exe')
    if (isFile(localNode)) return { executable: localNode }
    const pathNode = findOnPath('node.exe', env)
    if (pathNode) return { executable: pathNode }
    if (isFile(process.execPath)) {
      return {
        executable: process.execPath,
        extraEnv: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : undefined
      }
    }
    return null
  }
  if (isAbsolute(expanded)) {
    if (!/\.exe$/i.test(expanded) || !isFile(expanded)) return null
    return {
      executable: expanded,
      extraEnv:
        process.versions.electron && expanded.toLowerCase() === process.execPath.toLowerCase() ? { ELECTRON_RUN_AS_NODE: '1' } : undefined
    }
  }
  const withExt = /\.exe$/i.test(expanded) ? expanded : expanded + '.exe'
  const found = findOnPath(withExt, env)
  return found ? { executable: found } : null
}

function parseNpmShim(
  content: string,
  baseDir: string,
  args: string[],
  env: Record<string, string | undefined>
): ResolvedWindowsLaunch | null {
  // Matches standard npm / pnpm / yarn cmd-shim target invocation lines:
  //   "%_prog%"  "%dp0%\node_modules\...\cli.js" %*
  //   "%~dp0\node.exe"  "%~dp0\node_modules\...\cli.js" %*
  //   node  "%~dp0\node_modules\...\cli.js" %*
  const match = content.match(/(?:"%_prog%"|"%~dp0\\?node\.exe"|node)\s+"((?:%~dp0|%dp0%)\\?[^"\r\n]+)"\s+%\*/i)
  if (!match) return null
  const scriptPath = resolve(expandDp0(match[1], baseDir))
  if (isUnc(scriptPath) || SHELL_META.test(scriptPath) || !isFile(scriptPath)) return null
  const nodeTarget = resolveExecutableToken('node', baseDir, env)
  if (!nodeTarget) return null
  return {
    executable: nodeTarget.executable,
    args: [scriptPath, ...args],
    viaCmd: false,
    extraEnv: nodeTarget.extraEnv
  }
}

function parseDirectWrapper(
  content: string,
  baseDir: string,
  args: string[],
  env: Record<string, string | undefined>
): ResolvedWindowsLaunch | null {
  const meaningful: string[] = []
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (/^@(?:echo\s+off|setlocal|endlocal)$/i.test(trimmed)) continue
    if (/^(?:echo\s+off|setlocal|endlocal|rem(?:\s|$)|::|chcp\s+\d+)/i.test(trimmed)) continue
    meaningful.push(trimmed)
  }
  if (meaningful.length !== 1) return null
  const line = meaningful[0].replace(/^@+/, '').trim()
  // Reject complex batch constructs, piping, redirection, or unexpanded env variables (other than %~dp0 / %dp0% / %*).
  const strippedAllowedVars = line.replace(/%~dp0|%dp0%|%\*/gi, '')
  if (/[%!&|^<>]/.test(strippedAllowedVars)) return null
  const tokens = tokenizeSimpleLine(line)
  if (!tokens || tokens.length < 1) return null
  const execTarget = resolveExecutableToken(tokens[0], baseDir, env)
  if (!execTarget) return null
  const resolvedArgs: string[] = []
  for (const token of tokens.slice(1)) {
    if (token === '%*') {
      resolvedArgs.push(...args)
    } else {
      const expanded = expandDp0(token, baseDir)
      if (SHELL_META.test(expanded)) return null
      resolvedArgs.push(expanded)
    }
  }
  return {
    executable: execTarget.executable,
    args: resolvedArgs,
    viaCmd: false,
    extraEnv: execTarget.extraEnv
  }
}

export function resolveWindowsBatchLaunch(
  command: string,
  args: string[],
  env: Record<string, string | undefined> = process.env
): ResolvedWindowsLaunch {
  const batchPath = resolveBatchFile(command, env)
  if (batchPath) {
    try {
      const meta = statSync(batchPath, { throwIfNoEntry: false })
      if (meta?.isFile() && meta.size <= MAX_SHIM_BYTES) {
        const content = readFileSync(batchPath, 'utf8')
        const baseDir = dirname(batchPath)
        const direct = parseDirectWrapper(content, baseDir, args, env) ?? parseNpmShim(content, baseDir, args, env)
        if (direct) return direct
      }
    } catch {
      // Fall through to strict allowlist validation if batch inspection fails.
    }
  }

  // Fallback path for complex/opaque .cmd launchers: enforce a strict character allowlist
  // on both the resolved .cmd path and every argument instead of a loose blocklist.
  const targetCmd = batchPath ?? command
  if (!batchPath || !SAFE_WIN_CMD_PATH.test(targetCmd) || SHELL_META.test(targetCmd)) {
    throw Error('ACP 批处理启动路径不符合安全白名单要求')
  }
  for (const arg of args) {
    if (!arg || !SAFE_FALLBACK_ARG.test(arg) || SHELL_META.test(arg)) {
      throw Error('ACP 批处理启动参数包含不支持的字符')
    }
  }
  return {
    executable: env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', '"' + [targetCmd, ...args].map(part => '"' + part + '"').join(' ') + '"'],
    viaCmd: true
  }
}
