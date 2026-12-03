'use client'

import { useActionState, useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { provisionMemberAction, startMemberProvisionAction } from '@/app/admin/users/actions'
import { t } from '@/components/i18n-client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

export function ProvisionForm() {
  const [attempt, setAttempt] = useState(0)
  return <ProvisionAttempt key={attempt} restart={() => setAttempt((n) => n + 1)} />
}

function ProvisionAttempt({ restart }: { restart: () => void }) {
  const [setup, prepare, pending] = useActionState(
    async (_previous: Awaited<ReturnType<typeof startMemberProvisionAction>> | null, form: FormData) =>
      startMemberProvisionAction(String(form.get('email') ?? '')),
    null,
  )
  if (setup?.ok) return <ConfirmProvision setup={setup} restart={restart} />
  return <form action={prepare} className="grid gap-3">
    <label className="grid gap-1.5">{t`Email (sign-in)`}<Input name="email" type="email" autoComplete="off" required maxLength={254} /></label>
    <p className="text-sm text-subtle">{t`Set the password and pair the user’s authenticator before creating the account.`}</p>
    {setup && <p role="alert" className="text-sm text-err">{setup.error}</p>}
    <Button className="justify-self-start" type="submit" disabled={pending}>{t`Generate setup QR code`}</Button>
  </form>
}

function ConfirmProvision({ setup, restart }: { setup: { email: string; uri: string; draft: string }; restart: () => void }) {
  const [state, submit, pending] = useActionState(provisionMemberAction, {})
  const [qr, setQr] = useState<string>()
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  useEffect(() => {
    void QRCode.toDataURL(setup.uri, { margin: 2, width: 192 }).then(setQr).catch(() => undefined)
  }, [setup.uri])
  useEffect(() => {
    if (!state.backupCodes) return
    setPassword('')
    setConfirm('')
  }, [state.backupCodes])
  if (state.backupCodes) return <div className="grid gap-3">
    <p role="status">{t`Account created`}: {setup.email}</p>
    <p className="text-sm text-subtle">{t`Save these one-time backup codes now and give them to the user privately. They will not be shown again.`}</p>
    <ul className="grid grid-cols-2 gap-1 rounded-md border p-3 font-mono text-sm">
      {state.backupCodes.map((code, index) => <li key={index}>{code}</li>)}
    </ul>
    <Button className="justify-self-start" type="button" onClick={restart}>{t`Done`}</Button>
  </div>

  return <form action={submit} className="grid gap-3">
    <input type="hidden" name="draft" value={setup.draft} />
    <p className="break-all text-sm text-subtle">{t`Email (sign-in)`}: {setup.email}</p>
    <label className="grid gap-1.5">{t`Display name`}<Input name="name" required maxLength={64} value={name} onChange={(e) => setName(e.target.value)} /></label>
    <label className="grid gap-1.5">{t`Password`}<Input name="password" type="password" autoComplete="new-password" required minLength={12} maxLength={128} value={password} onChange={(e) => setPassword(e.target.value)} /></label>
    <label className="grid gap-1.5">{t`Confirm password`}<Input name="confirm" type="password" autoComplete="new-password" required minLength={12} maxLength={128} value={confirm} onChange={(e) => setConfirm(e.target.value)} /></label>
    <h3 className="font-semibold">{t`Set up required 2FA`}</h3>
    <p className="text-sm text-subtle">{t`Scan on the user’s device and enter a code from their authenticator. The QR code is secret and expires in 10 minutes.`}</p>
    {qr && (
      // eslint-disable-next-line @next/next/no-img-element
      <img src={qr} alt={t`QR code for the authenticator app`} width={192} height={192} className="rounded-md bg-white" />
    )}
    <details className="text-sm"><summary>{t`Or enter the key by hand`}</summary>
      <code className="break-all">{new URL(setup.uri).searchParams.get('secret')}</code>
    </details>
    <label className="grid gap-1.5">{t`Code from the app`}<Input name="code" inputMode="numeric" autoComplete="off" pattern="[0-9]{6}" maxLength={6} required /></label>
    {state.error && <p role="alert" className="text-sm text-err">{state.error}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="submit" disabled={pending}>{t`Create account`}</Button>
      <Button type="button" variant="default" disabled={pending} onClick={restart}>{t`Start again`}</Button>
    </div>
  </form>
}
