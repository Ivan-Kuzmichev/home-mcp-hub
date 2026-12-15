'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { t } from '@/lib/i18n'
import { discoverProxyTools, ProxyError } from '@/lib/mcp-proxy/client'
import { env } from '@/lib/env'
import { beginProxyOAuth, disconnectProxyOAuth, upstreamCallbackUri } from '@/lib/mcp-proxy/oauth'
import { proxyOAuthUrl, proxyUrl } from '@/lib/mcp-proxy/network'
import { ALIAS, MAX_TOOLS, TOKEN, deleteProxySource, proxySource, saveAllowedProxyTools, saveProxyDiscovery, saveProxySettings } from '@/lib/mcp-proxy/store'
import { href, MCP_PROXY_OAUTH_CALLBACK } from '@/lib/prefix'
import { requireAdmin } from '@/lib/session'

const PAGE = '/admin/mcp-proxy'
export type ProxyState = { error?: string; ok?: string }
const field = (form: FormData, key: string) => String(form.get(key) ?? '').trim()

export async function saveProxyAction(_state: ProxyState, form: FormData): Promise<ProxyState> {
  const { user } = await requireAdmin()
  const alias = field(form, 'alias')
  const label = field(form, 'label')
  const rawUrl = field(form, 'url')
  const token = field(form, 'token')
  const auth = field(form, 'auth')
  const local = form.get('local') === 'on'
  const edit = form.get('edit') === '1'
  if (!ALIAS.test(alias) || alias.includes('__') || !label || label.length > 64 || rawUrl.length > 512 || (auth !== 'none' && auth !== 'bearer' && auth !== 'oauth')) {
    return { error: t`Check the server name, prefix and URL.` }
  }
  if (auth === 'bearer' && token && (token.length > 4096 || !TOKEN.test(token))) return { error: t`Invalid Bearer token.` }
  let url: string
  try {
    url = (auth === 'oauth' ? proxyOAuthUrl(rawUrl, local) : proxyUrl(rawUrl, local, auth === 'bearer')).href
  } catch {
    if (auth === 'oauth') return { error: t`Use a direct HTTPS URL, or a private IP over HTTP with local access enabled. Do not include credentials, a query, or a fragment.` }
    return { error: t`Use a direct HTTPS URL without credentials, query or fragment. Local HTTP requires opt-in and no token.` }
  }
  if (url.length > 512) return { error: t`Check the server name, prefix and URL.` }
  if (edit && proxySource(alias)?.revision !== field(form, 'revision')) return { error: t`Settings changed. Reload and try again.` }
  if (!saveProxySettings({ alias, label, url, local, enabled: form.get('enabled') === 'on' }, edit, auth, token, user.id)) {
    return { error: t`The prefix is taken, the server limit was reached, or a token is required.` }
  }
  revalidatePath(PAGE)
  redirect(href(`${PAGE}?source=${alias}`))
}

export async function discoverProxyAction(_state: ProxyState, form: FormData): Promise<ProxyState> {
  const { user } = await requireAdmin()
  const source = proxySource(field(form, 'alias'))
  if (!source || (source.oauth && source.oauth.owner !== user.id)) return { error: t`MCP server not found.` }
  try {
    const tools = await discoverProxyTools(source)
    if (!saveProxyDiscovery(source.alias, source.revision, tools)) return { error: t`Settings changed. Reload and try again.` }
    revalidatePath(PAGE)
    return { ok: t`Connection checked. Review the available tools.` }
  } catch (error) {
    return { error: error instanceof ProxyError ? error.message : t`MCP server did not respond. Check its URL, token and network settings.` }
  }
}

export async function allowProxyToolsAction(_state: ProxyState, form: FormData): Promise<ProxyState> {
  const { user } = await requireAdmin()
  const source = proxySource(field(form, 'alias'))
  if (!source || (source.oauth && source.oauth.owner !== user.id)) return { error: t`MCP server not found.` }
  const allowed = form.getAll('allowed').slice(0, MAX_TOOLS).map(String)
  if (!saveAllowedProxyTools(field(form, 'alias'), field(form, 'revision'), allowed)) {
    return { error: t`Settings changed. Reload and try again.` }
  }
  revalidatePath(PAGE)
  return { ok: t`Saved` }
}

export async function deleteProxyAction(form: FormData): Promise<void> {
  const { user } = await requireAdmin()
  const source = proxySource(field(form, 'alias'))
  if (source && (!source.oauth || source.oauth.owner === user.id)) deleteProxySource(source.alias, field(form, 'revision'))
  revalidatePath(PAGE)
  redirect(href(PAGE))
}

export async function connectProxyOAuthAction(_state: ProxyState, form: FormData): Promise<ProxyState> {
  const { user, session } = await requireAdmin()
  const source = proxySource(field(form, 'alias'))
  if (!source || source.revision !== field(form, 'revision') || source.oauth?.owner !== user.id) {
    return { error: t`Settings changed. Reload and try again.` }
  }
  let authorize: string
  try {
    authorize = await beginProxyOAuth(source, user.id, session.id, upstreamCallbackUri(env().BASE_URL, MCP_PROXY_OAUTH_CALLBACK))
  } catch {
    return { error: t`Could not start OAuth. Check the MCP URL, network policy and upstream OAuth metadata. The Hub callback requires HTTPS.` }
  }
  redirect(authorize)
}

export async function disconnectProxyOAuthAction(form: FormData): Promise<void> {
  const { user } = await requireAdmin()
  const source = proxySource(field(form, 'alias'))
  if (source && source.revision === field(form, 'revision')) disconnectProxyOAuth(source, user.id)
  revalidatePath(PAGE)
  redirect(href(source ? `${PAGE}?source=${source.alias}` : PAGE))
}
