'use client'

import { useActionState } from 'react'
import { Button, type ButtonProps } from '@/components/ui/button'
import { t } from '@/components/i18n-client'
import type { ProxyState } from './actions'

export function ProxyForm({ action, children, submit, variant, className }: {
  action: (state: ProxyState, form: FormData) => Promise<ProxyState>
  children?: React.ReactNode
  submit: string
  variant?: ButtonProps['variant']
  className?: string
}) {
  const [state, dispatch, pending] = useActionState(action, {})
  return (
    <form action={dispatch} className={className ?? 'grid gap-3'}>
      {children}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant={variant} disabled={pending}>{pending ? t`MCP request in progress…` : submit}</Button>
        {state.error && <p role="alert" className="text-sm text-err">{state.error}</p>}
        {state.ok && <p role="status" className="text-sm text-ok">{state.ok}</p>}
      </div>
    </form>
  )
}
