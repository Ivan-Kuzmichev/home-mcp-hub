import { createHash } from 'node:crypto'
import { getLang, t, tr } from '../i18n'
import { localizeSchema } from '../i18n/schema'
import { fromJsonSchema, type McpServer } from '@modelcontextprotocol/server'
import { createMcpHandler } from 'mcp-handler'
import { z } from 'zod'
import { activeConfig, connectorStates, enabledTools } from '../connectors/active'
import { connectorInstructions, visibleTools } from '../connectors/instructions'
import { scrub } from '../connectors/http'
import { resolveResult, type JackettLinkAccess } from '../connectors/resolve'
import { checkConnector } from '../connectors/health'
import { outputText, ToolError, type ErasedTool, type ToolOutput } from '../connectors/types'
import { logToolCall } from '../journal'
import { executeTool } from '../scripts/scheduler'
import { listScripts, statusOf } from '../scripts/store'
import { inputSchemaOf } from '../scripts/tool-spec'
import { logger } from '../logger'
import { mcpContext } from './context'
import { clientCanCallTool, currentToolSelection, selectionAllows, type ToolSelection } from './client-tool-policy'
import { MCP_SCOPE } from '../auth'
import { LOGO_DATA_URI, LOGO_PNG_DATA_URI } from '../brand'
import { getCustomInstructions } from '../settings'
import { HUB_VERSION } from '../version'
import { callProxyTool, proxyObjectValidator, proxyToolName, ProxyError } from '../mcp-proxy/client'
import { listProxySources, proxySource, proxyVisibleTo } from '../mcp-proxy/store'

/** OpenAI hosts reliably use only the start of the server instructions. */
export const INSTRUCTIONS_HEAD = 512

/**
 * Server instructions, built from the connectors that are on right now: the model does not read
 * about services the hub does not have or tools that are switched off. Paperless labeling rules
 * are not here — they come with the Paperless read tools.
 *
 * Order matters: ChatGPT keeps roughly the first 512 characters, so the short rules for every
 * tool come first and the connector parts follow. The list of services is left out — the model
 * sees it in the tools anyway.
 */
function restrictedGuide(): string {
  return t`This OAuth client has limited tool access. Use only the tools shown for this connection.`
}

export function buildGuide(): string {
  if (currentToolSelection() !== null) return restrictedGuide()
  const states = connectorStates()
  const tools = visibleTools(states)
  const active = states.filter((s) => s.status === 'active')
  const lines = [
    t`Home Hub is the user's home hub. Keep answers short: they read on a phone.`,
    t`Ask before deleting with files and other irreversible actions. If something does not work, call hub_status.`,
    ...active.map((s) => connectorInstructions(s.connector, s.row, s.config, tools).text),
  ]
  return lines.filter((l): l is string => !!l).join('\n')
}

/** Text sent in `initialize`: the admin's own when «Свой initialize» is on, the full guide otherwise. */
export function buildInstructions(): string {
  if (currentToolSelection() !== null) return restrictedGuide()
  const custom = getCustomInstructions()
  return custom.enabled && custom.text.trim() ? custom.text.trim() : buildGuide()
}

/** Starting text for «Свой initialize»: what the hub has, and where the full rules are. */
export function defaultCustomInstructions(): string {
  const names = connectorStates()
    .filter((s) => s.status === 'active')
    .map((s) => tr(s.connector.name))
  return [
    t`Home Hub is the user's home hub${names.length ? `: ${names.join(', ')}` : ''}.`,
    t`For the full rules of the hub, call hub_guide before the first action with it in this chat.`,
    t`Keep answers short: the user reads on a phone. Ask before deleting and other irreversible actions.`,
  ].join('\n')
}

const startedAt = Date.now()
const STATUS_CHECK_TIMEOUT_MS = 8_000

function formatUptime(ms: number): string {
  const min = Math.floor(ms / 60_000)
  if (min < 60) return t`${min} min`
  const h = Math.floor(min / 60)
  if (h < 48) return t`${h} h ${min % 60} min`
  return t`${Math.floor(h / 24)} d`
}

/**
 * Every tool needs the OAuth token (OpenAI Apps SDK `securitySchemes`): ChatGPT offers to link
 * the account only for tools that declare it. The SDK passes `_meta` through as is.
 */
const AUTH_META = { securitySchemes: [{ type: 'oauth2', scopes: [MCP_SCOPE] }] }

function text(value: string, isError = false) {
  return { content: [{ type: 'text' as const, text: value }], ...(isError ? { isError: true } : {}) }
}

function toContent(out: ToolOutput) {
  if (typeof out === 'string') return text(out)
  return {
    content: [
      { type: 'text' as const, text: out.text },
      ...(out.images ?? []).map((img) => ({ type: 'image' as const, data: img.data, mimeType: img.mimeType })),
    ],
  }
}

function jackettAccess(): JackettLinkAccess | null {
  const cfg = activeConfig('jackett') as { baseUrl?: string; apiKey?: string } | null
  return cfg?.baseUrl && cfg.apiKey ? { baseUrl: cfg.baseUrl, apiKey: cfg.apiKey } : null
}

