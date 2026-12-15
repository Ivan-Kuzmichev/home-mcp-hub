import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { setupTempDb } from './helpers'

const upstream = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('@/lib/mcp-proxy/network', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/mcp-proxy/network')>(),
  guardedProxyFetch: () => ({ fetcher: upstream.fetch, close: async () => {} }),
}))

const cleanup = await setupTempDb()
const { getSetting, setSetting } = await import('@/lib/settings')
const { rpc } = await import('@/lib/mcp/inspect')
const { getDb, schema } = await import('@/lib/db')
const { discoverProxyTools } = await import('@/lib/mcp-proxy/client')
const { proxyUrl } = await import('@/lib/mcp-proxy/network')
const store = await import('@/lib/mcp-proxy/store')
afterAll(cleanup)

const key = 'mcp_proxy_sources_v1'
const token = 'demo-test-only-token'
const settings = { alias: 'memory', label: 'Memory', url: 'https://memory.example/mcp', local: false, enabled: true }
const read = { name: 'search', description: 'Search', inputSchema: { type: 'object' as const, properties: { query: { type: 'string' } }, required: ['query'] }, annotations: { readOnlyHint: true } }
const remove = { name: 'delete', inputSchema: { type: 'object' as const }, annotations: { destructiveHint: true } }

function mockMcp({ changed = false, reject = false, tools }: { changed?: boolean; reject?: boolean; tools?: typeof read[] } = {}) {
  const calls: { method: string; args?: unknown; auth: string | null }[] = []
  upstream.fetch.mockImplementation(async (_url: URL, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('authorization')
    if (init?.method !== 'POST') return new Response(null, { status: 405 })
    const msg = JSON.parse(String(init.body))
    calls.push({ method: msg.method, args: msg.params, auth })
    if (reject) return new Response(token, { status: 401 })
    if (msg.id === undefined) return new Response(null, { status: 202 })
    const result = msg.method === 'initialize'
      ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'test-mcp', version: '1' } }
      : msg.method === 'tools/list'
        ? msg.params?.cursor ? { tools: [remove] } : { tools: tools ?? [changed ? { ...read, description: 'Changed' } : read], nextCursor: 'second' }
        : { content: [{ type: 'text', text: `test result with ${token}` }], structuredContent: { token }, _meta: { private: token } }
    return Response.json({ jsonrpc: '2.0', id: msg.id, result })
  })
  return calls
}

async function setupApproved() {
  expect(store.saveProxySettings(settings, false, 'bearer', token)).toBe(true)
  const source = store.proxySource('memory')!
  const tools = await discoverProxyTools(source)
  expect(tools.map((tool) => tool.name)).toEqual(['search', 'delete'])
  expect(store.saveProxyDiscovery(source.alias, source.revision, tools)).toBe(true)
  return store.proxySource('memory')!
}

beforeEach(() => {
  setSetting(key, '[]')
  upstream.fetch.mockReset()
})

