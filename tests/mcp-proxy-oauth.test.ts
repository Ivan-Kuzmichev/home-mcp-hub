import { createHash } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { setupTempDb } from './helpers'

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), session: vi.fn() }))
vi.mock('@/lib/mcp-proxy/network', async (original) => ({
  ...await original<typeof import('@/lib/mcp-proxy/network')>(),
  guardedProxyFetch: () => ({ fetcher: mocks.fetch, close: async () => {} }),
}))
vi.mock('@/lib/auth', async (original) => ({
  ...await original<typeof import('@/lib/auth')>(),
  getAuth: () => ({ api: { getSession: mocks.session } }),
}))

const cleanup = await setupTempDb()
vi.stubEnv('BASE_URL', 'https://hub.example')
vi.stubEnv('BETTER_AUTH_SECRET', 'synthetic-hub-test-only-secret-012345')
afterAll(() => { cleanup(); vi.unstubAllEnvs() })

const { proxyOAuthUrl, proxyUrl } = await import('@/lib/mcp-proxy/network')
const { discoverProxyTools } = await import('@/lib/mcp-proxy/client')
const { getSetting, setSetting } = await import('@/lib/settings')
const { rpc } = await import('@/lib/mcp/inspect')
const { mcpContext } = await import('@/lib/mcp/context')
const { decideRoute, getPrefix, savePrefix, MCP_PROXY_OAUTH_CALLBACK } = await import('@/lib/prefix')
const { env } = await import('@/lib/env')
const route = await import('@/app/api/mcp-proxy/oauth/callback/route')
const oauth = await import('@/lib/mcp-proxy/oauth')
const store = await import('@/lib/mcp-proxy/store')

const key = 'mcp_proxy_sources_v1'
const issuer = 'https://telegram.example'
const settings = { alias: 'telegram', label: 'Telegram', url: issuer + '/mcp', local: false, enabled: true }
const owner = 'admin-1'
const session = 'session-1'
const redirectUri = oauth.upstreamCallbackUri('https://hub.example', MCP_PROXY_OAUTH_CALLBACK)
const access = 'synthetic-access-token'
const refresh = 'synthetic-refresh-token'
const tool = { name: 'read_chat', inputSchema: { type: 'object' as const } }

function current() { return store.proxySource(settings.alias)! }

function fakeProvider({ expiresIn = 3600, providerOrigin = issuer, tokenEndpoint = providerOrigin + '/token', replyToRefresh }: {
  expiresIn?: number
  providerOrigin?: string
  tokenEndpoint?: string
  replyToRefresh?: () => Promise<Response>
} = {}) {
  const grantForms: URLSearchParams[] = []
  const registrations: unknown[] = []
  const mcpCalls: string[] = []
  const resource = providerOrigin + '/mcp'
  mocks.fetch.mockImplementation(async (url: URL, init?: RequestInit) => {
    expect(url.origin).toBe(providerOrigin)
    switch (url.pathname) {
      case '/.well-known/oauth-protected-resource/mcp':
        return Response.json({ resource, authorization_servers: [providerOrigin] })
      case '/.well-known/oauth-authorization-server':
        return Response.json({
          issuer: providerOrigin, authorization_endpoint: providerOrigin + '/authorize', token_endpoint: tokenEndpoint,
          registration_endpoint: providerOrigin + '/register', response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
          authorization_response_iss_parameter_supported: true,
        })
      case '/register':
        registrations.push(JSON.parse(String(init?.body)))
        return Response.json({ client_id: 'hub-client' }, { status: 201 })
      case '/token': {
        expect(new Headers(init?.headers).get('authorization')).toBeNull()
        const form = new URLSearchParams(String(init?.body))
        grantForms.push(form)
        if (form.get('grant_type') === 'refresh_token') {
          return replyToRefresh?.() ?? Response.json({ token_type: 'Bearer', access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600 })
        }
        expect(form.get('code')).toBe('synthetic-code')
        return Response.json({ token_type: 'Bearer', access_token: access, refresh_token: refresh, expires_in: expiresIn })
      }
      case '/mcp': {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + access)
        const msg = JSON.parse(String(init?.body))
        mcpCalls.push(msg.method)
        if (msg.id === undefined) return new Response(null, { status: 202 })
        const result = msg.method === 'initialize'
          ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fake-telegram', version: '1' } }
          : msg.method === 'tools/list' ? { tools: [tool] }
            : { content: [{ type: 'text', text: 'synthetic chat' }] }
        return Response.json({ jsonrpc: '2.0', id: msg.id, result })
      }
      default: throw new Error('Unexpected request')
    }
  })
  return { grantForms, registrations, mcpCalls }
}

async function start(redirect = redirectUri) {
  const authorize = new URL(await oauth.beginProxyOAuth(current(), owner, session, redirect))
  const params = new URLSearchParams({ state: authorize.searchParams.get('state')!, code: 'synthetic-code', iss: issuer })
  return { authorize, params }
}

async function connect() {
  const { params } = await start()
  expect(await oauth.finishProxyOAuth(params, owner, session, redirectUri)).toEqual({ alias: settings.alias, connected: true })
}

