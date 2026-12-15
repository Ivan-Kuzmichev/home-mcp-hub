import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { decryptSecret, encryptSecret } from '../crypto'
import { guardedProxyFetch, proxyOAuthUrl } from './network'
import { TOKEN, listProxySources, proxySource, updateProxyOAuth, type ProxySource } from './store'

const windowMs = 10 * 60_000
const entropy = () => randomBytes(32).toString('base64url')
const stateDigest = (state: string) => createHash('sha256').update(state).digest('hex')
const pack = (value: unknown) => encryptSecret(JSON.stringify(value))
const unpack = <T>(value: string): T => JSON.parse(decryptSecret(value)) as T
const bounded = z.string().min(1).max(2048)
const metadata = z.object({
  issuer: bounded,
  authorization_endpoint: bounded,
  token_endpoint: bounded,
  registration_endpoint: bounded,
  response_types_supported: z.array(z.string()),
  code_challenge_methods_supported: z.array(z.string()),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
})
const protectedResource = z.object({ resource: bounded, authorization_servers: z.array(bounded).length(1) })
const tokens = z.object({
  token_type: z.string().refine((type) => type.toLowerCase() === 'bearer'),
  access_token: z.string().min(1).max(8192).regex(TOKEN),
  refresh_token: z.string().min(1).max(8192).optional(),
  expires_in: z.number().int().positive().max(31_536_000).optional(),
})
type Provider = { issuer: string; tokenEndpoint: string; clientId: string; requireIssuer: boolean }
type Pending = Provider & { stateHash: string; session: string; verifier: string; redirectUri: string; expiresAt: number }
type Grant = Provider & { access: string; refresh?: string; expiresAt?: number }

class RejectedGrant extends Error {}

function atSource(source: ProxySource, value: string) {
  const url = proxyOAuthUrl(value, source.local)
  if (url.origin !== new URL(source.url).origin) throw new Error('OAuth endpoints must share the MCP origin')
  return url
}

function discoveryUrl(base: URL, name: string) {
  const suffix = base.pathname.replace(/\/$/, '')
  return new URL('/.well-known/' + name + suffix, base.origin)
}

async function json(source: ProxySource, url: URL, signal: AbortSignal, makeFetch: typeof guardedProxyFetch, init?: RequestInit) {
  const network = makeFetch(url, source.local, signal)
  try {
    const response = await network.fetcher(url, { ...init, headers: { Accept: 'application/json', ...init?.headers } })
    if (!response.ok) {
      if (response.status === 400 && init?.method === 'POST' && init.body instanceof URLSearchParams) {
        const error: unknown = await response.json().catch(() => undefined)
        if (error && typeof error === 'object' && 'error' in error && error.error === 'invalid_grant') throw new RejectedGrant()
      }
      throw new Error('Upstream OAuth request failed')
    }
    return await response.json() as unknown
  } finally {
    await network.close().catch(() => undefined)
  }
}

export function upstreamCallbackUri(base: string, callbackPath: string) {
  const root = new URL(base)
  if (root.protocol !== 'https:' || root.username || root.password) throw new Error('Set an HTTPS BASE_URL for OAuth')
  return new URL(callbackPath, root.origin).href
}

export async function beginProxyOAuth(source: ProxySource, owner: string, session: string, redirectUri: string, makeFetch = guardedProxyFetch) {
  if (!source.oauth || source.oauth.owner !== owner || !source.enabled) throw new Error('OAuth unavailable')
  const endpoint = atSource(source, source.url)
  if (new URL(redirectUri).origin === endpoint.origin) throw new Error('Use a separate origin for the upstream OAuth server')
  const signal = AbortSignal.timeout(12_000)
  const resource = protectedResource.parse(await json(source, discoveryUrl(endpoint, 'oauth-protected-resource'), signal, makeFetch))
  if (atSource(source, resource.resource).href !== endpoint.href) throw new Error('OAuth resource mismatch')
  const issuer = resource.authorization_servers[0]!
  const issuerUrl = atSource(source, issuer)
  const auth = metadata.parse(await json(source, discoveryUrl(issuerUrl, 'oauth-authorization-server'), signal, makeFetch))
  if (auth.issuer !== issuer || !auth.code_challenge_methods_supported.includes('S256') ||
      !auth.response_types_supported.includes('code') || !auth.token_endpoint_auth_methods_supported?.includes('none')) {
    throw new Error('Unsupported OAuth metadata')
  }
  const authorize = atSource(source, auth.authorization_endpoint)
  const tokenEndpoint = atSource(source, auth.token_endpoint).href
  const register = atSource(source, auth.registration_endpoint)
  const { client_id: clientId } = z.object({ client_id: bounded }).parse(await json(source, register, signal, makeFetch, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Home MCP Hub',
      redirect_uris: [redirectUri],
      response_types: ['code'],
      grant_types: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_method: 'none',
    }),
  }))
  const state = entropy()
  const verifier = entropy()
  const pending: Pending = {
    issuer, tokenEndpoint, clientId, requireIssuer: auth.authorization_response_iss_parameter_supported === true,
    verifier, redirectUri, session, stateHash: stateDigest(state), expiresAt: Date.now() + windowMs,
  }
  if (!updateProxyOAuth(source, { pending: pack(pending) })) throw new Error('OAuth configuration changed')
  authorize.search = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri, resource: endpoint.href,
    state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  }).toString()
  return authorize.href
}

