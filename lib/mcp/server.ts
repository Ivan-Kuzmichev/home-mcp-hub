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
import { MCP_SCOPE } from '../auth'
import { LOGO_DATA_URI, LOGO_PNG_DATA_URI } from '../brand'
import { getCustomInstructions } from '../settings'
import { HUB_VERSION } from '../version'
import { allowsTool, connectorGrant, proxyGrant } from '../members/permissions'
import { principalFor } from '../members/store'
import { callProxyTool, proxyObjectValidator, proxyToolName, ProxyError } from '../mcp-proxy/client'
import { listProxySources, proxySource } from '../mcp-proxy/store'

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
export function buildGuide(): string {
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
  const principal = mcpContext.getStore()?.principal
  if (principal?.kind === 'member') return [t`Use only the tools available to this Home Hub account.`, principal.instructions].filter(Boolean).join('\n')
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
async function runLogged(name: string, connectorId: string, args: unknown, fn: () => Promise<ToolOutput>) {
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

function canCallGrant(grant: string): boolean {
  const principal = mcpContext.getStore()?.principal
  if (principal?.kind !== 'member') return true
  const current = principalFor(principal.userId)
  return current?.kind === 'member' && allowsTool(current, grant)
}

function registerConnectorTool(server: McpServer, connectorId: string, tool: ErasedTool, config: unknown): void {
  server.registerTool(
    tool.name,
    { title: tr(tool.title), description: tr(tool.description), inputSchema: localizeSchema(tool.inputSchema), annotations: tool.annotations, _meta: AUTH_META },
    async (args: unknown) =>
      canCallGrant(connectorGrant(connectorId, tool.name))
        ? runLogged(tool.name, connectorId, args, () => tool.run(args, { config, resolveResult: (id) => resolveResult(id, jackettAccess()) }))
        : text(t`This MCP tool is not enabled.`, true),
  )
}

async function hubStatus(): Promise<string> {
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
  return [t`Home Hub v${HUB_VERSION} · uptime ${formatUptime(Date.now() - startedAt)}`, ...lines].join('\n')
}

/** Called for every MCP request: tools reflect the current connector settings. */
function initializeServer(server: McpServer): void {
  const principal = mcpContext.getStore()?.principal
  const restricted = principal?.kind === 'member'
  // Diagnostics, global instructions and script execution are owner only.
  if (!restricted) server.registerTool(
    'hub_status',
    {
      title: t`Hub status`,
      description: t`Hub version and service state: what is connected, whether it responds, versions. The first tool for debugging.`,
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: AUTH_META,
    },
    async (args: unknown) => runLogged('hub_status', 'hub', args, hubStatus),
  )

  // Only with «Свой initialize»: then the full rules are no longer in the instructions.
  if (!restricted && getCustomInstructions().enabled) {
    server.registerTool(
      'hub_guide',
      {
        title: t`Hub rules`,
        description: t`Full rules for Home Hub: how to search and download, what to pick, Paperless, prototypes, scripts and the user's notes. Call before the first action with the hub in a chat.`,
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true, openWorldHint: false },
        _meta: AUTH_META,
      },
      async (args: unknown) => runLogged('hub_guide', 'hub', args, async () => buildGuide()),
    )
  }

  // Tool names are global in MCP: a clash would make registerTool throw and break every call.
  const registered = new Set(['hub_status', 'hub_guide'])
  for (const state of connectorStates()) {
    if (state.status !== 'active' || (restricted && state.connector.id === 'scripts')) continue
    for (const tool of enabledTools(state)) {
      if (!allowsTool(principal, connectorGrant(state.connector.id, tool.name))) continue
      if (registered.has(tool.name)) {
        logger.warn({ tool: tool.name, connector: state.connector.id }, 'duplicate tool name skipped')
        continue
      }
      registered.add(tool.name)
      registerConnectorTool(server, state.connector.id, tool, state.config)
    }
  }
  if (!restricted) registerCustomTools(server, registered)
  registerProxyTools(server, registered)
  // The SDK otherwise has no tools/list handler until the first tool is registered.
  if (restricted && registered.size === 2) {
    server.server.registerCapabilities({ tools: {} })
    server.server.setRequestHandler('tools/list', () => ({ tools: [] }))
  }
}

/** Remote schemas are advertised as data, not executed or compiled by the hub.
 * The upstream server validates its own arguments. Locally require an object.
 */
function registerProxyTools(server: McpServer, registered: Set<string>): void {
  const principal = mcpContext.getStore()?.principal
  for (const source of listProxySources()) {
    if (!source.enabled) continue
    for (const tool of source.tools.filter((tool) => source.allowed.includes(tool.name))) {
      const grant = proxyGrant(source, tool.name)
      if (!allowsTool(principal, grant)) continue
      const name = proxyToolName(source.alias, tool.name)
      if (registered.has(name)) continue
      registered.add(name)
      const inputSchema = fromJsonSchema<Record<string, unknown>>(tool.inputSchema, proxyObjectValidator)
      server.registerTool(name, {
        title: name,
        description: tool.description,
        inputSchema,
        annotations: {
          readOnlyHint: tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true,
          destructiveHint: tool.annotations?.destructiveHint === true || (tool.annotations?.destructiveHint !== false && tool.annotations?.readOnlyHint !== true),
          openWorldHint: true,
        },
        _meta: AUTH_META,
      }, async (args) => {
        if (!canCallGrant(grant)) return text(t`This MCP tool is not enabled.`, true)
        const started = Date.now()
        let ok = false
        try {
          const current = proxySource(source.alias)
          if (!current || current.revision !== source.revision) return text(t`This MCP tool is not enabled.`, true)
          const result = await callProxyTool(current, tool.name, args)
          ok = !result.isError
          return result
        } catch (error) {
          return text(error instanceof ProxyError ? error.message : t`MCP server did not respond. Check its URL, token and network settings.`, true)
        } finally {
          const ctx = mcpContext.getStore()
          logToolCall({ tool: name, connectorId: 'mcp-proxy', args: undefined, ok, durationMs: Date.now() - started, clientId: ctx?.clientId, ip: ctx?.ip })
        }
      })
    }
  }
}

/** Approved, switched-on MCP tools from the Scripts screen — only while that connector is on. */
function registerCustomTools(server: McpServer, registered: Set<string>): void {
  if (!activeConfig('scripts')) return
  for (const s of listScripts()) {
    if (s.kind !== 'tool' || statusOf(s) !== 'active' || !s.spec) continue
    if (registered.has(s.name)) {
      logger.warn({ tool: s.name }, 'duplicate tool name skipped')
      continue
    }
    registered.add(s.name)
    const spec = s.spec
    server.registerTool(
      s.name,
      {
        title: s.name,
        description: s.description,
        inputSchema: inputSchemaOf(spec),
        annotations: spec.readOnly ? { readOnlyHint: true, openWorldHint: true } : { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        _meta: AUTH_META,
      },
      async (args: unknown) =>
        runLogged(s.name, 'scripts', args, async () => {
          const r = await executeTool(s.id, inputSchemaOf(spec).parse(args))
          if (!r.ok) throw new ToolError(r.error ?? t`error`)
          return r.output ?? (r.logs.length ? r.logs.join('\n') : t`Done`)
        }),
    )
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
    globalForMcp.__hubMcp = { key, handler: createMcpHandler(initializeServer, { serverInfo, instructions }) }
  }
  return globalForMcp.__hubMcp.handler
}
