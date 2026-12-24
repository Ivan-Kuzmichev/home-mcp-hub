import { z } from 'zod'
import { t } from '../../i18n'
import { serviceFetch } from '../http'
import { ToolError } from '../types'

const API = 'https://api.cloudflare.com/client/v4'
export const cfId = z.string().regex(/^[a-f0-9]{32}$/i)

const record = z.object({
  id: cfId,
  name: z.string(),
  type: z.string(),
  content: z.string().optional(),
  ttl: z.number(),
  proxied: z.boolean().optional(),
  modified_on: z.string().optional(),
})
const envelope = z.object({
  success: z.literal(true),
  result: z.unknown(),
  result_info: z.object({ total_pages: z.number().optional(), total_count: z.number().optional() }).optional(),
})

export class CloudflareClient {
  constructor(private readonly token: string, private readonly zoneId: string) {}

  private async request<T>(schema: z.ZodType<T>, method: string, options: { id?: string; query?: URLSearchParams; body?: object } = {}) {
    // The destination is fixed and redirects are not followed. Never echo upstream error bodies.
    const zone = cfId.parse(this.zoneId)
    const id = options.id === undefined ? '' : `/${cfId.parse(options.id)}`
    const suffix = options.query === undefined ? '' : `?${options.query}`
    const res = await serviceFetch('Cloudflare', `${API}/zones/${zone}/dns_records${id}${suffix}`, {
      method,
      redirect: 'error',
      timeoutMs: 10_000,
      headers: { authorization: `Bearer ${this.token}`, ...(options.body ? { 'content-type': 'application/json' } : {}) },
      body: options.body ? JSON.stringify(options.body) : undefined,
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      if (res.status === 401 || res.status === 403) throw new ToolError(t`Cloudflare denied access. Check the API token and its DNS permissions.`)
      throw new ToolError(t`Cloudflare DNS request failed (HTTP ${res.status}).`)
    }
    const parsed = envelope.safeParse(await res.json().catch(() => null))
    if (!parsed.success) throw new ToolError(t`Cloudflare returned an unexpected DNS response.`)
    const result = schema.safeParse(parsed.data.result)
    if (!result.success) throw new ToolError(t`Cloudflare returned an unexpected DNS response.`)
    return { result: result.data, pagination: parsed.data.result_info }
  }

  list(page: number, limit: number, name?: string) {
    const query = new URLSearchParams({ page: String(page), per_page: String(limit) })
    if (name) query.set('name.exact', name)
    return this.request(z.array(record), 'GET', { query })
  }

  async get(id: string) {
    return (await this.request(record, 'GET', { id })).result
  }

  async create(body: object) {
    return (await this.request(record, 'POST', { body })).result
  }

  async edit(id: string, body: object) {
    return (await this.request(record, 'PATCH', { id, body })).result
  }

  async delete(id: string) {
    return (await this.request(z.object({ id: cfId }), 'DELETE', { id })).result
  }
}
