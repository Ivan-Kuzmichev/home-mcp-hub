import { lookup, type LookupAddress, type LookupOptions } from 'node:dns'
import { isIP } from 'node:net'
import { Agent, fetch as undiciFetch } from 'undici'
import { isPrivateAddress } from '../scripts/net'

const RESPONSE_LIMIT = 2 * 1024 * 1024
const REQUEST_LIMIT = 256 * 1024

function allowedAddress(address: string, local: boolean, cleartext: boolean) {
  const ip = address.toLowerCase().replace(/^::ffff:/, '')
  // Local opt-in covers RFC1918, CGNAT and ULA only; never loopback, link-local or metadata.
  const allowedLocal = /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip) || /^(fc|fd)[\da-f]{2}:/.test(ip)
  // Refuse special/routed-through-IPv4 IPv6 addresses. Global unicast only, except ULA above.
  const publicIp = isIP(ip) === 6 ? /^[23][\da-f]{3}:/i.test(ip) && !/^(2001:(?:0*:|db8:)|2002:)/i.test(ip) : isIP(ip) === 4 && !isPrivateAddress(ip)
  return (local && allowedLocal) || (!cleartext && publicIp)
}

export function proxyUrl(raw: string, local: boolean, authenticated: boolean) {
  const url = new URL(raw)
  if (url.username || url.password || url.search || url.hash) throw new Error('Invalid MCP URL')
  if (url.protocol !== 'https:' && (url.protocol !== 'http:' || !local || authenticated)) throw new Error('HTTPS required')
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost')) throw new Error('Invalid MCP host')
  if (isIP(host) && !allowedAddress(host, local, url.protocol === 'http:')) throw new Error('Address not allowed')
  return url
}

/** HTTP OAuth is a per-source LAN exception. A literal private address avoids DNS
 * decisions made independently by the Hub and the user's browser. */
export function proxyOAuthUrl(raw: string, local: boolean) {
  const url = proxyUrl(raw, local, false)
  if (url.protocol === 'http:' && !isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
    throw new Error('HTTP OAuth requires a literal private IP address')
  }
  return url
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void

export function guardedProxyFetch(url: URL, local: boolean, signal: AbortSignal) {
  const agent = new Agent({
    connect: {
      lookup: (hostname: string, options: LookupOptions, callback: LookupCallback) => {
        lookup(hostname, { ...options, all: true }, (error, addresses) => {
          if (error) return callback(error, '')
          if (!addresses.length || addresses.some((a) => !allowedAddress(a.address, local, url.protocol === 'http:'))) {
            return callback(Object.assign(new Error('MCP address not allowed'), { code: 'EPOLICY' }), '')
          }
          if (options.all) return callback(null, addresses)
          callback(null, addresses[0]!.address, addresses[0]!.family)
        })
      },
    },
  })
  const fetcher: typeof fetch = async (target, init) => {
    const raw = typeof target === 'string' || target instanceof URL ? target : target.url
    if (new URL(raw).href !== url.href) throw new Error('MCP endpoint changed')
    if (typeof init?.body === 'string' && Buffer.byteLength(init.body) > REQUEST_LIMIT) throw new Error('MCP request too large')
    const request = await undiciFetch(url, {
      ...(init as Parameters<typeof undiciFetch>[1]),
      signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      dispatcher: agent,
      redirect: 'error',
    })
    let bytes = 0
    const body = (request.body as unknown as ReadableStream<Uint8Array> | null)?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength
        if (bytes > RESPONSE_LIMIT) controller.error(new Error('MCP response too large'))
        else controller.enqueue(chunk)
      },
    }))
    return new Response(body, { status: request.status, statusText: request.statusText, headers: Array.from(request.headers.entries()) })
  }
  return { fetcher, close: () => agent.destroy() }
}
