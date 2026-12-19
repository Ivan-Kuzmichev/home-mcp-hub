import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { setupTempDb } from './helpers'

const cleanup = await setupTempDb()
const { cloudflare } = await import('@/lib/connectors/cloudflare')
const { rpc } = await import('@/lib/mcp/inspect')
const { saveConfig, getConnectorRow, setDisabledTools } = await import('@/lib/connectors/store')
const { describeFields } = await import('@/lib/connectors/form')

const zoneId = 'a'.repeat(32)
const recordId = 'b'.repeat(32)
const config = { apiToken: 'test-secret-token', zones: `example.com | ${zoneId}`, allowWrites: true, allowDeletes: true }
const endpoint = `https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records`
const row = { id: recordId, name: 'app.example.com', type: 'CNAME', content: 'destination.example.org', ttl: 1, proxied: false, modified_on: '2026-12-03T08:00:00Z' }
const update = { zone: 'example.com', id: recordId, modified_on: row.modified_on, content: 'new.example.org', confirm: true }
const create = { zone: 'example.com', name: 'app.example.com', type: 'CNAME', content: 'destination.example.org', confirm: true }
const response = (result: unknown) => Response.json({ success: true, result })
const noTorrent = () => Promise.reject(new Error('not used'))
const call = (name: string, args: object, cfg = config) => cloudflare.tools.find((tool) => tool.name === `cloudflare_dns_${name}`)!.run(args, { config: cfg, resolveResult: noTorrent })

const stubFetch = () => {
  const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()
  vi.stubGlobal('fetch', fetch)
  return fetch
}
afterEach(() => vi.unstubAllGlobals())
afterAll(cleanup)

