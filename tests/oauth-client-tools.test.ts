import { afterAll, describe, expect, it, vi } from 'vitest'
import { setupTempDb } from './helpers'

// Synthetic verified claims at the OAuth verifier boundary; no real JWTs, accounts or services.
const claimsByFixture = {
  'fixture-hermes': { azp: 'hermes', sub: 'owner' },
  'fixture-hermes-refreshed': { azp: 'hermes', sub: 'owner' },
  'fixture-chatgpt': { client_id: 'chatgpt', sub: 'owner' },
}
vi.mock('@better-auth/mcp', () => ({
  mcp: () => ({ id: 'mcp' }),
  requireMcpAuth: (_auth: unknown, handler: (req: Request, claims: unknown) => Promise<Response>) =>
    (req: Request) => handler(req, claimsByFixture[req.headers.get('x-fixture-token') as keyof typeof claimsByFixture] ?? {}),
}))

const { requireAdmin, revalidatePath } = vi.hoisted(() => ({
  requireAdmin: vi.fn(async () => ({ user: { id: 'owner' } })),
  revalidatePath: vi.fn(),
}))
vi.mock('@/lib/session', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/session')>(),
  requireAdmin,
}))
vi.mock('next/cache', () => ({ revalidatePath }))

const cleanup = await setupTempDb()
vi.stubEnv('BASE_URL', 'https://hub.example')
vi.stubEnv('BETTER_AUTH_SECRET', 'synthetic-hub-test-only-secret-012345')
afterAll(() => { cleanup(); vi.unstubAllEnvs() })

const { getDb } = await import('@/lib/db')
const { oauthClient } = await import('@/lib/db/schema')
const { POST: post } = await import('@/app/api/mcp/route')
const { clientToolSelection, saveClientToolSelection } = await import('@/lib/mcp/client-tool-policy')
const { listClientToolOptions } = await import('@/lib/mcp/server')
const { saveConfig } = await import('@/lib/connectors/store')
const { getConnector } = await import('@/lib/connectors/registry')
const { listClients, revokeClient } = await import('@/lib/access')
const { saveClientToolsAction } = await import('@/app/admin/access/actions')
const { CLIENT_NOTE_MAX_LENGTH } = await import('@/lib/client-note')
const { setCustomInstructions } = await import('@/lib/settings')
const { savePrefix } = await import('@/lib/prefix')
savePrefix('FixturePrefix2026')
const proxy = await import('@/lib/mcp-proxy/store')

for (const clientId of ['hermes', 'chatgpt']) {
  getDb().insert(oauthClient).values({ id: clientId, clientId, redirectUris: ['http://localhost/callback'] }).run()
}
saveConfig(getConnector('prototypes')!, {})

async function rpc(method: string, token: string, params = {}) {
  const response = await post(new Request('https://hub.example/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18', 'x-fixture-token': token,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }))
  const raw = await response.text()
  const body = JSON.parse(raw.includes('data: ') ? raw.split('data: ')[1]!.split('\n')[0]! : raw)
  return { status: response.status, ...body }
}

async function names(token: string): Promise<string[]> {
  const response = await rpc('tools/list', token)
  expect(response.error).toBeUndefined()
  return response.result.tools.map((tool: { name: string }) => tool.name)
}

