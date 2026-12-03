import { MemberForm } from '@/components/members/forms'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { t } from '@/lib/i18n'
import { inviteAvailable } from '@/lib/members/store'
import { activateMemberAction } from './actions'

export const dynamic = 'force-dynamic'
export const metadata = { robots: { index: false, follow: false } }

export default async function JoinPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  return <main className="flex min-h-dvh items-center justify-center p-5"><Card className="w-full max-w-[440px] gap-4 p-6">
    <h1 className="text-xl font-semibold">{t`Join Home Hub`}</h1>
    {inviteAvailable(token) ? <>
      <p className="text-sm text-subtle">{t`Set a password, then sign in with the invited email and enable 2FA.`}</p>
      <MemberForm action={activateMemberAction} submit={t`Create account`}>
        <input type="hidden" name="token" value={token} />
        <label className="grid gap-1.5">{t`Password`}<Input name="password" type="password" autoComplete="new-password" required minLength={12} maxLength={128} /></label>
        <label className="grid gap-1.5">{t`Confirm password`}<Input name="confirm" type="password" autoComplete="new-password" required minLength={12} maxLength={128} /></label>
      </MemberForm>
    </> : <p>{t`This invitation is invalid, expired or already used.`}</p>}
  </Card></main>
}
