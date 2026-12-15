'use client'

import { useActionState, useState } from 'react'
import { Button, type ButtonProps } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { t } from '@/components/i18n-client'
import type { ProxyState } from './actions'

export function ProxyForm({ action, children, submit, variant, className, footerClassName, beforeSubmit }: {
  action: (state: ProxyState, form: FormData) => Promise<ProxyState>
  children?: React.ReactNode
  submit: string
  variant?: ButtonProps['variant']
  className?: string
  footerClassName?: string
  beforeSubmit?: React.ReactNode
}) {
  const [state, dispatch, pending] = useActionState(action, {})
  return (
    <form action={dispatch} className={className ?? 'grid gap-3'}>
      {children}
      <div className={cn('flex min-w-0 flex-wrap items-center gap-3', footerClassName)}>
        {beforeSubmit}
        <Button className="h-auto min-h-10 max-w-full whitespace-normal py-2 text-center" type="submit" variant={variant} disabled={pending}>{pending ? t`MCP request in progress…` : submit}</Button>
        {state.error && <p role="alert" className="text-sm text-err">{state.error}</p>}
        {state.ok && <p role="status" className="text-sm text-ok">{state.ok}</p>}
      </div>
    </form>
  )
}

export function ProxyAuthFields({ initial, hasToken }: { initial: 'none' | 'bearer' | 'oauth'; hasToken: boolean }) {
  const [mode, setMode] = useState(initial)
  return <>
    <label className="grid gap-1.5">
      {t`Upstream authentication`}
      <select name="auth" className="h-10 rounded-md border border-input bg-background px-3" value={mode}
        onChange={(event) => {
          const value = event.currentTarget.value
          setMode(value === 'bearer' || value === 'oauth' ? value : 'none')
        }}>
        <option value="none">{t`No authentication`}</option>
        <option value="bearer">Bearer</option>
        <option value="oauth">OAuth</option>
      </select>
    </label>
    {mode === 'bearer' && <label className="grid gap-1.5">
      {t`Bearer token`}
      <Input name="token" type="password" autoComplete="new-password" maxLength={4096} placeholder={hasToken ? t`Token set. Leave blank to keep it.` : undefined} />
      <span className="text-xs text-subtle">{t`The token is encrypted and never returned to the browser. Changing the endpoint or credentials resets tool approval.`}</span>
    </label>}
    {mode === 'oauth' && <p className="text-xs text-subtle">{t`For local HTTP, use a private IP address and enable local access below. HTTP does not encrypt OAuth traffic. Use it only on a trusted network.`}</p>}
  </>
}
