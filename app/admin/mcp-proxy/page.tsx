import { ChevronLeft, Plus } from 'lucide-react'
import Link from 'next/link'
import { PageHeader } from '@/components/admin/page-header'
import { buttonVariants } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { ConfirmButton } from '@/components/ui/confirm-button'
import { Input } from '@/components/ui/input'
import { Pill, StatusDot } from '@/components/ui/pill'
import { t } from '@/lib/i18n'
import { proxyToolName } from '@/lib/mcp-proxy/client'
import { listProxySources, type ProxySource } from '@/lib/mcp-proxy/store'
import { href } from '@/lib/prefix'
import { requireAdmin } from '@/lib/session'
import { cn } from '@/lib/utils'
import { allowProxyToolsAction, connectProxyOAuthAction, deleteProxyAction, disconnectProxyOAuthAction, discoverProxyAction, saveProxyAction } from './actions'
import { ProxyAuthFields, ProxyForm } from './forms'

export const dynamic = 'force-dynamic'
const PAGE = '/admin/mcp-proxy'

export default async function McpProxyPage({ searchParams }: { searchParams: Promise<{ source?: string; add?: string; edit?: string; oauth?: string }> }) {
  const { user } = await requireAdmin()
  const params = await searchParams
  const sources = listProxySources().filter((s) => !s.oauth || s.oauth.owner === user.id).sort((a, b) => a.label.localeCompare(b.label))
  const adding = params.add === '1'
  const selected = adding ? undefined : sources.find((s) => s.alias === params.source)
  const detail = adding || !!selected
  const editing = !!selected && params.edit === '1'
  const addHref = href(`${PAGE}?add=1`)
  const listHref = href(PAGE)
  const backHref = editing && selected ? href(`${PAGE}?source=${selected.alias}`) : listHref

  return (
    <>
      <div className={detail ? 'hidden md:block' : undefined}>
        <PageHeader
          title={t`MCP Proxy`}
          subtitle={t`Publish selected tools from external MCP servers through the existing hub connection.`}
          actions={<Link className={buttonVariants({ variant: 'primary' })} href={addHref}>{t`Add MCP server`}</Link>}
          mobileAside={<Link className={buttonVariants({ variant: 'primary', size: 'icon' })} href={addHref} aria-label={t`Add MCP server`}><Plus size={18} /></Link>}
        />
      </div>
      {detail && <header className="sticky top-0 z-10 -mx-4 -mt-4 flex h-14 items-center gap-2 border-b border-border bg-background pr-4 pl-2 md:hidden">
        <Link href={backHref} aria-label={t`Back`} className="flex size-10 shrink-0 items-center justify-center text-muted-foreground"><ChevronLeft size={22} /></Link>
        <h1 className="min-w-0 flex-1 truncate text-[17px]">{adding ? t`Add MCP server` : editing ? t`Edit MCP server` : selected?.label}</h1>
      </header>}
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] items-start gap-3.5 md:grid-cols-[320px_minmax(0,1fr)]">
        <div className={cn('flex min-w-0 flex-col gap-2.5', detail && 'hidden md:flex')}>
          {sources.map((s) => (
            <Link key={s.alias} href={href(`${PAGE}?source=${s.alias}`)} aria-current={selected?.alias === s.alias ? 'page' : undefined}
              className="min-w-0 rounded-lg text-foreground no-underline hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
              <Card className={cn('flex items-center gap-3 p-3.5 transition-colors hover:bg-secondary', selected?.alias === s.alias && 'border-primary/60 bg-secondary')}>
                <StatusDot tone={!s.enabled ? 'muted' : s.oauth && !s.oauth.grant ? 'warn' : s.allowed.length ? 'ok' : 'muted'} />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate font-semibold">{s.label}</span>
                  <span className="truncate text-xs text-subtle">{s.enabled ? t`Published: ${s.allowed.length} of ${s.tools.length}` : t`MCP server disabled`}</span>
                </span>
              </Card>
            </Link>
          ))}
          {!sources.length && <Card className="p-3.5 text-[13px] text-subtle">{t`No MCP servers yet.`}</Card>}
        </div>
        {adding
          ? <ServerSettings key="new" backHref={backHref} />
          : selected
            ? editing
              ? <ServerSettings key={`${selected.alias}:${selected.revision}`} source={selected} backHref={backHref} />
              : <ServerTools key={selected.alias} source={selected} oauthResult={params.oauth} />
            : <Card className="hidden items-center justify-center p-10 text-[13px] text-subtle md:flex">{t`Pick an MCP server to set it up`}</Card>}
      </div>
    </>
  )
}