/** Run a tool, turn errors into short messages and write the journal entry. */
async function runLogged(key: string, name: string, connectorId: string, args: unknown, fn: () => Promise<ToolOutput>) {
  if (!clientCanCallTool(key, name)) return text(t`This MCP tool is not enabled.`, true)
  const started = Date.now()
  const ctx = mcpContext.getStore()
  const log = (ok: boolean, message: string) =>
    logToolCall({ tool: name, connectorId, args, ok, [ok ? 'result' : 'error']: message, durationMs: Date.now() - started, clientId: ctx?.clientId, ip: ctx?.ip })
  try {
    const result = await fn()
    log(true, outputText(result))
    return toContent(result)
  } catch (error) {
    let message: string
    if (error instanceof ToolError) message = error.message
    else if (error instanceof z.ZodError) message = t`Invalid parameters: ${error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
    else {
      message = t`Hub internal error: ${scrub(error instanceof Error ? error.message : String(error))}`
      logger.error({ tool: name, err: message }, 'tool failed')
    }
    log(false, message)
    return text(message, true)
  }
}

function registerConnectorTool(server: McpServer, key: string, connectorId: string, tool: ErasedTool, config: unknown): void {
  server.registerTool(
    tool.name,
    { title: tr(tool.title), description: tr(tool.description), inputSchema: localizeSchema(tool.inputSchema), annotations: tool.annotations, _meta: AUTH_META },
    async (args: unknown) =>
      runLogged(key, tool.name, connectorId, args, () => tool.run(args, { config, resolveResult: (id) => resolveResult(id, jackettAccess()) })),
  )
}

async function hubStatus(): Promise<string> {
  const uptime = t`Home Hub v${HUB_VERSION} · uptime ${formatUptime(Date.now() - startedAt)}`
  if (currentToolSelection() !== null) return uptime
  const states = connectorStates()
  const lines = await Promise.all(
    states.map(async (s) => {
      const name = tr(s.connector.name)
      switch (s.status) {
        case 'unconfigured':
          return t`• ${name}: not set up`
        case 'disabled':
          return t`• ${name}: off in the admin panel`
        case 'invalid':
          return t`• ${name}: settings incomplete — open the admin panel`
        case 'active': {
          const r = await checkConnector(s, STATUS_CHECK_TIMEOUT_MS)
          const tools = enabledTools(s).length
          return r.ok ? t`• ${name}: OK · ${r.summary} · ${tools} tools` : t`• ${name}: error — ${r.summary}`
        }
      }
    }),
  )
  return [uptime, ...lines].join('\n')
}

export type ClientToolOption = { key: string; name: string; title: string; group: string }
type OfferTool = (key: string, name: string, title: string, group: string, register: () => void) => void

/** Keep discovery, permissions UI and callbacks on the same catalog and collision rules. */
function visitTools(subject: string | undefined, server?: McpServer, selection: ToolSelection | null = null): ClientToolOption[] {
  const tools: ClientToolOption[] = []
  const offer: OfferTool = (key, name, title, group, register) => {
    if (!selectionAllows(selection, key, name)) return
    tools.push({ key, name, title, group })
    if (server) register()
  }
  offer('hub:hub_status', 'hub_status', t`Hub status`, 'Home Hub', () => server?.registerTool(
    'hub_status',
    {
      title: t`Hub status`,
      description: t`Hub version and service state: what is connected, whether it responds, versions. The first tool for debugging.`,
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: AUTH_META,
    },
    async (args: unknown) => runLogged('hub:hub_status', 'hub_status', 'hub', args, hubStatus),
  ))

  // Only with «Свой initialize»: then the full rules are no longer in the instructions.
  if (getCustomInstructions().enabled) {
    offer('hub:hub_guide', 'hub_guide', t`Hub rules`, 'Home Hub', () => server?.registerTool(
      'hub_guide',
      {
        title: t`Hub rules`,
        description: t`Full rules for Home Hub: how to search and download, what to pick, Paperless, prototypes, scripts and the user's notes. Call before the first action with the hub in a chat.`,
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true, openWorldHint: false },
        _meta: AUTH_META,
      },
      async (args: unknown) => runLogged('hub:hub_guide', 'hub_guide', 'hub', args, async () => buildGuide()),
    ))
  }

  // Tool names are global in MCP: a clash would make registerTool throw and break every call.
  const registered = new Set(['hub_status', 'hub_guide'])
  for (const state of connectorStates()) {
    if (state.status !== 'active') continue
    for (const tool of enabledTools(state)) {
      if (registered.has(tool.name)) {
        logger.warn({ tool: tool.name, connector: state.connector.id }, 'duplicate tool name skipped')
        continue
      }
      registered.add(tool.name)
      const key = `connector:${state.connector.id}:${tool.name}`
      offer(key, tool.name, tr(tool.title), tr(state.connector.name), () => {
        if (server) registerConnectorTool(server, key, state.connector.id, tool, state.config)
      })
    }
  }
  registerCustomTools(server, registered, offer)
  registerProxyTools(server, registered, offer, subject)
  return tools
}