describe('Cloudflare DNS connector', () => {
  it('only exposes read tools by default and stores the token encrypted', async () => {
    const parsed = cloudflare.parseConfig({ apiToken: config.apiToken, zones: config.zones })
    if (!parsed.ok) throw new Error('invalid test config')
    saveConfig(cloudflare, parsed.config as Record<string, unknown>)
    const getTools = async () => (await rpc<{ tools: { name: string }[] }>('tools/list')).tools.map((tool) => tool.name).filter((name) => name.startsWith('cloudflare_dns_'))
    expect(await getTools()).toEqual(['cloudflare_dns_zones', 'cloudflare_dns_list'])
    expect(getConnectorRow('cloudflare')!.configEnc).not.toContain(config.apiToken)
    expect(describeFields(cloudflare, getConnectorRow('cloudflare')).find((f) => f.name === 'apiToken')).toMatchObject({ secret: true, secretSet: true, value: '' })
    saveConfig(cloudflare, { ...config, allowDeletes: false })
    expect(await getTools()).toContain('cloudflare_dns_create')
    expect(await getTools()).not.toContain('cloudflare_dns_delete')
    saveConfig(cloudflare, config)
    expect(await getTools()).toContain('cloudflare_dns_delete')
    setDisabledTools('cloudflare', ['cloudflare_dns_delete'])
    expect(await getTools()).not.toContain('cloudflare_dns_delete')
  })

  it('uses a scoped URL, provides pagination and never exposes the token', async () => {
    const fetch = stubFetch().mockResolvedValueOnce(Response.json({ success: true, result: [row], result_info: { total_pages: 2, total_count: 21 } }))
    const result = await call('list', { zone: 'EXAMPLE.COM.', name: 'App.Example.com.', page: 2 })
    expect(fetch).toHaveBeenCalledWith(`${endpoint}?page=2&per_page=10&name.exact=app.example.com`, expect.objectContaining({ method: 'GET', redirect: 'error', headers: { authorization: `Bearer ${config.apiToken}` } }))
    expect(result).not.toContain(config.apiToken)
    expect(JSON.parse(result as string)).toEqual({ records: [row], page: 2, total_pages: 2, total_count: 21 })
  })

  it('does not expose records from an accidentally mismatched zone ID', async () => {
    stubFetch().mockResolvedValueOnce(response([{ ...row, name: 'other.example.org' }]))
    await expect(call('list', { zone: 'example.com' })).rejects.toThrow()
  })

  it('does not make requests for disabled writes, unconfirmed writes or out-of-zone changes', async () => {
    const fetch = stubFetch()
    await expect(call('create', create, { ...config, allowWrites: false })).rejects.toThrow()
    await expect(call('create', { ...create, confirm: false })).rejects.toThrow()
    await expect(call('create', { ...create, name: 'example.com' })).rejects.toThrow()
    await expect(call('create', { ...create, name: 'fakeexample.com' })).rejects.toThrow()
    await expect(call('create', { ...create, name: 'app.example.com/path' })).rejects.toThrow()
    await expect(call('create', { ...create, zone: 'example.net' })).rejects.toThrow()
    await expect(call('create', { ...create, type: 'AAAA', content: '192.0.2.1' })).rejects.toThrow()
    await expect(call('create', { ...create, proxied: true, ttl: 300 })).rejects.toThrow()
    await expect(call('delete', update, { ...config, allowDeletes: false })).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('creates a subdomain record through the actual MCP tools/call entry point', async () => {
    saveConfig(cloudflare, config)
    const fetch = stubFetch().mockResolvedValueOnce(response(row))
    const result = await rpc<{ isError?: boolean; content: { text: string }[] }>('tools/call', { name: 'cloudflare_dns_create', arguments: create })
    expect(result.isError).not.toBe(true)
    expect(JSON.parse(result.content[0]!.text)).toEqual(row)
    expect(fetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({ method: 'POST', body: JSON.stringify({ name: row.name, type: row.type, content: row.content, ttl: 1, proxied: false }) }))
  })

  it('keeps a DNS verification TXT value intact and omits the proxy flag', async () => {
    const verification = '"site-verification=AbC+123/XYZ="'
    const txt = { ...row, name: '_verify.app.example.com', type: 'TXT', content: verification }
    const fetch = stubFetch().mockResolvedValueOnce(response(txt))
    const result = await call('create', { ...create, name: txt.name, type: txt.type, content: verification })
    expect(JSON.parse(result as string).content).toBe(verification)
    expect(fetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ name: txt.name, type: 'TXT', content: verification, ttl: 1 }),
    }))
  })

  it('patches only the submitted fields of a current record and refuses stale records', async () => {
    const fetch = stubFetch().mockResolvedValueOnce(response(row)).mockResolvedValueOnce(response({ ...row, content: update.content })).mockResolvedValueOnce(response(row))
    await call('edit', update)
    expect(fetch).toHaveBeenNthCalledWith(2, `${endpoint}/${recordId}`, expect.objectContaining({ method: 'PATCH', body: '{"content":"new.example.org"}' }))
    await expect(call('edit', { ...update, modified_on: 'stale' })).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('keeps apex and unsupported records protected and deletes one verified subdomain record', async () => {
    const fetch = stubFetch().mockResolvedValueOnce(response({ ...row, name: 'example.com' })).mockResolvedValueOnce(response({ ...row, type: 'MX' })).mockResolvedValueOnce(response(row)).mockResolvedValueOnce(response({ id: recordId }))
    await expect(call('delete', update)).rejects.toThrow()
    await expect(call('delete', update)).rejects.toThrow()
    await call('delete', update)
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET', 'GET', 'DELETE'])
    expect(fetch).toHaveBeenLastCalledWith(`${endpoint}/${recordId}`, expect.objectContaining({ method: 'DELETE' }))
  })

  it('checks read access and suppresses raw errors from upstream', async () => {
    const fetch = stubFetch().mockResolvedValueOnce(response([])).mockResolvedValueOnce(new Response(config.apiToken, { status: 403 }))
    expect(await cloudflare.test(config)).toMatchObject({ ok: true, details: ['example.com'] })
    const rejected = await cloudflare.test(config)
    expect(rejected.ok).toBe(false)
    expect(rejected.summary).not.toContain(config.apiToken)
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET'])
  })
})
