import { Resolver, lookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { checkServerIdentity, type TLSSocket } from 'node:tls'
import { domainToASCII } from 'node:url'
import { isPrivateOrReservedIp } from '@/lib/webhooks/ssrf'

export const dnsTypes = ['A', 'AAAA', 'CNAME', 'NS', 'MX', 'TXT', 'SOA', 'CAA'] as const
export type DnsType = typeof dnsTypes[number]
const publicResolvers = [['Cloudflare', '1.1.1.1'], ['Google', '8.8.8.8'], ['Quad9', '9.9.9.9']] as const
const allowedHeaders = ['content-type', 'server', 'cache-control', 'retry-after', 'strict-transport-security'] as const
const redirectCodes = new Set([301, 302, 303, 307, 308])
const allowedProblems = new Set(['ENOTFOUND','ENODATA','ENODOMAIN','ETIMEDOUT','ETIMEOUT','ESERVFAIL','EREFUSED',
  'EAI_AGAIN','ECONNREFUSED','ECONNRESET','ENETUNREACH','ERR_TLS_CERT_ALTNAME_INVALID','CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT','SELF_SIGNED_CERT_IN_CHAIN','UNABLE_TO_VERIFY_LEAF_SIGNATURE','CERT_NOT_YET_VALID',
  'BLOCKED_ADDRESS','UNSUPPORTED_REDIRECT','REDIRECT_LIMIT'])

export function publicHostname(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 253 || /[\s%/@:?#\\]/u.test(input.trim())) return null
  const host = domainToASCII(input.trim().toLowerCase().replace(/\.$/, ''))
  if (!host || isIP(host) || !host.includes('.') || /\.(?:local|localhost|internal|test|invalid|onion|example|lan|home|arpa)$/i.test(host)) return null
  return host.split('.').every(label => /^(?!-)[a-z0-9-]{1,63}(?<!-)$/.test(label)) ? host : null
}

function publicAddress(address: string) {
  const family = isIP(address)
  return Boolean(family && !isPrivateOrReservedIp(address) && (family === 4 ||
    (/^[23][a-f0-9]{3}:/i.test(address) && !/^(2002|3fff):/i.test(address))))
}

function problem(error: unknown) {
  const code = (error as { code?: string })?.code
  if (code === 'ENOTFOUND' || code === 'ENODOMAIN') return 'NXDOMAIN'
  if (code === 'ENODATA') return 'EMPTY'
  if (code === 'ETIMEOUT' || code === 'ETIMEDOUT' || code === 'ABORT_ERR') return 'TIMEOUT'
  if (code === 'ESERVFAIL') return 'SERVFAIL'
  if (code === 'EREFUSED') return 'REFUSED'
  return code && allowedProblems.has(code) ? code : 'UNAVAILABLE'
}

async function dnsQuery(host: string, type: DnsType, name: string, server: string) {
  const checkedAt = new Date().toISOString()
  try {
    const resolver = new Resolver({ timeout: 1_600, tries: 1 })
    resolver.setServers([server])
    const raw = await (type === 'A' ? resolver.resolve4(host, { ttl: true })
      : type === 'AAAA' ? resolver.resolve6(host, { ttl: true }) : resolver.resolve(host, type))
    // Bound and sanitize resolver output. TXT values stay available to staff
    // in DNS-only reports and never enter the customer-facing summary.
    const values = (Array.isArray(raw) ? raw : [raw]).slice(0, 16).map(row => {
      if (typeof row === 'object' && row && 'address' in row && 'ttl' in row) {
        return { value: publicAddress(String(row.address)) ? String(row.address) : '[non-public address]', ttl: Number(row.ttl) }
      }
      const value = Array.isArray(row) ? row.join('') : typeof row === 'string' ? row : JSON.stringify(row)
      return { value: value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 512), ttl: null }
    })
    return { hostname: host, resolver: name, type, status: values.length ? 'OK' : 'EMPTY', checkedAt, records: values }
  } catch (error) {
    return { hostname: host, resolver: name, type, status: problem(error), checkedAt, records: [] }
  }
}

export async function lookupPublicDns(host: string, type: DnsType) {
  if (publicHostname(host) !== host || !dnsTypes.includes(type)) throw new Error('Invalid public DNS query')
  const replies = await Promise.all(publicResolvers.map(([name, server]) => dnsQuery(host, type, name, server)))
  const comparable = replies.filter(reply => ['OK','EMPTY','NXDOMAIN'].includes(reply.status))
  const disagreement = new Set(comparable.map(reply => JSON.stringify([reply.status, reply.records.map(record => record.value).sort()]))).size > 1
  return { replies, disagreement }
}

function blocked(code: string) { return Object.assign(new Error('Website diagnostic stopped'), { code }) }

function checkUrl(url: URL) {
  if (!['https:', 'http:'].includes(url.protocol) || url.port || url.username || url.password || url.search || url.hash ||
    publicHostname(url.hostname) !== url.hostname || url.pathname.length > 1024) throw blocked('UNSUPPORTED_REDIRECT')
  return url
}

const elapsed = (start: number) => Math.round(performance.now() - start)

async function addressFor(host: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const deadline = Promise.withResolvers<never>()
  const abort = () => deadline.reject(blocked('ETIMEDOUT'))
  signal.addEventListener('abort', abort, { once: true })
  try {
    const addresses = await Promise.race([lookup(host, { all: true }), deadline.promise])
    if (!addresses.length || addresses.some(item => !publicAddress(item.address))) throw blocked('BLOCKED_ADDRESS')
    return addresses.find(item => item.family === 4) ?? addresses[0]
  } finally { signal.removeEventListener('abort', abort) }
}

type Certificate = { expiresAt: string; valid: true }
type HttpHop = {
  origin: string; status: number; headers: Partial<Record<typeof allowedHeaders[number], string>>
  certificate: Certificate | null; dnsMs: number; tcpMs: number | null; tlsMs: number | null; firstByteMs: number; totalMs: number
}

async function head(url: URL, signal: AbortSignal): Promise<{ hop: HttpHop; redirect?: string }> {
  checkUrl(url)
  const start = performance.now()
  const address = await addressFor(url.hostname, signal)
  const dnsMs = elapsed(start)
  const socketStart = performance.now()
  let tcpMs: number | null = null
  let tlsMs: number | null = null
  let certificate: Certificate | null = null
  return new Promise((resolve, reject) => {
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest
    const req = request({ protocol: url.protocol, hostname: address.address, family: address.family,
      path: url.pathname, method: 'HEAD', agent: false, signal, maxHeaderSize: 16_384,
      headers: { Host: url.hostname, 'User-Agent': 'Bisup-Website-Status/1.0', Connection: 'close' },
      ...(url.protocol === 'https:' ? { servername: url.hostname, rejectUnauthorized: true,
        checkServerIdentity: (_: string, cert: Parameters<typeof checkServerIdentity>[1]) => checkServerIdentity(url.hostname, cert) } : {}),
    }, res => {
      const firstByteMs = elapsed(start)
      const status = res.statusCode ?? 0
      const headers: HttpHop['headers'] = {}
      for (const key of allowedHeaders) {
        const value = res.headers[key]
        if (typeof value === 'string') headers[key] = value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 240)
      }
      res.destroy()
      resolve({ hop: { origin: url.origin, status, headers, certificate, dnsMs, tcpMs, tlsMs, firstByteMs, totalMs: elapsed(start) },
        redirect: redirectCodes.has(status) ? res.headers.location : undefined })
    })
    req.once('socket', socket => {
      socket.once('connect', () => { tcpMs = elapsed(socketStart) })
      if (url.protocol === 'https:') socket.once('secureConnect', () => {
        tlsMs = Math.max(0, elapsed(socketStart) - (tcpMs ?? 0))
        const expires = Date.parse((socket as TLSSocket).getPeerCertificate().valid_to)
        if (Number.isFinite(expires)) certificate = { valid: true, expiresAt: new Date(expires).toISOString() }
      })
    })
    req.once('error', reject)
    req.end()
  })
}