async function exchange(source: ProxySource, provider: Provider, params: Record<string, string>, makeFetch: typeof guardedProxyFetch, previousRefresh?: string): Promise<Grant> {
  const endpoint = atSource(source, provider.tokenEndpoint)
  const body = new URLSearchParams({ client_id: provider.clientId, resource: source.url, ...params })
  const value = tokens.parse(await json(source, endpoint, AbortSignal.timeout(8_000), makeFetch, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  }))
  return {
    issuer: provider.issuer, tokenEndpoint: provider.tokenEndpoint, clientId: provider.clientId,
    requireIssuer: provider.requireIssuer, access: value.access_token, refresh: value.refresh_token ?? previousRefresh,
    expiresAt: value.expires_in === undefined ? undefined : Date.now() + value.expires_in * 1000,
  }
}

export async function finishProxyOAuth(params: URLSearchParams, owner: string, session: string, redirectUri: string, makeFetch = guardedProxyFetch) {
  const state = params.get('state')
  if (!state || !/^[\w-]{43}$/.test(state) || params.getAll('state').length !== 1) return
  const digest = Buffer.from(stateDigest(state), 'hex')
  for (const source of listProxySources()) {
    if (!source.enabled || source.oauth?.owner !== owner || !source.oauth.pending) continue
    let pending: Pending
    try { pending = unpack<Pending>(source.oauth.pending) } catch { continue }
    if (pending.session !== session || pending.redirectUri !== redirectUri || pending.expiresAt <= Date.now() ||
        !timingSafeEqual(digest, Buffer.from(pending.stateHash, 'hex'))) continue
    if (!updateProxyOAuth(source, { pending: undefined })) return
    const consumed = { ...source, oauth: { ...source.oauth, pending: undefined } }
    const code = params.get('code')
    const issuer = params.get('iss')
    if (params.has('error') || !code || !bounded.safeParse(code).success || params.getAll('code').length !== 1 ||
        params.getAll('iss').length > 1 || ((issuer !== null || pending.requireIssuer) && issuer !== pending.issuer)) {
      return { alias: source.alias, connected: false }
    }
    try {
      const grant = await exchange(source, pending, {
        grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: pending.verifier,
      }, makeFetch)
      return { alias: source.alias, connected: updateProxyOAuth(consumed, { grant: pack(grant) }, true) }
    } catch {
      return { alias: source.alias, connected: false }
    }
  }
}

export function disconnectProxyOAuth(source: ProxySource, owner: string) {
  return source.oauth?.owner === owner && updateProxyOAuth(source, { pending: undefined, grant: undefined }, true)
}

// Next can load separate bundles in this process. Serialize rotation for each grant across bundles.
const globalRefresh = globalThis as unknown as { __hubProxyRefresh?: Map<string, Promise<void>> }
const refreshing = (globalRefresh.__hubProxyRefresh ??= new Map())

export async function upstreamAccessToken(source: ProxySource, makeFetch = guardedProxyFetch) {
  if (!source.oauth) return
  const current = proxySource(source.alias)
  if (!current?.enabled || current.revision !== source.revision || current.oauth?.id !== source.oauth.id || !current.oauth.grant) throw new Error('OAuth disconnected')
  const stored = current.oauth.grant
  const grant = unpack<Grant>(stored)
  if (grant.expiresAt === undefined || grant.expiresAt > Date.now() + 15_000) return grant.access
  if (!grant.refresh) {
    if (grant.expiresAt > Date.now()) return grant.access
    updateProxyOAuth(current, { grant: undefined }, true)
    throw new Error('OAuth expired')
  }
  const key = current.oauth.id
  let flight = refreshing.get(key)
  if (!flight) {
    flight = (async () => {
      try {
        const next = await exchange(current, grant, { grant_type: 'refresh_token', refresh_token: grant.refresh! }, makeFetch, grant.refresh)
        // Edits/discovery may update the revision. Rotate only the exact grant that was used.
        const live = proxySource(current.alias)
        if (!live || live.oauth?.id !== key || live.oauth.grant !== stored ||
            live.url !== current.url || live.local !== current.local ||
            !updateProxyOAuth(live, { grant: pack(next) })) throw new Error('OAuth disconnected')
      } catch (error) {
        const live = proxySource(current.alias)
        if (error instanceof RejectedGrant && live && live.oauth?.id === key && live.oauth.grant === stored) {
          updateProxyOAuth(live, { grant: undefined }, true)
        }
        throw error
      }
    })().finally(() => { refreshing.delete(key) })
    refreshing.set(key, flight)
  }
  await flight
  const live = proxySource(current.alias)
  if (!live?.enabled || live.revision !== source.revision || live.oauth?.id !== key || !live.oauth.grant) throw new Error('OAuth configuration changed')
  const next = unpack<Grant>(live.oauth.grant)
  if (next.expiresAt !== undefined && next.expiresAt <= Date.now()) throw new Error('OAuth expired')
  return next.access
}

/** Invalidate the exact rejected token, never a newer token from concurrent rotation.
 * A later request refreshes it; never automatically replay an MCP call. */
export function rejectUpstreamAccessToken(source: ProxySource, token: string) {
  try {
    const current = proxySource(source.alias)
    if (!current?.oauth?.grant || current.oauth.id !== source.oauth?.id || refreshing.has(current.oauth.id)) return
    const grant = unpack<Grant>(current.oauth.grant)
    if (grant.access !== token || grant.expiresAt === 0) return
    if (grant.refresh) {
      updateProxyOAuth(current, { grant: pack({ ...grant, expiresAt: 0 }) })
    } else {
      updateProxyOAuth(current, { grant: undefined }, true)
    }
  } catch {
    // Don't turn the upstream HTTP error into a local storage error.
  }
}
