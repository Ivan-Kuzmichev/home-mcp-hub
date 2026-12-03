import Link from 'next/link'
import { DcrToggle } from '@/components/access/dcr-toggle'
import { ProvisionForm } from '@/components/members/provision-form'
import { PageHeader } from '@/components/admin/page-header'
import { CopyValue, MemberForm, MemberToolPicker, RevokeMember } from '@/components/members/forms'
import { buttonVariants } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { hubUrls } from '@/lib/auth'
import { t } from '@/lib/i18n'
import { memberToolGroups } from '@/lib/members/permissions'
import { listMembers } from '@/lib/members/store'
import { href } from '@/lib/prefix'
import { requireAdmin } from '@/lib/session'
import { isDcrAllowed } from '@/lib/settings'
import { createMemberAction, disableMemberAction, renewInviteAction, savePermissionsAction } from './actions'

export const dynamic = 'force-dynamic'
const PAGE = '/admin/users'

export default async function UsersPage({ searchParams }: { searchParams: Promise<{ user?: string; add?: string }> }) {
  await requireAdmin()
  const params = await searchParams
  const members = listMembers()
  const selected = members.find((m) => m.id === params.user) ?? members[0]
  const add = params.add === '1' || !params.user || !selected
  const groups = memberToolGroups()
  return <>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <PageHeader title={t`Users`} subtitle={t`Invite people to selected shared tools without giving them admin access.`} />
      <Link className={buttonVariants({ variant: 'primary' })} href={href(`${PAGE}?add=1`)}>{t`Add user`}</Link>
    </div>
    <Card className="gap-2 p-4">
      <DcrToggle allowed={isDcrAllowed()} />
      <p className="text-sm text-subtle">{t`This global switch is shared with MCP access. It does not change user permissions.`}</p>
    </Card>
    <div className="grid min-w-0 items-start gap-4 md:grid-cols-[minmax(190px,255px)_minmax(0,1fr)]">
      <Card className="gap-2 p-4">
        <h2 className="font-semibold">{t`Users`}</h2>
        {members.map((m) => <Link key={m.id} href={href(`${PAGE}?user=${m.id}`)} aria-current={!add && selected?.id === m.id ? 'page' : undefined}
          className={`grid gap-1 break-all rounded-md border p-3 text-foreground no-underline ${!add && selected?.id === m.id ? 'border-primary/50 bg-primary/10' : 'hover:bg-secondary'}`}>
          <span className="font-semibold">{m.name}</span><span className="text-xs text-subtle">{!m.enabled ? t`Access revoked` : m.userId ? t`Account created` : t`Invitation pending`}</span>
        </Link>)}
        {!members.length && <p className="text-sm text-subtle">{t`No invited users yet.`}</p>}
      </Card>
      {add ? <Card className="gap-4 p-4 md:p-5">
        <h2>{t`Add user`}</h2>
        <ProvisionForm />
        <details className="rounded-md border p-3">
          <summary className="cursor-pointer">{t`Send an invitation instead`}</summary>
          <div className="mt-3">
            <MemberForm action={createMemberAction} submit={t`Create invitation`}>
              <label className="grid gap-1.5">{t`Display name`}<Input name="name" required maxLength={64} /></label>
              <label className="grid gap-1.5">{t`Email`}<Input name="email" type="email" required maxLength={254} /></label>
            </MemberForm>
          </div>
        </details>
      </Card> : <Card key={selected.id} className="gap-4 p-4 md:p-5">
        <h2 className="break-all text-lg font-semibold">{selected.name}</h2>
        <p className="break-all text-sm text-subtle">{selected.email}</p>
        {selected.enabled ? <>
          <div className="grid gap-2">
            <h3>{t`MCP connection`}</h3>
            <CopyValue value={hubUrls().resource} label={t`Copy MCP URL`} />
            <p className="text-sm text-subtle">{t`Use OAuth and this user’s account. Turn on client registration above when adding a new MCP connection.`}</p>
            {!selected.userId && <MemberForm action={renewInviteAction} submit={t`Generate a new invitation`}><input type="hidden" name="id" value={selected.id} /></MemberForm>}
          </div>
          <div className="grid gap-2 border-t pt-4">
            <h3>{t`Allowed tools`}</h3>
            <p className="text-sm text-subtle">{t`Tools use the same service accounts and data as yours. Choose only what this person may access.`}</p>
            <MemberForm action={savePermissionsAction} submit={t`Save permissions`}>
              <input type="hidden" name="id" value={selected.id} />
              {!groups.length && <p className="text-sm text-subtle">{t`No shared tools are enabled in the hub.`}</p>}
              <MemberToolPicker groups={groups} initial={selected.tools} />
              <label className="grid gap-1.5">{t`Assistant instructions`}<textarea className="rounded-md border bg-background p-2" name="instructions" rows={4} maxLength={4000} defaultValue={selected.instructions} /></label>
            </MemberForm>
          </div>
          <RevokeMember action={disableMemberAction} id={selected.id} />
        </> : <p>{t`Access revoked`}</p>}
      </Card>}
    </div>
  </>
}