function ServerSettings({ source, backHref }: { source?: ProxySource; backHref: string }) {
  return (
    <Card className="flex min-w-0 flex-col gap-5 p-4 md:p-5">
      <h2 className="hidden text-lg md:block">{source ? t`Edit MCP server` : t`Add MCP server`}</h2>
      <ProxyForm action={saveProxyAction} submit={t`Save MCP server`} variant="primary" footerClassName="justify-end"
        beforeSubmit={<Link className={buttonVariants()} href={backHref}>{t`Cancel`}</Link>}>
        {source && <><input type="hidden" name="edit" value="1" /><input type="hidden" name="alias" value={source.alias} /><input type="hidden" name="revision" value={source.revision} /></>}
        <label className="grid gap-1.5">{t`MCP server name`}<Input name="label" required maxLength={64} defaultValue={source?.label} /></label>
        <label className="grid gap-1.5">{t`Tool name prefix`}<Input name={source ? undefined : 'alias'} readOnly={!!source} required={!source} maxLength={24} pattern="[a-z][a-z0-9_]*" placeholder="memory" defaultValue={source?.alias} /></label>
        <label className="grid gap-1.5">{t`MCP endpoint URL`}<Input name="url" type="url" required maxLength={512} placeholder="https://memory.example/mcp" defaultValue={source?.url} /></label>
        <ProxyAuthFields initial={source?.oauth ? 'oauth' : source?.secret ? 'bearer' : 'none'} hasToken={!!source?.secret} />
        <label className="flex items-start gap-2"><input className="mt-1 accent-primary" type="checkbox" name="local" defaultChecked={source?.local} />{t`Allow private network addresses for this server`}</label>
        <label className="flex items-center gap-2"><input className="accent-primary" type="checkbox" name="enabled" defaultChecked={source?.enabled ?? true} />{t`Enable this MCP server`}</label>
      </ProxyForm>
    </Card>
  )
}

function ServerTools({ source, oauthResult }: { source: ProxySource; oauthResult?: string }) {
  const canConnect = source.enabled && !!source.oauth
  const canDiscover = !source.oauth || !!source.oauth.grant
  return (
    <Card className="flex min-w-0 flex-col gap-5 p-4 md:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="break-all text-lg">{source.label}</h2>
          <p className="break-all font-mono text-xs text-subtle">{source.url}</p>
          <Pill className="mt-1.5" tone={source.oauth ? (source.oauth.grant ? 'ok' : 'warn') : 'muted'} dot>
            {source.oauth ? (source.oauth.grant ? t`OAuth connected` : t`OAuth not connected`) : source.secret ? t`Bearer token is set` : t`No authentication`}
          </Pill>
        </div>
        <Link className={buttonVariants({ size: 'sm' })} href={href(`${PAGE}?source=${source.alias}&edit=1`)}>{t`Edit MCP server`}</Link>
      </div>
      {source.oauth && <div className="grid gap-3">
        <p className="text-sm text-subtle">{t`OAuth tools are available only to MCP clients authorized by this admin account. Review the permissions on the upstream login screen.`}</p>
        {oauthResult === 'failed' && <p role="alert" className="text-sm text-err">{t`OAuth connection did not complete. Try connecting again.`}</p>}
        {source.url.startsWith('http:') && <p className="text-sm text-err">{t`Local HTTP: OAuth traffic is not encrypted.`}</p>}
      </div>}
      {(canConnect || canDiscover) && <div className="flex min-w-0 flex-col gap-3 rounded-md border border-border bg-background p-3.5">
        <h3 className="font-medium">{t`Connection check`}</h3>
        <div className="flex min-w-0 flex-wrap items-start gap-2">
          {canConnect && <ProxyForm className="min-w-0" action={connectProxyOAuthAction}
            submit={source.oauth?.grant ? t`Reconnect OAuth` : t`Connect OAuth`} variant="primary">
            <input type="hidden" name="alias" value={source.alias} />
            <input type="hidden" name="revision" value={source.revision} />
          </ProxyForm>}
          {canDiscover && <ProxyForm className="min-w-0" action={discoverProxyAction} submit={t`Check connection and discover tools`}>
            <input type="hidden" name="alias" value={source.alias} />
          </ProxyForm>}
        </div>
      </div>}
      <div>
        <h3 className="text-base">{t`MCP tools`}</h3>
        <p className="mt-1 text-sm text-subtle">{source.oauth ? t`New tools stay off until you approve them.` : t`New tools stay off until you approve them. Approved tools are available to connected hub clients.`}</p>
      </div>
      {!!source.tools.length && <ProxyForm key={source.revision} action={allowProxyToolsAction} submit={t`Save tool selection`} variant="primary">
        <input type="hidden" name="alias" value={source.alias} />
        <input type="hidden" name="revision" value={source.revision} />
        <div className="grid divide-y divide-divider rounded-md border border-border bg-background">
          {source.tools.map((tool) => (
            <label key={tool.name} className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1 p-3 lg:grid-cols-[auto_minmax(0,1fr)_auto]">
              <input type="checkbox" className="mt-1.5 size-4 shrink-0 accent-primary" name="allowed" value={tool.name} defaultChecked={source.allowed.includes(tool.name)} />
              <span className="min-w-0 flex-1">
                <span className="block break-all font-mono">{proxyToolName(source.alias, tool.name)}</span>
                {tool.description && <span className="block break-words text-sm text-subtle">{tool.description}</span>}
              </span>
              <span className="col-start-2 min-w-0 justify-self-start lg:col-start-3">
                <Pill className="whitespace-normal" tone={tool.annotations?.destructiveHint ? 'warn' : 'muted'}>
                  {tool.annotations?.destructiveHint ? t`May be destructive` : tool.annotations?.readOnlyHint ? t`Read-only hint` : t`May change data`}
                </Pill>
              </span>
            </label>
          ))}
        </div>
      </ProxyForm>}
      <div className="flex flex-wrap items-start gap-2 border-t border-divider pt-4">
        {(source.oauth?.grant || source.oauth?.pending) && <ConfirmButton action={disconnectProxyOAuthAction}
          fields={{ alias: source.alias, revision: source.revision }} label={t`Disconnect OAuth from Hub`} confirmLabel={t`Confirm disconnection`} />}
        <ConfirmButton action={deleteProxyAction} fields={{ alias: source.alias, revision: source.revision }} label={t`Remove MCP server`} confirmLabel={t`Confirm removal`} />
      </div>
    </Card>
  )
}