export function listClientToolOptions(subject: string): ClientToolOption[] {
  return visitTools(subject)
}

/** Called for every MCP request; the verified OAuth client comes from request context. */
function initializeServer(server: McpServer): void {
  visitTools(mcpContext.getStore()?.subject, server, currentToolSelection())
}

/** Remote schemas are advertised as data, not executed or compiled by the hub.
 * The upstream server validates its own arguments. Locally require an object.
 */
function registerProxyTools(server: McpServer | undefined, registered: Set<string>, offer: OfferTool, subject?: string): void {
  for (const source of listProxySources()) {
    if (!source.enabled || !proxyVisibleTo(source, subject)) continue
    for (const tool of source.tools.filter((tool) => source.allowed.includes(tool.name))) {
      const name = proxyToolName(source.alias, tool.name)
      if (registered.has(name)) continue
      registered.add(name)
      // A re-reviewed, materially changed tool is not implicitly granted by an old policy.
      const schemaVersion = createHash('sha256').update(JSON.stringify(tool)).digest('hex')
      const key = `proxy:${source.accessId ?? source.revision}:${name}:${schemaVersion}`
      offer(key, name, name, source.label, () => server?.registerTool(name, {
        title: name,
        description: tool.description,
        inputSchema: fromJsonSchema<Record<string, unknown>>(tool.inputSchema, proxyObjectValidator),
        annotations: {
          readOnlyHint: tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true,
          destructiveHint: tool.annotations?.destructiveHint === true || (tool.annotations?.destructiveHint !== false && tool.annotations?.readOnlyHint !== true),
          openWorldHint: true,
        },
        _meta: AUTH_META,
      }, async (args) => {
        if (!clientCanCallTool(key, name)) return text(t`This MCP tool is not enabled.`, true)
        const started = Date.now()
        let ok = false
        try {
          const current = proxySource(source.alias)
          if (!current || !proxyVisibleTo(current, mcpContext.getStore()?.subject) || current.revision !== source.revision) return text(t`This MCP tool is not enabled.`, true)
          const result = await callProxyTool(current, tool.name, args)
          ok = !result.isError
          return result
        } catch (error) {
          return text(error instanceof ProxyError ? error.message : t`MCP server did not respond. Check its URL, token and network settings.`, true)
        } finally {
          const ctx = mcpContext.getStore()
          logToolCall({ tool: name, connectorId: 'mcp-proxy', args: undefined, ok, durationMs: Date.now() - started, clientId: ctx?.clientId, ip: ctx?.ip })
        }
      }))
    }
  }
}

/** Approved, switched-on MCP tools from the Scripts screen — only while that connector is on. */
function registerCustomTools(server: McpServer | undefined, registered: Set<string>, offer: OfferTool): void {
  if (!activeConfig('scripts')) return
  for (const s of listScripts()) {
    if (s.kind !== 'tool' || statusOf(s) !== 'active' || !s.spec) continue
    if (registered.has(s.name)) {
      logger.warn({ tool: s.name }, 'duplicate tool name skipped')
      continue
    }
    registered.add(s.name)
    const spec = s.spec
    const key = `script:${s.id}:${s.codeHash}`
    offer(key, s.name, s.name, t`Scripts`, () => server?.registerTool(
      s.name,
      {
        title: s.name,
        description: s.description,
        inputSchema: inputSchemaOf(spec),
        annotations: spec.readOnly ? { readOnlyHint: true, openWorldHint: true } : { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        _meta: AUTH_META,
      },
      async (args: unknown) =>
        runLogged(key, s.name, 'scripts', args, async () => {
          const r = await executeTool(s.id, inputSchemaOf(spec).parse(args))
          if (!r.ok) throw new ToolError(r.error ?? t`error`)
          return r.output ?? (r.logs.length ? r.logs.join('\n') : t`Done`)
        }),
    ))
  }
}

const globalForMcp = globalThis as unknown as { __hubMcp?: { key: string; handler: (req: Request) => Promise<Response> } }

/** The handler is rebuilt only when the instructions change (a connector or its notes changed). */
export function getMcpHandler(): (req: Request) => Promise<Response> {
  const instructions = buildInstructions()
  // The language is part of the key: tool descriptions follow it even when the instructions read the same.
  const key = `${getLang()}\n${instructions}`
  if (globalForMcp.__hubMcp?.key !== key) {
    // title and icons (MCP Implementation) let clients show the hub's name and logo.
    const serverInfo = { name: 'home-mcp-hub', title: 'Home Hub', version: HUB_VERSION, icons: [
        // PNG first: clients take the first icon they can draw, and ChatGPT draws PNG only.
        { src: LOGO_PNG_DATA_URI, mimeType: 'image/png', sizes: ['256x256'] },
        { src: LOGO_DATA_URI, mimeType: 'image/svg+xml', sizes: ['any'] },
      ],
    }
    globalForMcp.__hubMcp = { key, handler: createMcpHandler(initializeServer, { serverInfo, instructions, capabilities: { tools: {} } }) }
  }
  return globalForMcp.__hubMcp.handler
}
