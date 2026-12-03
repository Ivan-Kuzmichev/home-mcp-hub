import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { decryptSecret, encryptSecret } from '../crypto'
import { getSetting, setSetting } from '../settings'

const KEY = 'mcp_proxy_sources_v1'
export const MAX_SOURCES = 16
export const MAX_TOOLS = 128
export const ALIAS = /^[a-z][a-z0-9_]{0,23}$/
export const TOKEN = /^[A-Za-z0-9._~+/-]+=*$/
export const toolSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
  description: z.string().max(2000).optional(),
  inputSchema: z.object({ type: z.literal('object') }).passthrough(),
  annotations: z.object({
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
  }).optional(),
})
export type ProxyTool = z.infer<typeof toolSchema>

const sourceSchema = z.object({
  alias: z.string().regex(ALIAS).refine((s) => !s.includes('__')),
  label: z.string().min(1).max(64),
  url: z.string().max(512),
  local: z.boolean(),
  enabled: z.boolean(),
  secret: z.string().optional(),
  revision: z.string(),
  tools: z.array(toolSchema).max(MAX_TOOLS),
  allowed: z.array(z.string()).max(MAX_TOOLS),
})
export type ProxySource = z.infer<typeof sourceSchema>
export type ProxySettings = Pick<ProxySource, 'alias' | 'label' | 'url' | 'local' | 'enabled'>

export function listProxySources(): ProxySource[] {
  try {
    const result = z.array(sourceSchema).max(MAX_SOURCES).safeParse(JSON.parse(getSetting(KEY) ?? '[]'))
    return result.success ? result.data : []
  } catch {
    return []
  }
}

export function proxySource(alias: string) {
  return listProxySources().find((source) => source.alias === alias)
}

function write(sources: ProxySource[]) {
  setSetting(KEY, JSON.stringify(sources))
}

export function saveProxySettings(settings: ProxySettings, edit: boolean, auth: 'none' | 'bearer', token: string) {
  const sources = listProxySources()
  const previous = sources.find((s) => s.alias === settings.alias)
  if (edit ? !previous : previous || sources.length >= MAX_SOURCES) return false
  const sameTarget = previous?.url === settings.url && previous.local === settings.local
  const secret = auth === 'none' ? undefined : token ? encryptSecret(token) : sameTarget ? previous?.secret : undefined
  if (auth === 'bearer' && !secret) return false
  const keepTools = sameTarget && previous.secret === secret
  const next = {
    ...settings,
    secret,
    tools: keepTools ? previous.tools : [],
    allowed: keepTools ? previous.allowed : [],
    revision: randomUUID(),
  }
  write([...sources.filter((s) => s.alias !== settings.alias), sourceSchema.parse(next)])
  return true
}

export function proxyToken(source: ProxySource) {
  return source.secret ? decryptSecret(source.secret) : undefined
}

function change(alias: string, revision: string, update: (source: ProxySource) => ProxySource) {
  const sources = listProxySources()
  const i = sources.findIndex((s) => s.alias === alias && s.revision === revision)
  const source = sources[i]
  if (!source) return false
  sources[i] = { ...update(source), revision: randomUUID() }
  write(sources)
  return true
}

export function saveProxyDiscovery(alias: string, revision: string, tools: ProxyTool[]) {
  return change(alias, revision, (s) => ({
    ...s,
    tools,
    // A changed schema, description or annotations require review again.
    allowed: s.allowed.filter((name) => {
      const current = tools.find((tool) => tool.name === name)
      const previous = s.tools.find((tool) => tool.name === name)
      return current && previous && JSON.stringify(current) === JSON.stringify(previous)
    }),
  }))
}

export function saveAllowedProxyTools(alias: string, revision: string, allowed: string[]) {
  return change(alias, revision, (s) => ({
    ...s,
    allowed: s.tools.filter((tool) => allowed.includes(tool.name)).map((tool) => tool.name),
  }))
}

export function deleteProxySource(alias: string, revision: string) {
  const sources = listProxySources()
  if (!sources.some((s) => s.alias === alias && s.revision === revision)) return false
  write(sources.filter((s) => s.alias !== alias))
  return true
}
