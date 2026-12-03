'use client'

import { t, tr } from '@/components/i18n-client'
import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { CodeCells } from '@/components/auth/code-cells'
import { useHref } from '@/components/prefix-provider'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { authErrorMessage, oauthRedirectUrl, useAuthClient } from '@/lib/auth-client'

type Step = 'password' | 'totp' | 'backup' | 'setup'

const STEP_LABEL: Record<Step, string> = {
  password: 'Step 1 · Password',
  totp: 'Step 2 · Second factor',
  backup: 'Step 2 · Backup code',
  setup: 'Step 2 · 2FA setup',
}

export function LoginForm({ initialStep, oauth }: { initialStep: 'password' | 'setup'; oauth: boolean }) {
  const auth = useAuthClient({ oauth })
  const href = useHref()
  const [step, setStep] = useState<Step>(initialStep)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  function go(next: Step) {
    setError(null)
    setCode('')
    setStep(next)
  }

  /** After the second factor: continue the OAuth flow, or open the account landing page. */
  function finish(data: unknown) {
    // Full navigation so the server sees the fresh session cookie.
    window.location.assign(oauthRedirectUrl(data) ?? href('/connected'))
  }

  async function submitPassword(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    const { data, error } = await auth.signIn.email({ email, password })
    setBusy(false)
    if (error) return setError(authErrorMessage(error, error.status === 401 ? t`Wrong email or password.` : t`Could not sign in (error ${error.status ?? '?'})`))
    if (data && 'twoFactorRedirect' in data && data.twoFactorRedirect) return go('totp')
    // Signed in, but 2FA is not set up yet: it is mandatory for every account.
    go('setup')
  }

  async function submitTotp(value = code) {
    if (value.length !== 6) return
    setBusy(true)
    setError(null)
    const { data, error } = await auth.twoFactor.verifyTotp({ code: value })
    setBusy(false)
    if (error) {
      setCode('')
      return setError(authErrorMessage(error, t`Wrong code.`))
    }
    finish(data)
  }

  async function submitBackup(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    const { data, error } = await auth.twoFactor.verifyBackupCode({ code: code.trim() })
    setBusy(false)
    if (error) return setError(authErrorMessage(error, t`Wrong backup code.`))
    finish(data)
  }

  return (
    <div className="flex w-full max-w-[400px] flex-col gap-3.5">
      <div className="text-xs font-semibold tracking-[0.06em] text-subtle uppercase">{tr(STEP_LABEL[step])}</div>
      <Card className="flex flex-col gap-5 p-6 sm:p-8">
        {step === 'password' && (
          <form className="flex flex-col gap-5" onSubmit={submitPassword}>
            <Heading title={t`Home Hub sign-in`} subtitle={t`Use your Home Hub account.`} />
            <Field id="email" label="Email">
              <Input id="email" type="email" autoComplete="username" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} />
            </Field>
            <Field id="password" label={t`Password`}>
              <Input id="password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
            <ErrorText error={error} />
            <Button variant="primary" type="submit" className="w-full" disabled={busy}>
              {t`Continue`}
            </Button>
            <div className="text-center text-xs text-subtle">{t`At most 5 sign-in attempts per 15 minutes`}</div>
          </form>
        )}

        {step === 'totp' && (
          <form
            className="flex flex-col gap-5"
            onSubmit={(e) => {
              e.preventDefault()
              void submitTotp()
            }}
          >
            <Heading title={t`Code from the app`} subtitle={t`Enter the 6 digits from Google Authenticator or 1Password.`} />
            <CodeCells value={code} onChange={setCode} onComplete={(v) => void submitTotp(v)} disabled={busy} autoFocus />
            <ErrorText error={error} />
            <Button variant="primary" type="submit" className="w-full" disabled={busy || code.length !== 6}>
              {t`Sign in`}
            </Button>
            <div className="flex justify-between text-[13px]">
              <LinkButton onClick={() => go('password')}>{t`Back`}</LinkButton>
              <LinkButton muted onClick={() => go('backup')}>
                {t`Backup code`}
              </LinkButton>
            </div>
          </form>
        )}

        {step === 'backup' && (
          <form className="flex flex-col gap-5" onSubmit={submitBackup}>
            <Heading title={t`Backup code`} subtitle={t`One of the codes saved when setting up 2FA. Each works once.`} />
            <Field id="backup" label={t`Code`}>
              <Input id="backup" className="font-mono" autoComplete="off" required autoFocus value={code} onChange={(e) => setCode(e.target.value)} />
            </Field>
            <ErrorText error={error} />
            <Button variant="primary" type="submit" className="w-full" disabled={busy || !code.trim()}>
              {t`Sign in`}
            </Button>
            <div className="text-[13px]">
              <LinkButton onClick={() => go('totp')}>{t`Enter a code from the app`}</LinkButton>
            </div>
          </form>
        )}

        {step === 'setup' && <TwoFactorSetup knownPassword={password} oauth={oauth} onDone={finish} />}
      </Card>
    </div>
  )
}

