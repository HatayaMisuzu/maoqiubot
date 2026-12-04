import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

const blockedHosts = new Set(['metadata', 'metadata.google.internal', 'instance-data'])
const blockedMetadataAddresses = new Set([
  '169.254.169.254', // AWS, GCP, Azure, and several other common metadata endpoints
  '169.254.170.2', // AWS ECS task credentials
  '169.254.0.23', // Tencent Cloud
  '100.100.100.200', // Alibaba Cloud
  'fd00:ec2::254' // AWS IPv6 IMDS
])

function isMetadataAddress(address) {
  const value = address.toLowerCase().split('%')[0]
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value)
  if (mapped) return isMetadataAddress(mapped[1])
  return blockedMetadataAddresses.has(value)
}

function isPrivateAddress(address) {
  if (isIP(address) === 4) {
    const p = address.split('.').map(Number)
    return p[0] === 0 || p[0] === 10 || p[0] === 127 || p[0] >= 224 ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
      (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && (p[1] === 168 || p[1] === 0 && p[2] === 0 || p[1] === 0 && p[2] === 2)) ||
      (p[0] === 198 && (p[1] === 18 || p[1] === 19 || p[1] === 51 && p[2] === 100)) ||
      (p[0] === 203 && p[1] === 0 && p[2] === 113)
  }
  const value = address.toLowerCase().split('%')[0]
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value)
  if (mapped) return isPrivateAddress(mapped[1])
  return !/^[23][0-9a-f]{3}:/.test(value) || value.startsWith('2001:db8:')
}

function exactAuthorization(input) {
  if (typeof input.url !== 'string' || input.url.length > 2048) throw new Error('url 必须是有限长度的文本')
  if (!Array.isArray(input.allowedUrls) || input.allowedUrls.length === 0 || input.allowedUrls.length > 64 ||
      input.allowedUrls.some(value => typeof value !== 'string' || value.length > 2048))
    throw new Error('必须提供非空 allowedUrls 精确 URL 白名单')
  const target = new URL(input.url)
  if (target.username || target.password || target.search || target.hash || target.pathname.length > 256 ||
      target.pathname.includes('\\') || /%(?:2f|5c)/i.test(target.pathname) ||
      target.pathname.split('/').some(part => part === '.' || part === '..'))
    throw new Error('URL 不得包含凭据、查询、片段、路径穿越或编码分隔符')
  const host = target.hostname.toLowerCase().replace(/\.$/, '')
  if (!['https:', 'http:'].includes(target.protocol) || blockedHosts.has(host) ||
      target.hostname === '169.254.169.254' || target.hostname === '169.254.170.2')
    throw new Error('只支持明确授权的 HTTP(S) 来源')
  if (target.protocol === 'http:' && !input.allowPrivateNetwork)
    throw new Error('HTTP 仅允许在明确授权的私网配置中使用')
  const allowed = input.allowedUrls.map(value => new URL(value).href)
  if (!allowed.includes(target.href)) throw new Error('目标 URL 不在精确授权列表内')
  return target
}

async function resolvePinned(hostname, { allowPrivateNetwork, lookupHost = lookup } = {}) {
  const literal = hostname.replace(/^\[|\]$/g, '')
  const rows = isIP(literal) ? [{ address: literal, family: isIP(literal) }] : await lookupHost(literal, { all: true, verbatim: true })
  if (!rows.length) throw new Error('DNS 没有返回地址')
  if (rows.some(row => !isIP(row.address) || isMetadataAddress(row.address) ||
      isPrivateAddress(row.address) && !allowPrivateNetwork))
    throw new Error('DNS 结果包含云元数据、未授权私网或保留地址')
  return rows
}

function performGet(url, addresses, signal, timeoutMs, maxBytes) {
  let timer
  let abort
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? httpsRequest : httpRequest
    const controller = new AbortController()
    timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs)
    abort = () => controller.abort(signal.reason)
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
    const selected = addresses.find(row => row.family === 4) ?? addresses[0]
    const req = transport(url, {
      method: 'GET',
      signal: controller.signal,
      agent: false,
      lookup(_hostname, options, callback) {
        if (options.all) callback(null, addresses)
        else callback(null, selected.address, selected.family)
      },
      headers: { accept: 'application/json, text/plain;q=0.9, */*;q=0.1', 'user-agent': 'Maoqiu-Service-Connect/1.0' }
    }, response => {
      const status = response.statusCode ?? 0
      const location = response.headers.location
      if (status >= 300 && status < 400 && location) {
        response.destroy()
        reject(new Error('诊断请求拒绝重定向'))
        return
      }
      let size = 0
      response.on('data', chunk => {
        size += chunk.length
        if (size > maxBytes) {
          req.destroy(new Error('响应超过字节上限'))
          return
        }
      })
      response.once('end', () => {
        const socket = response.socket
        resolve({
          status,
          ok: status >= 200 && status < 400,
          bytes: size,
          tls: url.protocol === 'https:' ? {
            authorized: socket.authorized === true,
            protocol: socket.getProtocol?.() ?? null,
            authorizationError: socket.authorizationError ? String(socket.authorizationError) : null,
            certificateValidTo: socket.getPeerCertificate?.()?.valid_to ?? null
          } : null
        })
      })
      response.once('error', reject)
    })
    req.once('error', reject)
    req.end()
  }).finally(() => {
    clearTimeout(timer)
    if (abort) signal?.removeEventListener('abort', abort)
  })
}

/**
 * Independent C backend only. The host SDK does not provide a network authorization
 * or credential proxy, so this function is deliberately not registered as a host tool.
 */
export async function diagnoseEndpoint(input, options = {}) {
  const url = exactAuthorization(input)
  const timeoutMs = boundedInteger(input.timeoutMs, 5000, 250, 15000, 'timeoutMs')
  const maxBytes = boundedInteger(input.maxBytes, 32768, 1024, 262144, 'maxBytes')
  const addresses = await resolvePinned(url.hostname, {
    allowPrivateNetwork: input.allowPrivateNetwork === true,
    lookupHost: options.lookupHost
  })
  const result = await performGet(url, addresses, input.signal ?? new AbortController().signal, timeoutMs, maxBytes)
  return { origin: url.origin, resolvedAddresses: addresses.map(row => row.address), ...result }
}

function boundedInteger(value, fallback, min, max, label) {
  const number = value === undefined ? fallback : Number(value)
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error(label + ' 超出允许范围')
  return number
}

export async function resolveAuthorizedHost(input, options = {}) {
  const url = exactAuthorization(input)
  const addresses = await resolvePinned(url.hostname, {
    allowPrivateNetwork: input.allowPrivateNetwork === true,
    lookupHost: options.lookupHost
  })
  return { url: url.href, addresses: addresses.map(row => row.address) }
}
