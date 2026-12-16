'use client'

import { useActionState, useEffect, useId, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { saveClientToolsAction } from '@/app/admin/access/actions'
import { Label } from '@/components/ui/label'
import { CLIENT_NOTE_MAX_LENGTH } from '@/lib/client-note'
import type { ClientToolOption } from '@/lib/mcp/server'

type Labels = {
  configure: string; title: string; all: string; selected: string; except: string; empty: string
  note: string; noteHint: string
  policyHint: string; allHint: string; exceptHint: string; cancel: string; save: string; saved: string
}
type Props = {
  clientId: string; shortId: string; name: string; details: string; tools: ClientToolOption[]
  note: string
  policy: { mode: 'selected' | 'except'; entries: string[] } | null; labels: Labels
}

export function ClientToolsButton(props: Props) {
  const [open, setOpen] = useState(false)
  const [saved, setSaved] = useState(false)
  return <>
    <button type="button" className="flex min-w-32 flex-1 cursor-pointer flex-col text-left focus-visible:outline-none after:absolute after:inset-0 after:z-10 after:rounded-md focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring"
      aria-haspopup="dialog" aria-label={`${props.labels.configure}: ${props.name} (${props.shortId})`}
      onClick={() => { setOpen(true); setSaved(false) }}>
      <span className="max-w-full break-words font-medium">{props.name}</span>
      <span className="font-mono text-xs text-subtle">{props.details}</span>
    </button>
    {saved && <span role="status" className="text-xs text-subtle">{props.labels.saved}</span>}
    {open && <ClientToolsDialog {...props} onClose={(ok) => { setOpen(false); setSaved(ok) }} />}
  </>
}

function ClientToolsDialog({ clientId, shortId, name, tools, policy, note, labels, onClose }: Props & { onClose: (saved: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const noteId = useId()
  const [noteText, setNoteText] = useState(note)
  const [mode, setMode] = useState<string>(policy?.mode ?? 'all')
  const [selected, setSelected] = useState(() => new Set(policy?.mode === 'selected' ? policy.entries : []))
  const [excluded, setExcluded] = useState(() => new Set(policy?.mode === 'except' ? policy.entries : []))
  const except = mode === 'except'
  const [state, action, pending] = useActionState(saveClientToolsAction, {})
  const groups = new Map<string, ClientToolOption[]>()
  for (const tool of tools) groups.set(tool.group, [...(groups.get(tool.group) ?? []), tool])

  useEffect(() => {
    const node = dialog.current
    if (node && !node.open) node.showModal()
  }, [])

  useEffect(() => {
    if (state.saved) dialog.current?.close('saved')
  }, [state.saved])

  return <dialog
    ref={dialog}
    aria-labelledby={titleId}
    closedby="closerequest"
    onPointerDown={(event) => { if (event.target === event.currentTarget) event.preventDefault() }}
    className="fixed inset-0 m-auto max-h-[90dvh] w-[calc(100%-1rem)] max-w-xl rounded-xl border border-border bg-card p-0 text-foreground shadow-2xl backdrop:bg-black/70"
    onCancel={(event) => { if (pending) event.preventDefault() }}
    onClose={(event) => onClose(event.currentTarget.returnValue === 'saved')}
  >
    <form action={action} className="flex max-h-[89dvh] flex-col">
      <input type="hidden" name="clientId" value={clientId} />
      <header className="border-b border-divider p-4 sm:p-5">
        <h2 id={titleId} className="break-words text-lg font-semibold">{labels.title} · {name}</h2>
        <div className="font-mono text-xs text-subtle">{shortId}</div>
      </header>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 sm:p-5">
        <div className="space-y-1.5">
          <Label htmlFor={noteId}>{labels.note}</Label>
          <textarea id={noteId} name="note" rows={3} maxLength={CLIENT_NOTE_MAX_LENGTH} disabled={pending}
            value={noteText} onChange={(event) => setNoteText(event.target.value)} aria-describedby={`${noteId}-hint`}
            className="block w-full resize-y rounded-md border border-border bg-panel p-2 text-sm" />
          <p id={`${noteId}-hint`} className="text-xs text-subtle">{labels.noteHint}</p>
        </div>
        <select name="mode" aria-label={labels.title} className="w-full rounded-md border border-border bg-panel p-2 text-sm" disabled={pending}
          value={mode} onChange={(event) => setMode(event.target.value)}>
          <option value="all">{labels.all}</option>
          <option value="selected">{labels.selected}</option>
          <option value="except">{labels.except}</option>
        </select>
        <p className="text-xs text-subtle">{mode === 'all' ? labels.allHint : except ? labels.exceptHint : labels.policyHint}</p>
        {mode !== 'all' && (groups.size === 0 ? <p className="text-sm text-subtle">{labels.empty}</p> :
          [...groups].map(([group, entries]) => <fieldset key={group} className="space-y-1 rounded-md border border-divider px-3 py-2">
            <legend className="max-w-full break-words px-1 text-xs font-semibold text-primary">{group}</legend>
            {entries.map((tool) => {
              const value = except ? tool.name : tool.key
              const checked = (except ? excluded : selected).has(value)
              const update = except ? setExcluded : setSelected
              return <label key={tool.key} className="flex cursor-pointer items-start gap-2 rounded px-1 py-1.5 hover:bg-secondary">
                <input type="checkbox" name="tool" value={value} checked={checked} disabled={pending}
                  className="mt-1 accent-primary" onChange={(event) => {
                    const checked = event.target.checked
                    update((previous) => {
                      const next = new Set(previous)
                      if (checked) next.add(value)
                      else next.delete(value)
                      return next
                    })
                  }} />
                <span className="min-w-0 break-words text-sm">
                  {tool.title}
                  {tool.title !== tool.name && <span className="block font-mono text-xs text-subtle">{tool.name}</span>}
                </span>
              </label>
            })}
          </fieldset>))}
      </div>
      <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-divider p-4 sm:p-5">
        {state.error && <p role="alert" className="w-full text-sm text-err">{state.error}</p>}
        <Button size="sm" disabled={pending} onClick={() => dialog.current?.close()}>{labels.cancel}</Button>
        <Button size="sm" disabled={pending} variant="primary" type="submit">{labels.save}</Button>
      </footer>
    </form>
  </dialog>
}