function TwoFactorSetup({ knownPassword, oauth, onDone }: { knownPassword: string; oauth: boolean; onDone: (data: unknown) => void }) {
  const auth = useAuthClient({ oauth })
  const [password, setPassword] = useState(knownPassword)
  const [totpURI, setTotpURI] = useState<string | null>(null)
  const [backupCodes, setBackupCodes] = useState<string[]>([])
  const [qr, setQr] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function start(pwd: string) {
    setBusy(true)
    setError(null)
    const { data, error } = await auth.twoFactor.enable({ password: pwd, issuer: 'Home Hub', method: 'totp' })
    setBusy(false)
    if (error || !data || data.method !== 'totp') return setError(authErrorMessage(error, t`Could not start the setup.`))
    setTotpURI(data.totpURI)
    setBackupCodes(data.backupCodes)
  }

  useEffect(() => {
    if (knownPassword) void start(knownPassword)
    // Run once on mount with the password from step 1.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (totpURI) void QRCode.toDataURL(totpURI, { margin: 1, width: 180 }).then(setQr)
  }, [totpURI])

  async function verify(value = code) {
    if (value.length !== 6) return
    setBusy(true)
    setError(null)
    const { data, error } = await auth.twoFactor.verifyTotp({ code: value })
    setBusy(false)
    if (error) {
      setCode('')
      return setError(authErrorMessage(error, t`Wrong code.`))
    }
    onDone(data)
  }

  if (!totpURI) {
    return (
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault()
          void start(password)
        }}
      >
        <Heading title={t`Turn on the second factor`} subtitle={t`Your Home Hub account needs 2FA. Confirm the password to start.`} />
        <Field id="setup-password" label={t`Password`}>
          <Input id="setup-password" type="password" autoComplete="current-password" required autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <ErrorText error={error} />
        <Button variant="primary" type="submit" className="w-full" disabled={busy || !password}>
          {t`Continue`}
        </Button>
      </form>
    )
  }

  const secret = new URL(totpURI).searchParams.get('secret') ?? ''

  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault()
        void verify()
      }}
    >
      <Heading title={t`Turn on the second factor`} subtitle={t`Scan the QR code in an authenticator app and enter the code from it.`} />
      <div className="flex items-center gap-4">
        {qr ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={qr} alt={t`QR code for the authenticator app`} width={132} height={132} className="rounded-md bg-white" />
        ) : (
          <div className="size-[132px] rounded-md bg-secondary" />
        )}
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-xs text-subtle">{t`Or enter the key by hand`}</span>
          <code className="font-mono text-xs break-all text-muted-foreground">{secret}</code>
        </div>
      </div>
      <details className="rounded-md border border-border bg-background px-3 py-2 text-[13px]">
        <summary className="cursor-pointer text-muted-foreground">{t`Backup codes — save them now`}</summary>
        <div className="mt-2 grid grid-cols-2 gap-1 font-mono text-xs">
          {backupCodes.map((c) => (
            <span key={c}>{c}</span>
          ))}
        </div>
      </details>
      <CodeCells value={code} onChange={setCode} onComplete={(v) => void verify(v)} disabled={busy} />
      <ErrorText error={error} />
      <Button variant="primary" type="submit" className="w-full" disabled={busy || code.length !== 6}>
        {t`Turn on and sign in`}
      </Button>
    </form>
  )
}

function Heading({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <h1 className="text-2xl">{title}</h1>
      <div className="text-muted-foreground">{subtitle}</div>
    </div>
  )
}

function Field({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  )
}

function ErrorText({ error }: { error: string | null }) {
  if (!error) return null
  return (
    <div role="alert" className="text-[13px] text-err">
      {error}
    </div>
  )
}

function LinkButton({ muted, onClick, children }: { muted?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} className={muted ? 'cursor-pointer text-subtle hover:text-muted-foreground' : 'cursor-pointer text-primary hover:text-primary-hover'}>
      {children}
    </button>
  )
}
