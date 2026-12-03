import { connectorStates, enabledTools } from '../connectors/active'
import { tr } from '../i18n'
import { listProxySources, type ProxySource } from '../mcp-proxy/store'
import type { Principal } from './store'

export const connectorGrant = (connector: string, tool: string) => `connector/${connector}/${tool}`
// A changed upstream (including credential replacement) must be selected again.
export const proxyGrant = (source: ProxySource, name: string) => `proxy/${source.alias}/${source.revision}/${name}`
export function allowsTool(principal: Principal | undefined, grant: string): boolean {
  return !principal || principal.kind === 'owner' || principal.tools.includes(grant)
}

export function memberToolGroups() {
  const groups = connectorStates().flatMap((state) => state.status !== 'active' || state.connector.id === 'scripts' ? [] : [{
    id: state.connector.id, label: tr(state.connector.name),
    tools: enabledTools(state).map((tool) => ({ key: connectorGrant(state.connector.id, tool.name), name: tool.name, title: tr(tool.title), readOnly: tool.annotations.readOnlyHint === true && tool.annotations.destructiveHint !== true })),
  }])
  for (const source of listProxySources()) {
    if (!source.enabled) continue
    groups.push({ id: `proxy/${source.alias}`, label: source.label, tools: source.tools.filter((tool) => source.allowed.includes(tool.name)).map((tool) => ({
      key: proxyGrant(source, tool.name), name: `${source.alias}__${tool.name}`, title: tool.name,
      readOnly: tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true,
    })) })
  }
  return groups.filter((group) => group.tools.length > 0)
}