describe('MCP Proxy', () => {
  it('encrypts the token and invalidates selections on credential and endpoint changes', async () => {
    mockMcp()
    const source = await setupApproved()
    expect(getSetting(key)).not.toContain(token)
    expect(source.secret).toMatch(/^v1:/)
    expect(store.proxyToken(source)).toBe(token)
    expect(store.saveAllowedProxyTools('memory', source.revision, ['search', 'unknown'])).toBe(true)
    expect(store.saveProxySettings({ ...settings, label: 'New label' }, true, 'bearer', '')).toBe(true)
    expect(store.proxySource('memory')!.allowed).toEqual(['search'])
    expect(store.saveProxySettings({ ...settings, url: 'https://different.example/mcp' }, true, 'bearer', '')).toBe(false)
    expect(store.saveProxySettings(settings, true, 'bearer', 'rotated-token')).toBe(true)
    expect(store.proxySource('memory')!.allowed).toEqual([])
  })

  it('lists only approved tools and routes an authorized call with a separate token', async () => {
    const calls = mockMcp()
    const source = await setupApproved()
    const list = () => rpc<{ tools: { name: string }[] }>('tools/list')
    expect((await list()).tools.map((tool) => tool.name)).not.toContain('memory__search')

    expect(store.saveAllowedProxyTools('memory', source.revision, ['search'])).toBe(true)
    const tools = (await list()).tools
    expect(tools.find((tool) => tool.name === 'memory__search')).toMatchObject({
      inputSchema: read.inputSchema, annotations: { readOnlyHint: true }, _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['hub'] }] },
    })
    expect(tools.map((tool) => tool.name)).not.toContain('memory__delete')

    const result = await rpc('tools/call', { name: 'memory__search', arguments: { query: 'private-test-query' } })
    expect(result).toMatchObject({ content: [{ type: 'text', text: 'test result with [redacted]' }] })
    expect(JSON.stringify(result)).not.toContain(token)
    expect(calls.every((call) => call.auth === `Bearer ${token}`)).toBe(true)
    expect(calls.filter((call) => call.method === 'tools/call')).toMatchObject([{ args: { name: 'search', arguments: { query: 'private-test-query' } } }])

    const journal = getDb().select().from(schema.toolCall).all().find((row) => row.tool === 'memory__search')
    expect(journal).toMatchObject({ argsRedacted: '—', resultSummary: null, error: null })
    expect(store.saveProxySettings({ ...settings, enabled: false }, true, 'bearer', '')).toBe(true)
    expect((await list()).tools.map((tool) => tool.name)).not.toContain('memory__search')
  })

  it('publishes and calls tools with Telegram-sized descriptions without leaking clipped credentials', async () => {
    const description = 'Read chat history. '.repeat(225)
    const calls = mockMcp({ tools: [
      { ...read, name: 'get_messages', description },
      { ...read, name: 'search_messages', description: 's'.repeat(7000) },
      { ...read, name: 'leak', description: 'x'.repeat(7000) + token },
    ] })
    const config = { ...settings, alias: 'tg', label: 'Telegram' }
    expect(store.saveProxySettings(config, false, 'bearer', token)).toBe(true)
    const source = store.proxySource('tg')!
    const tools = await discoverProxyTools(source)
    expect(tools.map((tool) => tool.name)).toEqual(['get_messages', 'search_messages', 'delete'])
    expect(tools[0]?.description).toBe(description)
    expect(tools[1]?.description).toBe('s'.repeat(5999) + '…')
    expect(store.saveProxyDiscovery(source.alias, source.revision, tools)).toBe(true)
    const discovered = store.proxySource('tg')!
    expect(store.saveAllowedProxyTools('tg', discovered.revision, ['get_messages', 'search_messages'])).toBe(true)

    const result = await rpc<{ tools: { name: string }[] }>('tools/list')
    expect(result.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['tg__get_messages', 'tg__search_messages']))
    const reply = await rpc('tools/call', { name: 'tg__get_messages', arguments: { query: 'example' } })
    expect(reply).toMatchObject({ content: [{ type: 'text', text: 'test result with [redacted]' }] })
    expect(calls.filter((call) => call.method === 'tools/call')).toMatchObject([{ args: { name: 'get_messages', arguments: { query: 'example' } } }])
  })

  it('fails closed on upstream changes and isolates an unauthorized upstream', async () => {
    mockMcp()
    const source = await setupApproved()
    store.saveAllowedProxyTools('memory', source.revision, ['search'])
    const changed = mockMcp({ changed: true })
    const call = () => rpc<{ isError?: boolean }>('tools/call', { name: 'memory__search', arguments: { query: 'x' } })
    expect(await call()).toMatchObject({ isError: true })
    expect(changed.some((r) => r.method === 'tools/call')).toBe(false)

    mockMcp({ reject: true })
    const result = await call()
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain(token)
    const { tools } = await rpc<{ tools: { name: string }[] }>('tools/list')
    expect(tools.map((tool) => tool.name)).toContain('hub_status')
  })

  it('requires HTTPS for bearer tokens and rejects credential-bearing or unsafe targets', () => {
    expect(proxyUrl('https://memory.example/mcp', false, true).href).toBe(settings.url)
    expect(proxyUrl('http://192.168.10.2/mcp', true, false).href).toBe('http://192.168.10.2/mcp')
    expect(() => proxyUrl('http://192.168.10.2/mcp', true, true)).toThrow()
    expect(() => proxyUrl('https://192.168.10.2/mcp', false, true)).toThrow()
    for (const url of ['https://localhost/mcp', 'https://127.0.0.1/mcp', 'https://169.254.169.254/mcp', 'https://[::1]/mcp', 'https://name:secret@memory.example/mcp', 'https://memory.example/mcp?token=secret']) {
      expect(() => proxyUrl(url, true, true)).toThrow()
    }
  })
})
