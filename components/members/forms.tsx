'use client'

import { useActionState, useState } from 'react'
import { Button } from '@/components/ui/button'
import { t } from '@/components/i18n-client'
import type { MemberFormState } from '@/app/admin/users/actions'

export function CopyValue({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return <div className="flex min-w-0 flex-wrap items-center gap-2">
    <input aria-label={label} value={value} readOnly onFocus={(event) => event.target.select()} className="min-w-0 flex-1 rounded-md border bg-background p-2 font-mono text-xs" />
    <Button type="button" variant="default" onClick={async () => {
      try { await navigator.clipboard.writeText(value); setCopied(true) } catch { setCopied(false) }
    }}>{copied ? t`Copied` : label}</Button>
  </div>
}

export function MemberForm({ action, submit, children }: {
  action: (_state: MemberFormState, data: FormData) => Promise<MemberFormState>; submit: string; children?: React.ReactNode
}) {
  const [state, run, pending] = useActionState(action, {})
  return <form action={run} className="grid min-w-0 gap-3">
    {children}
    <Button className="justify-self-start" type="submit" disabled={pending}>{submit}</Button>
    {state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
    {state.notice && <p role="status" className="text-sm text-subtle">{state.notice}</p>}
    {state.link && <div className="grid gap-2"><p className="text-sm text-subtle">{t`Send this link privately. It can be used once within 48 hours.`}</p><CopyValue key={state.link} value={state.link} label={t`Copy invitation link`} /></div>}
  </form>
}

export function RevokeMember({ action, id }: { action: (data: FormData) => void; id: string }) {
  const [confirm, setConfirm] = useState(false)
  return <form action={action} className="flex flex-wrap items-center gap-2" onSubmit={() => setConfirm(false)}>
    <input type="hidden" name="id" value={id} />
    {confirm ? <><input type="hidden" name="confirm" value="yes" /><Button type="submit" variant="destructive">{t`Confirm revocation`}</Button><Button type="button" variant="default" onClick={() => setConfirm(false)}>{t`Cancel`}</Button></>
      : <Button type="button" variant="default" onClick={() => setConfirm(true)}>{t`Revoke user access`}</Button>}
  </form>
}

type ToolGroup = { id: string; label: string; tools: { key: string; title: string; name: string; readOnly: boolean }[] }
export function MemberToolPicker({ groups, initial }: { groups: ToolGroup[]; initial: string[] }) {
  const [picked, setPicked] = useState(() => new Set(initial))
  return groups.map((group) => {
    const allPicked = group.tools.every((tool) => picked.has(tool.key))
    const change = (keys: string[], enabled: boolean) => setPicked((old) => {
      const next = new Set(old)
      for (const key of keys) { if (enabled) next.add(key); else next.delete(key) }
      return next
    })
    return <details key={group.id} open={group.tools.some((tool) => initial.includes(tool.key))} className="rounded-md border p-3">
      <summary className="cursor-pointer font-semibold">{group.label} <span className="text-xs text-subtle">{group.tools.filter((tool) => picked.has(tool.key)).length} / {group.tools.length}</span></summary>
      <div className="mt-2 grid gap-2">
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={allPicked} onChange={(event) => change(group.tools.map((tool) => tool.key), event.target.checked)} />{t`Select all tools in this group`}</label>
        {group.tools.map((tool) => <label key={tool.key} className="flex min-w-0 items-start gap-2 text-sm">
          <input className="mt-1" type="checkbox" name="tools" value={tool.key} checked={picked.has(tool.key)} onChange={(event) => change([tool.key], event.target.checked)} />
          <span className="min-w-0 break-words">{tool.title} <code className="break-all text-xs text-subtle">{tool.name}</code>{!tool.readOnly && <span className="block text-xs text-subtle">{t`May change shared data`}</span>}</span>
        </label>)}
      </div>
    </details>
  })
}