export async function checkPublicHttp(host: string) {
  if (publicHostname(host) !== host) throw new Error('Invalid public hostname')
  const requestedUrl = `https://${host}/`
  const start = performance.now()
  const signal = AbortSignal.timeout(7_000)
  const hops: HttpHop[] = []
  let url = new URL(requestedUrl)
  try {
    for (let index = 0; index < 4; index++) {
      const result = await head(url, signal)
      hops.push(result.hop)
      if (!result.redirect) return { requestedUrl, finalOrigin: url.origin, hops, error: null, totalMs: elapsed(start) }
      const next = URL.parse(result.redirect, url)
      if (!next || (url.protocol === 'https:' && next.protocol === 'http:')) throw blocked('UNSUPPORTED_REDIRECT')
      // Follow only the same website and its conventional www alias.
      if (next.hostname.replace(/^www\./, '') !== host.replace(/^www\./, '')) throw blocked('UNSUPPORTED_REDIRECT')
      url = checkUrl(next)
    }
    throw blocked('REDIRECT_LIMIT')
  } catch (error) {
    return { requestedUrl, finalOrigin: hops.at(-1)?.origin ?? null, hops, error: problem(error), totalMs: elapsed(start) }
  }
}

export async function inspectPublicWebsite(host: string) {
  if (publicHostname(host) !== host) throw new Error('Invalid public hostname')
  const [dns, nameservers, mail, http] = await Promise.all([
    lookupPublicDns(host, 'A'), dnsQuery(host, 'NS', ...publicResolvers[0]),
    dnsQuery(host, 'MX', ...publicResolvers[0]), checkPublicHttp(host),
  ])
  return { hostname: host, checkedAt: new Date().toISOString(), dns, nameservers, mail, http }
}

export type WebsiteReport = Awaited<ReturnType<typeof inspectPublicWebsite>>
