import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { SignOutButton } from '@/components/admin/sign-out-button'
import { PrefixProvider } from '@/components/prefix-provider'
import { CopyValue } from '@/components/members/forms'
import { Card } from '@/components/ui/card'
import { getAuth, hubUrls } from '@/lib/auth'
import { t } from '@/lib/i18n'
import { principalFor } from '@/lib/members/store'
import { getPrefix, href } from '@/lib/prefix'

export const dynamic = 'force-dynamic'

export default async function ConnectedPage() {
  const session = await getAuth().api.getSession({ headers: await headers() })
  if (!session?.user.twoFactorEnabled) redirect(href('/login'))
  const principal = principalFor(session.user.id)
  if (principal?.kind === 'owner') redirect(href('/admin'))
  return <PrefixProvider prefix={getPrefix()}><main className="flex min-h-dvh items-center justify-center p-5"><Card className="w-full max-w-[520px] gap-4 p-6">
    <h1 className="text-xl font-semibold">{t`MCP connection`}</h1>
    {principal ? <><p className="text-sm text-subtle">{t`Add this URL to your AI client and sign in with your own Home Hub account.`}</p>
      <CopyValue value={hubUrls().resource} label={t`Copy MCP URL`} /></> : <p>{t`Access revoked`}</p>}
    <SignOutButton withLabel />
  </Card></main></PrefixProvider>
}