describe('OAuth client tool permissions', () => {
  it('scopes list, invocation and instructions by the verified client, and applies edits without token renewal', async () => {
    const hermes = 'fixture-hermes'
    const chat = 'fixture-chatgpt'
    const initial = await names(hermes)
    expect(initial).toContain('prototype_list')
    expect(await names(chat)).toEqual(initial)
    expect(saveClientToolSelection('hermes', ['hub:hub_status'])).toBe(true)
    const [filtered, unaffected] = await Promise.all([names(hermes), names(chat)])
    expect(filtered).toEqual(['hub_status'])
    expect(await names('fixture-hermes-refreshed')).toEqual(filtered)
    expect(unaffected).toEqual(initial)
    const denied = await rpc('tools/call', hermes, { name: 'prototype_list', arguments: {} })
    expect(denied.error || denied.result?.isError).toBeTruthy()
    const allowed = await rpc('tools/call', chat, { name: 'prototype_list', arguments: {} })
    expect(allowed.result?.content).toBeDefined()
    expect(allowed.result?.isError).not.toBe(true)
    const status = await rpc('tools/call', hermes, { name: 'hub_status', arguments: {} })
    expect(status.result?.content?.[0]?.text).toContain('Home Hub')
    expect(status.result?.content?.[0]?.text).not.toContain('Прототипы')

    setCustomInstructions({ enabled: true, text: 'Owner-only notes fixture' })
    const init = await rpc('initialize', hermes, { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    expect(init.result?.instructions).not.toContain('Owner-only notes fixture')
    expect(await names(hermes)).not.toContain('hub_guide')
    setCustomInstructions({ enabled: false, text: '' })
    expect(saveClientToolSelection('hermes', [])).toBe(true)
    expect(await names(hermes)).toEqual([])
    expect(saveClientToolSelection('hermes', null)).toBe(true)
    expect(await names(hermes)).toEqual(initial)
    expect((await rpc('tools/list', 'fixture-unknown')).status).toBe(401)
  })

  it('lists and calls all available tools except exclusions for that OAuth client', async () => {
    const hermes = 'fixture-hermes'
    const chat = 'fixture-chatgpt'
    const initial = await names(chat)
    expect(initial).toContain('prototype_list')
    expect(saveClientToolSelection('hermes', ['prototype_list'], 'except')).toBe(true)
    const expected = initial.filter((name) => name !== 'prototype_list')
    expect(await names(hermes)).toEqual(expected)
    expect(await names('fixture-hermes-refreshed')).toEqual(expected)
    expect(await names(chat)).toEqual(initial)
    const denied = await rpc('tools/call', hermes, { name: 'prototype_list', arguments: {} })
    expect(denied.error || denied.result?.isError).toBeTruthy()
    const allowed = await rpc('tools/call', hermes, { name: 'hub_status', arguments: {} })
    expect(allowed.result?.content).toBeDefined()
    expect(allowed.result?.isError).not.toBe(true)

    setCustomInstructions({ enabled: true, text: 'Owner-only fixture' })
    try {
      expect(await names(hermes)).toContain('hub_guide')
    } finally {
      setCustomInstructions({ enabled: false, text: '' })
      saveClientToolSelection('hermes', null)
    }
  })

  it('keeps the admin note per client, independent of tool mode and out of MCP', async () => {
    const form = (clientId: string, note?: string) => {
      const data = new FormData()
      data.set('clientId', clientId)
      data.set('mode', 'all')
      if (note !== undefined) data.set('note', note)
      return data
    }
    const note = 'Private client fixture\nSecond line'
    const notes = () => Object.fromEntries(listClients().map((client) => [client.clientId, client.note]))
    requireAdmin.mockRejectedValueOnce(new Error('Admin required'))
    await expect(saveClientToolsAction({}, form('hermes', note))).rejects.toThrow('Admin required')
    expect(notes()).toEqual({ hermes: '', chatgpt: '' })

    expect(await saveClientToolsAction({}, form('hermes', note.replace('\n', '\r\n')))).toEqual({ saved: true })
    expect(notes()).toEqual({ hermes: note, chatgpt: '' })
    expect(clientToolSelection('hermes')).toBeNull()

    setCustomInstructions({ enabled: true, text: 'Public instructions fixture' })
    try {
      for (const token of ['fixture-hermes', 'fixture-chatgpt']) {
        const init = await rpc('initialize', token, { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
        const guide = await rpc('tools/call', token, { name: 'hub_guide', arguments: {} })
        expect(init.result).toBeDefined()
        expect(guide.result?.isError).not.toBe(true)
        expect(guide.result?.content).toBeDefined()
        expect(JSON.stringify(init)).not.toContain('Private client fixture')
        expect(JSON.stringify(guide)).not.toContain('Private client fixture')
        expect(JSON.stringify(await rpc('tools/list', token))).not.toContain('Private client fixture')
      }
    } finally {
      setCustomInstructions({ enabled: false, text: '' })
    }

    expect(saveClientToolSelection('hermes', ['prototype_list'], 'except')).toBe(true)
    const tooLong = form('hermes', 'x'.repeat(CLIENT_NOTE_MAX_LENGTH + 1))
    expect((await saveClientToolsAction({}, tooLong)).error).toBeTruthy()
    expect(clientToolSelection('hermes')?.mode).toBe('except')
    expect(notes().hermes).toBe(note)
    expect(await saveClientToolsAction({}, form('hermes'))).toEqual({ saved: true })
    expect(notes().hermes).toBe(note)
    expect(await saveClientToolsAction({}, form('hermes', '   '))).toEqual({ saved: true })
    expect(notes()).toEqual({ hermes: '', chatgpt: '' })
  })

  it('keeps proxy grants through unchanged discovery, not a replaced server or modified tool', async () => {
    const s = { alias: 'demo', label: 'Fixture', enabled: true, local: false, url: 'https://mcp.example/mcp' }
    const tool = { name: 'read', inputSchema: { type: 'object' as const } }
    const current = () => proxy.proxySource('demo')!
    expect(proxy.saveProxySettings(s, false, 'none', '')).toBe(true)
    const publish = (next: import('@/lib/mcp-proxy/store').ProxyTool = tool) => {
      expect(proxy.saveProxyDiscovery(s.alias, current().revision, [next])).toBe(true)
      expect(proxy.saveAllowedProxyTools(s.alias, current().revision, [tool.name])).toBe(true)
    }
    publish()
    const key = listClientToolOptions('owner').find((item) => item.name === 'demo__read')!.key
    expect(saveClientToolSelection('hermes', [key])).toBe(true)
    publish()
    expect(await names('fixture-hermes')).toEqual(['demo__read'])
    publish({ ...tool, inputSchema: { ...tool.inputSchema, properties: { query: { type: 'string' } } } })
    expect(await names('fixture-hermes')).toEqual([])
    expect(await names('fixture-chatgpt')).toContain('demo__read')
    expect(proxy.saveProxySettings({ ...s, url: 'https://other.example/mcp' }, true, 'none', '')).toBe(true)
    publish()
    expect(await names('fixture-hermes')).toEqual([])
    expect(saveClientToolSelection('hermes', ['demo__read'], 'except')).toBe(true)
    expect(await names('fixture-hermes')).not.toContain('demo__read')
    publish({ ...tool, description: 'Updated fixture', inputSchema: { type: 'object' } })
    expect(await names('fixture-chatgpt')).toContain('demo__read')
    expect(await names('fixture-hermes')).not.toContain('demo__read')
  })

  it('also applies the client selection to native tools called by an approved script', async () => {
    saveConfig(getConnector('scripts')!, {})
    const scripts = await import('@/lib/scripts/store')
    const script = await scripts.createTool({
      name: 'read_fixture', description: 'Read fixture', code: 'return await hub.tool("prototype_list", {})',
      readOnly: true, params: [],
    })
    scripts.approveScript(script.id, script.codeHash)
    const tools = listClientToolOptions('owner')
    const scriptKey = tools.find((tool) => tool.name === 'my_read_fixture')!.key
    const listKey = tools.find((tool) => tool.name === 'prototype_list')!.key
    expect(saveClientToolSelection('hermes', [scriptKey])).toBe(true)
    const denied = await rpc('tools/call', 'fixture-hermes', { name: 'my_read_fixture', arguments: {} })
    expect(denied.result?.isError).toBe(true)
    expect(saveClientToolSelection('hermes', ['prototype_list'], 'except')).toBe(true)
    const deniedByExclusion = await rpc('tools/call', 'fixture-hermes', { name: 'my_read_fixture', arguments: {} })
    expect(deniedByExclusion.result?.isError).toBe(true)
    expect(saveClientToolSelection('hermes', [scriptKey, listKey])).toBe(true)
    const allowed = await rpc('tools/call', 'fixture-hermes', { name: 'my_read_fixture', arguments: {} })
    expect(allowed.result?.content).toBeDefined()
    expect(allowed.result?.isError).not.toBe(true)
  })

  it('deletes the policy and note with the OAuth client and rejects edits and calls for the revoked client', async () => {
    expect(saveClientToolSelection('hermes', [], 'selected', 'To be removed')).toBe(true)
    expect(listClients().find((c) => c.clientId === 'hermes')?.note).toBe('To be removed')
    expect(clientToolSelection('hermes')).not.toBeNull()
    revokeClient('hermes')
    expect(clientToolSelection('hermes')).toBeNull()
    expect(saveClientToolSelection('hermes', [], 'selected', 'Cannot be restored')).toBe(false)
    getDb().insert(oauthClient).values({ id: 'replacement', clientId: 'hermes', redirectUris: [] }).run()
    expect(listClients().find((c) => c.clientId === 'hermes')?.note).toBe('')
    revokeClient('hermes')
    expect((await rpc('tools/list', 'fixture-hermes')).status).toBe(401)
  })
})
