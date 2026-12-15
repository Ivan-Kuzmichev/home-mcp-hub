import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { decryptSecret, encryptSecret } from '../crypto'
import { getSetting, setSetting } from '../settings'

const KEY = 'mcp_proxy_sources_v1'
export const MAX_SOURCES = 16
export const MAX_TOOLS = 128
export const ALIAS = /^[a-z][a-z0-9_]{0,23}$/
export const TOKEN = /^[A-Za-z0-9._~+/-]+=*$/
export const MAX_TOOL_DESCRIPTION = 6000

export const toolSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
  description: z.string().max(MAX_TOOL_DESCRIPTION).optional(),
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
  oauth: z.object({
    id: z.string().uuid(),
    owner: z.string().min(1),
    pending: z.string().optional(),
    grant: z.string().optional(),
    tools: z.array(toolSchema).max(MAX_TOOLS).optional(),
    allowed: z.array(z.string()).max(MAX_TOOLS).optional(),
  }).optional(),
  revision: z.string(),
  // Stable across discovery; replaced when the server or credentials change.
  accessId: z.string().optional(),
  tools: z.array(toolSchema).max(MAX_TOOLS),
  allowed: z.array(z.string()).max(MAX_TOOLS),
})
export type ProxySource = z.infer<typeof sourceSchema>
export type ProxySettings = Pick<ProxySource, 'alias' | 'label' | 'url' | 'local' | 'enabled'>

export function listProxySources(): ProxySource[] {
  try {
    const result = z.array(sourceSchema).max(MAX_SOURCES).safeParse(JSON.parse(getSetting(KEY) ?? '[]'))
    if (!result.success) return []
    return result.data.map((source) => {
      const accessId = source.accessId ?? source.revision
      if (!source.oauth) return { ...source, accessId }
      const { tools = [], allowed = [], ...oauth } = source.oauth
      return { ...source, accessId, oauth, tools, allowed }
    })
  } catch {
    return []
  }
}

export function proxySource(alias: string) {
  return listProxySources().find((source) => source.alias === alias)
}

function write(sources: ProxySource[]) {
  // A rollback to a version that ignores OAuth must not publish the private tools.
  setSetting(KEY, JSON.stringify(sources.map((source) => source.oauth ? {
    ...source, oauth: { ...source.oauth, tools: source.tools, allowed: source.allowed }, tools: [], allowed: [],
  } : source)))
}

export function saveProxySettings(settings: ProxySettings, edit: boolean, auth: 'none' | 'bearer' | 'oauth', token: string, owner?: string) {
  const sources = listProxySources()
  const previous = sources.find((s) => s.alias === settings.alias)
  if (edit ? !previous : previous || sources.length >= MAX_SOURCES) return false
  const sameTarget = previous?.url === settings.url && previous.local === settings.local
  const secret = auth !== 'bearer' ? undefined : token ? encryptSecret(token) : sameTarget ? previous?.secret : undefined
  if (auth === 'bearer' && !secret) return false
  if (auth === 'oauth' && !owner) return false
  if (previous?.oauth && previous.oauth.owner !== owner) return false
  const previousOAuth = sameTarget ? previous?.oauth : undefined
  const oauth = auth === 'oauth' && owner
    ? previousOAuth ? { ...previousOAuth, pending: undefined } : { id: randomUUID(), owner }
    : undefined
  const keepTools = sameTarget && previous.secret === secret && previous.oauth?.id === oauth?.id
  const next = {
    ...settings,
    secret,
    oauth,
    tools: keepTools ? previous.tools : [],
    allowed: keepTools ? previous.allowed : [],
    accessId: keepTools ? previous.accessId : randomUUID(),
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

/** Compare the stored ciphertext before replacing it. In-flight OAuth work
 * cannot reattach credentials after a disconnect, edit or newer login. */
export function updateProxyOAuth(source: ProxySource, update: Partial<Pick<NonNullable<ProxySource['oauth']>, 'pending' | 'grant'>>, resetTools = false) {
  const sources = listProxySources()
  const i = sources.findIndex((s) => s.alias === source.alias && s.oauth && source.oauth &&
    s.revision === source.revision && s.oauth.id === source.oauth.id &&
    s.oauth.pending === source.oauth.pending && s.oauth.grant === source.oauth.grant)
  const current = sources[i]
  if (!current?.oauth) return false
  sources[i] = {
    ...current,
    oauth: { ...current.oauth, ...update },
    ...(resetTools ? { tools: [], allowed: [], revision: randomUUID(), accessId: randomUUID() } : {}),
  }
  write(sources)
  return true
}

export function proxyVisibleTo(source: ProxySource, subject?: string) {
  return !source.oauth || (!!source.oauth.grant && source.oauth.owner === subject)
}