beforeEach(() => {
  setSetting(key, '[]')
  mocks.fetch.mockReset()
  mocks.session.mockReset()
  expect(store.saveProxySettings(settings, false, 'oauth', '', owner)).toBe(true)
})

describe('upstream OAuth', () => {
  it('registers a public client, completes S256, binds state to the admin session, and consumes it once', async () => {
    const { grantForms, registrations } = fakeProvider()
    const { authorize, params } = await start()
    expect(authorize.origin).toBe(issuer)
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256')
    expect(authorize.searchParams.get('scope')).toBeNull()
    expect(registrations).toEqual([expect.objectContaining({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' })])
    expect(getSetting(key)).not.toContain(params.get('state')!)
    expect(await oauth.finishProxyOAuth(params, 'non-owner', session, redirectUri)).toBeUndefined()
    expect(await oauth.finishProxyOAuth(params, owner, 'other-session', redirectUri)).toBeUndefined()
    expect(grantForms).toHaveLength(0)
    expect(await oauth.finishProxyOAuth(params, owner, session, redirectUri)).toMatchObject({ connected: true })
    expect(await oauth.finishProxyOAuth(params, owner, session, redirectUri)).toBeUndefined()
    expect(grantForms).toHaveLength(1)
    const form = grantForms[0]!
    expect(form.get('resource')).toBe(settings.url)
    expect(form.get('redirect_uri')).toBe(redirectUri)
    expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(authorize.searchParams.get('code_challenge'))
    expect(current().oauth?.pending).toBeUndefined()
    expect(current().oauth?.grant).toMatch(/^v1:/)
    expect(getSetting(key)).not.toContain(access)
    expect(getSetting(key)).not.toContain(refresh)
  })

  it('discovers, connects and lists MCP tools over opt-in LAN HTTP with an HTTPS Hub callback', async () => {
    const providerOrigin = 'http://192.168.10.12:8080'
    expect(store.saveProxySettings({ ...settings, url: providerOrigin + '/mcp', local: true }, true, 'oauth', '', owner)).toBe(true)
    const { grantForms, registrations, mcpCalls } = fakeProvider({ providerOrigin })
    const { authorize, params } = await start()
    params.set('iss', providerOrigin)
    expect(authorize.origin).toBe(providerOrigin)
    expect(registrations).toEqual([expect.objectContaining({ redirect_uris: [redirectUri] })])
    expect(await oauth.finishProxyOAuth(params, owner, session, redirectUri)).toMatchObject({ connected: true })
    expect(grantForms[0]?.get('resource')).toBe(providerOrigin + '/mcp')
    expect(await discoverProxyTools(current())).toEqual([tool])
    expect(mcpCalls).toContain('tools/list')
  })

  it('allows OAuth HTTP only for opt-in private IP literals; Bearer and the Hub callback still require HTTPS', () => {
    const lan = 'http://192.168.1.10:8080/mcp'
    expect(proxyOAuthUrl(lan, true).href).toBe(lan)
    expect(proxyOAuthUrl('http://[fd00::12]:8080/mcp', true).protocol).toBe('http:')
    expect(() => proxyOAuthUrl(lan, false)).toThrow()
    for (const host of ['telegram.home.arpa', '8.8.8.8', '127.0.0.1', 'localhost', '169.254.169.254', '[::1]']) {
      expect(() => proxyOAuthUrl('http://' + host + '/mcp', true)).toThrow()
    }
    expect(() => proxyUrl(lan, true, true)).toThrow('HTTPS required')
    expect(() => oauth.upstreamCallbackUri('http://192.168.1.20', MCP_PROXY_OAUTH_CALLBACK)).toThrow('HTTPS BASE_URL')
  })

  it('refuses cross-origin metadata before sending any registration or token requests', async () => {
    const { registrations, grantForms } = fakeProvider({ tokenEndpoint: 'https://elsewhere.example/token' })
    await expect(start()).rejects.toThrow('share the MCP origin')
    expect(registrations).toHaveLength(0)
    expect(grantForms).toHaveLength(0)
  })

  it('accepts a failed or wrong-issuer callback only to consume its state, without sending its code', async () => {
    const { grantForms } = fakeProvider()
    const { params } = await start()
    params.set('iss', 'https://wrong.example')
    expect(await oauth.finishProxyOAuth(params, owner, session, redirectUri)).toMatchObject({ connected: false })
    params.set('iss', issuer)
    expect(await oauth.finishProxyOAuth(params, owner, session, redirectUri)).toBeUndefined()
    expect(grantForms).toHaveLength(0)
  })

  it('serializes refresh rotation, retaining approvals but not plaintext', async () => {
    const { grantForms } = fakeProvider({ expiresIn: 1 })
    await connect()
    expect(store.saveProxyDiscovery(settings.alias, current().revision, [tool])).toBe(true)
    expect(store.saveAllowedProxyTools(settings.alias, current().revision, [tool.name])).toBe(true)
    // Older versions only look at these root fields. They must never expose OAuth tools.
    expect(JSON.parse(getSetting(key)!)[0]).toMatchObject({ tools: [], allowed: [] })
    const saved = current()
    expect(await Promise.all([oauth.upstreamAccessToken(saved), oauth.upstreamAccessToken(saved)])).toEqual(['rotated-access', 'rotated-access'])
    expect(grantForms).toHaveLength(2)
    expect(grantForms[1]?.get('refresh_token')).toBe(refresh)
    expect(current().revision).toBe(saved.revision)
    expect(current().allowed).toEqual([tool.name])
    expect(getSetting(key)).not.toContain('rotated-refresh')
  })

  it('refreshes for the next request when access is rejected early', async () => {
    const { grantForms } = fakeProvider()
    await connect()
    const source = current()
    expect(await oauth.upstreamAccessToken(source)).toBe(access)
    oauth.rejectUpstreamAccessToken(source, access)
    expect(await oauth.upstreamAccessToken(source)).toBe('rotated-access')
    oauth.rejectUpstreamAccessToken(source, access)
    expect(await oauth.upstreamAccessToken(source)).toBe('rotated-access')
    expect(grantForms).toHaveLength(2)
  })

  it('invalidates pending OAuth state when the source changes', async () => {
    const { grantForms } = fakeProvider()
    const { params } = await start()
    expect(store.saveProxySettings({ ...settings, url: issuer + '/changed' }, true, 'oauth', '', owner)).toBe(true)
    expect(await oauth.finishProxyOAuth(params, owner, session, redirectUri)).toBeUndefined()
    expect(grantForms).toHaveLength(0)
  })

  it('discards an in-flight refresh after disconnect, clearing approvals', async () => {
    let finish!: (response: Response) => void
    fakeProvider({ expiresIn: 1, replyToRefresh: () => new Promise((resolve) => { finish = resolve }) })
    await connect()
    expect(store.saveProxyDiscovery(settings.alias, current().revision, [tool])).toBe(true)
    expect(store.saveAllowedProxyTools(settings.alias, current().revision, [tool.name])).toBe(true)
    const pending = oauth.upstreamAccessToken(current())
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    expect(oauth.disconnectProxyOAuth(current(), 'other-user')).toBe(false)
    expect(oauth.disconnectProxyOAuth(current(), owner)).toBe(true)
    finish(Response.json({ token_type: 'Bearer', access_token: 'late-access' }))
    await expect(pending).rejects.toThrow('OAuth disconnected')
    expect(current().oauth?.grant).toBeUndefined()
    expect(current().allowed).toEqual([])
  })

  it('does not advertise or call the tool for another subject or a request without a subject', async () => {
    const { mcpCalls } = fakeProvider()
    await connect()
    expect(store.saveProxyDiscovery(settings.alias, current().revision, [tool])).toBe(true)
    expect(store.saveAllowedProxyTools(settings.alias, current().revision, [tool.name])).toBe(true)
    const name = 'telegram__read_chat'
    const list = async () => (await rpc<{ tools: { name: string }[] }>('tools/list')).tools.map((value) => value.name)
    const invoke = () => rpc<{ isError?: boolean }>('tools/call', { name, arguments: {} })
    const run = <T>(subject: string, fn: () => T) => mcpContext.run({ clientId: 'test', ip: null, subject }, fn)
    expect(await list()).not.toContain(name)
    expect(await run('other-user', list)).not.toContain(name)
    await expect(run('other-user', invoke)).rejects.toThrow()
    expect(mcpCalls).toEqual([])
    expect(await run(owner, list)).toContain(name)
    expect(await run(owner, invoke)).not.toHaveProperty('isError', true)
    expect(mcpCalls).toContain('tools/call')
  })

  it('only exposes the exact public callback and returns without leaking the prefix for an unauthenticated request', async () => {
    fakeProvider()
    const callback = oauth.upstreamCallbackUri(env().BASE_URL, MCP_PROXY_OAUTH_CALLBACK)
    const { params } = await start(callback)
    savePrefix('TestPrefix1234')
    const prefix = getPrefix()
    expect(decideRoute(MCP_PROXY_OAUTH_CALLBACK, prefix)).toEqual({ type: 'pass' })
    expect(decideRoute(MCP_PROXY_OAUTH_CALLBACK + '/x', prefix)).toEqual({ type: 'notFound' })
    expect(decideRoute('/' + prefix + MCP_PROXY_OAUTH_CALLBACK, prefix)).toEqual({ type: 'notFound' })
    const request = () => new Request(callback + '?' + params)
    mocks.session.mockResolvedValueOnce(null)
    const denied = await route.GET(request())
    expect(denied.status).toBe(400)
    expect(denied.headers.get('Location')).toBeNull()
    expect(await denied.text()).not.toContain(prefix)
    mocks.session.mockResolvedValue({ user: { id: owner, twoFactorEnabled: true }, session: { id: session } })
    const accepted = await route.GET(request())
    expect(accepted.status).toBe(303)
    expect(accepted.headers.get('Cache-Control')).toBe('no-store')
    expect(new URL(accepted.headers.get('Location')!).pathname).toBe('/' + prefix + '/admin/mcp-proxy')
    expect((await route.GET(request())).status).toBe(400)
  })
})
