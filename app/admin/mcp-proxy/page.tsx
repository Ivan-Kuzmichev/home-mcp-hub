import Link from 'next/link'
import { PageHeader } from '@/components/admin/page-header'
import { buttonVariants } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Input } from '@/components/ui/input'
import { t } from '@/lib/i18n'
import { proxyToolName } from '@/lib/mcp-proxy/client'
import { listProxySources, type ProxySource } from '@/lib/mcp-proxy/store'
import { href } from '@/lib/prefix'
import { requireAdmin } from '@/lib/session'
import { allowProxyToolsAction, deleteProxyAction, discoverProxyAction, saveProxyAction } from './actions'
import { ProxyForm } from './forms'

export const dynamic = 'force-dynamic'
const PAGE = '/admin/mcp-proxy'

export default async function McpProxyPage({ searchParams }: { searchParams: Promise<{ source?: string; add?: string; edit?: string }> }) {
  await requireAdmin()
  const params = await searchParams
  const sources = listProxySources().sort((a, b) => a.label.localeCompare(b.label))
  const selected = sources.find((s) => s.alias === params.source) ?? sources[0]
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <PageHeader title="MCP Proxy" subtitle={t`Publish selected tools from external MCP servers through the existing hub connection.`} />
        <Link className={buttonVariants({ variant: 'primary' })} href={href(`${PAGE}?add=1`)}>{t`Add MCP server`}</Link>
      </div>
      <div className="grid min-w-0 items-start gap-3.5 md:grid-cols-[minmax(190px,255px)_minmax(0,1fr)]">
        <Card className="gap-2 p-4">
          <h2 className="text-base">{t`MCP servers`}</h2>
          {sources.map((s) => (
            <Link key={s.alias} href={href(`${PAGE}?source=${s.alias}`)} aria-current={params.add !== '1' && selected?.alias === s.alias ? 'page' : undefined}
              className={`grid gap-1 rounded-md border p-3 text-foreground no-underline ${params.add !== '1' && selected?.alias === s.alias ? 'border-primary/50 bg-primary/10' : 'bg-panel hover:bg-secondary'}`}>
              <span className="break-all font-semibold">{s.label}</span>
              <span className="break-all font-mono text-xs text-subtle">{s.alias} · Streamable HTTP</span>
              <span className="text-xs text-subtle">{s.enabled ? t`Published: ${s.allowed.length} of ${s.tools.length}` : t`MCP server disabled`}</span>
            </Link>
          ))}
          {!sources.length && <p className="text-sm text-subtle">{t`No MCP servers yet.`}</p>}
        </Card>
        {params.add === '1' || !selected
          ? <ServerSettings key="new" />
          : params.edit === '1'
            ? <ServerSettings key={selected.revision} source={selected} />
            : <ServerTools key={selected.alias} source={selected} />}
      </div>
    </>
  )
}

function ServerSettings({ source }: { source?: ProxySource }) {
  return (
    <Card className="gap-4 p-4 md:p-5">
      <h2 className="text-lg">{source ? t`Edit MCP server` : t`Add MCP server`}</h2>
      <ProxyForm action={saveProxyAction} submit={t`Save MCP server`} variant="primary">
        {source && <><input type="hidden" name="edit" value="1" /><input type="hidden" name="alias" value={source.alias} /><input type="hidden" name="revision" value={source.revision} /></>}
        <label className="grid gap-1.5">{t`MCP server name`}<Input name="label" required maxLength={64} defaultValue={source?.label} /></label>
        <label className="grid gap-1.5">{t`Tool name prefix`}<Input name={source ? undefined : 'alias'} readOnly={!!source} required={!source} maxLength={24} pattern="[a-z][a-z0-9_]*" placeholder="memory" defaultValue={source?.alias} /></label>
        <label className="grid gap-1.5">{t`MCP endpoint URL`}<Input name="url" type="url" required maxLength={512} placeholder="https://memory.example/mcp" defaultValue={source?.url} /></label>
        <label className="grid gap-1.5">
          {t`Upstream authentication`}
          <select name="auth" className="h-10 rounded-md border border-input bg-background px-3" defaultValue={source?.secret ? 'bearer' : 'none'}>
            <option value="none">{t`No authentication`}</option>
            <option value="bearer">Bearer</option>
          </select>
        </label>
        <label className="grid gap-1.5">
          {t`Bearer token`}
          <Input name="token" type="password" autoComplete="new-password" maxLength={4096} placeholder={source?.secret ? t`Token set. Leave blank to keep it.` : undefined} />
          <span className="text-xs text-subtle">{t`The token is encrypted and never returned to the browser. Changing the endpoint or credentials resets tool approval.`}</span>
        </label>
        <label className="flex items-start gap-2"><input className="mt-1 accent-primary" type="checkbox" name="local" defaultChecked={source?.local} />{t`Allow private network addresses for this server`}</label>
        <label className="flex items-center gap-2"><input className="accent-primary" type="checkbox" name="enabled" defaultChecked={source?.enabled ?? true} />{t`Enable this MCP server`}</label>
      </ProxyForm>
    </Card>
  )
}

function ServerTools({ source }: { source: ProxySource }) {
  return (
    <Card className="gap-4 p-4 md:p-5">
      <div className="flex flex-wrap justify-between gap-3">
        <div className="min-w-0">
          <h2 className="break-all text-lg">{source.label}</h2>
          <p className="break-all font-mono text-xs text-subtle">{source.url}</p>
          <p className="mt-1 text-xs text-subtle">{source.secret ? t`Bearer token is set` : t`No authentication`}</p>
        </div>
        <Link className={buttonVariants({ size: 'sm' })} href={href(`${PAGE}?source=${source.alias}&edit=1`)}>{t`Edit MCP server`}</Link>
      </div>
      <ProxyForm action={discoverProxyAction} submit={t`Check connection and discover tools`}>
        <input type="hidden" name="alias" value={source.alias} />
      </ProxyForm>
      <div className="border-t border-divider pt-4">
        <h3 className="text-base">{t`MCP tools`}</h3>
        <p className="mt-1 text-sm text-subtle">{t`New tools stay off until you approve them. Approved tools are available to connected hub clients.`}</p>
      </div>
      {!!source.tools.length && <ProxyForm key={source.revision} action={allowProxyToolsAction} submit={t`Save tool selection`} variant="primary">
        <input type="hidden" name="alias" value={source.alias} />
        <input type="hidden" name="revision" value={source.revision} />
        <div className="grid divide-y divide-divider rounded-md border border-border">
          {source.tools.map((tool) => (
            <label key={tool.name} className="flex min-w-0 items-start gap-3 p-3">
              <input type="checkbox" className="mt-1.5 size-4 shrink-0 accent-primary" name="allowed" value={tool.name} defaultChecked={source.allowed.includes(tool.name)} />
              <span className="min-w-0 flex-1">
                <span className="block break-all font-mono">{proxyToolName(source.alias, tool.name)}</span>
                {tool.description && <span className="block break-words text-sm text-subtle">{tool.description}</span>}
              </span>
              <span className="shrink-0 rounded bg-secondary px-2 py-1 text-xs text-subtle">
                {tool.annotations?.destructiveHint ? t`May be destructive` : tool.annotations?.readOnlyHint ? t`Read-only hint` : t`May change data`}
              </span>
            </label>
          ))}
        </div>
      </ProxyForm>}
      <ConfirmButton action={deleteProxyAction} fields={{ alias: source.alias, revision: source.revision }} label={t`Remove MCP server`} confirmLabel={t`Confirm removal`} />
    </Card>
  )
}
