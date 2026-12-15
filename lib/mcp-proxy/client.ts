import { Client, StreamableHTTPClientTransport, type CallToolResult } from '@modelcontextprotocol/client'
import { t } from '../i18n'
import { HUB_VERSION } from '../version'
import { upstreamAccessToken, rejectUpstreamAccessToken } from './oauth'
import { guardedProxyFetch, proxyOAuthUrl, proxyUrl } from './network'
import { MAX_TOOLS, MAX_TOOL_DESCRIPTION, proxySource, proxyToken, toolSchema, type ProxySource, type ProxyTool } from './store'

export class ProxyError extends Error {}

type GuardedFetch = typeof guardedProxyFetch
const inFlight = new Map<string, number>()

/** Do not compile third-party schemas (including their regexes) into this process. */
export const proxyObjectValidator = {
  getValidator: <T,>() => (input: unknown) =>
    input && typeof input === 'object' && !Array.isArray(input)
      ? { valid: true as const, data: input as T, errorMessage: undefined }
      : { valid: false as const, data: undefined, errorMessage: 'Expected an object' },
}


async function withUpstream<T>(source: ProxySource, fn: (client: Client, signal: AbortSignal, token?: string) => Promise<T>, makeFetch: GuardedFetch): Promise<T> {
  const count = inFlight.get(source.alias) ?? 0
  if (count >= 4) throw new ProxyError(t`Too many upstream requests.`)
  inFlight.set(source.alias, count + 1)
  try {
    const token = source.oauth ? await upstreamAccessToken(source, makeFetch).catch(() => {
      throw new ProxyError(t`Upstream OAuth is unavailable. Check the connection or reconnect in MCP Proxy.`)
    }) : proxyToken(source)
    const endpoint = source.oauth ? proxyOAuthUrl(source.url, source.local) : proxyUrl(source.url, source.local, !!token)
    const signal = AbortSignal.timeout(12_000)
    const network = makeFetch(endpoint, source.local, signal)
    const client = new Client({ name: 'home-mcp-hub-proxy', version: HUB_VERSION }, { capabilities: {}, jsonSchemaValidator: proxyObjectValidator })
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { redirect: 'error' },
      fetch: source.oauth && token ? async (input, init) => {
        const response = await network.fetcher(input, init)
        if (response.status === 401) rejectUpstreamAccessToken(source, token!)
        return response
      } : network.fetcher,
      ...(token ? { authProvider: { token: async () => token } } : {}),
    })
    try {
      await client.connect(transport, { signal })
      return await fn(client, signal, token)
    } catch (error) {
      if (error instanceof ProxyError) throw error
      // The SDK or a remote server may include URL, token or response content in errors.
      throw new ProxyError(t`MCP server did not respond. Check its URL, token and network settings.`)
    } finally {
      if (transport.sessionId && !signal.aborted) {
        const timer = AbortSignal.timeout(500)
        await Promise.race([transport.terminateSession().catch(() => undefined), new Promise<void>((resolve) => {
          timer.addEventListener('abort', () => resolve(), { once: true })
          if (timer.aborted) resolve()
        })])
      }
      await client.close().catch(() => undefined)
      await network.close().catch(() => undefined)
    }
  } finally {
    const current = (inFlight.get(source.alias) ?? 1) - 1
    if (current) inFlight.set(source.alias, current)
    else inFlight.delete(source.alias)
  }
}

export function proxyToolName(alias: string, remoteName: string) {
  return `${alias}__${remoteName}`
}

function safeList(client: Client, signal: AbortSignal, token?: string) {
  return (async () => {
    const tools = new Map<string, ProxyTool>()
    let cursor: string | undefined
    const seen = new Set<string>()
    let checked = 0
    do {
      const result = await client.listTools(cursor ? { cursor } : undefined, { signal })
      for (const raw of result.tools) {
        if (++checked > MAX_TOOLS) throw new ProxyError(t`The MCP server exposes too many tools.`)
        // Check for a leaked credential before clipping its possible location in the description.
        const description = raw.description
        if (token && description?.includes(token)) continue
        const candidate = description && description.length > MAX_TOOL_DESCRIPTION
          ? { ...raw, description: description.slice(0, MAX_TOOL_DESCRIPTION - 1) + '…' }
          : raw
        const tool = toolSchema.safeParse(candidate)
        const serialized = tool.success ? JSON.stringify(tool.data) : ''
        if (!tool.success || serialized.length > 12_000 || (token && serialized.includes(token))) continue
        if (tools.has(tool.data.name)) throw new ProxyError(t`The MCP server returned duplicate tool names.`)
        tools.set(tool.data.name, tool.data)
      }
      cursor = result.nextCursor
      if (cursor && (seen.has(cursor) || seen.size >= 15)) throw new ProxyError(t`The MCP tool list is incomplete.`)
      if (cursor) seen.add(cursor)
    } while (cursor)
    return [...tools.values()]
  })()
}

export function discoverProxyTools(source: ProxySource, makeFetch: GuardedFetch = guardedProxyFetch) {
  return withUpstream(source, safeList, makeFetch)
}

export function sanitizeProxyResult(result: CallToolResult, token?: string): CallToolResult {
  const content = result.content.flatMap((item): CallToolResult['content'] => {
    if (item.type === 'text') return [{ type: 'text', text: token ? item.text.replaceAll(token, '[redacted]') : item.text }]
    if (item.type === 'image' && (!token || !item.data.includes(token)) && /^image\/(png|jpeg|webp|gif)$/.test(item.mimeType)) {
      return [{ type: 'image', data: item.data, mimeType: item.mimeType }]
    }
    return []
  })
  const structured = result.structuredContent
  const safeStructured = !!structured && (!token || !JSON.stringify(structured).includes(token))
  return {
    content: content.length || safeStructured ? content : [{ type: 'text', text: t`This MCP response type is not supported by the proxy.` }],
    ...(safeStructured ? { structuredContent: structured } : {}),
    ...(result.isError || (!content.length && !safeStructured) ? { isError: true } : {}),
  }
}

export function callProxyTool(source: ProxySource, name: string, args: Record<string, unknown>, makeFetch: GuardedFetch = guardedProxyFetch) {
  if (!source.enabled || !source.allowed.includes(name)) throw new ProxyError(t`This MCP tool is not enabled.`)
  return withUpstream(source, async (client, signal, token) => {
    const approved = source.tools.find((tool) => tool.name === name)
    const actual = (await safeList(client, signal, token)).find((tool) => tool.name === name)
    if (!approved || !actual || JSON.stringify(approved) !== JSON.stringify(actual)) {
      throw new ProxyError(t`The MCP tool changed. Discover and approve it again.`)
    }
    if (source.oauth && proxySource(source.alias)?.revision !== source.revision) {
      throw new ProxyError(t`This MCP tool is not enabled.`)
    }
    const result = await client.callTool({ name, arguments: args }, { signal })
    return sanitizeProxyResult(result, token)
  }, makeFetch)
}
