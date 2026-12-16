import { eq } from 'drizzle-orm'
import { getDb } from '../db'
import { oauthClient, oauthClientNote, oauthClientToolPolicy } from '../db/schema'
import { mcpContext } from './context'

type SelectionMode = 'selected' | 'except'
export type ToolSelection = { mode: SelectionMode; entries: Set<string> }
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

export function clientToolSelection(clientId: string): ToolSelection | null {
  const row = getDb().select({ allowed: oauthClientToolPolicy.allowed }).from(oauthClientToolPolicy)
    .where(eq(oauthClientToolPolicy.clientId, clientId)).get()
  if (!row) return null
  try {
    const value: unknown = JSON.parse(row.allowed)
    if (strings(value)) return { mode: 'selected', entries: new Set(value) }
    if (value && typeof value === 'object' && 'mode' in value && value.mode === 'except' &&
        'names' in value && strings(value.names)) {
      return { mode: 'except', entries: new Set(value.names) }
    }
  } catch { /* Corrupt policies must not unlock tools. */ }
  return { mode: 'selected', entries: new Set() }
}

export function currentToolSelection(): ToolSelection | null {
  const context = mcpContext.getStore()
  // The internal diagnostics transport has no request context. HTTP always supplies one.
  return context ? context.clientId ? clientToolSelection(context.clientId) : { mode: 'selected', entries: new Set() } : null
}

export function selectionAllows(selection: ToolSelection | null, key: string, name: string): boolean {
  if (selection === null) return true
  // Exclusions follow the public name so rediscovery or a schema edit cannot reopen a blocked tool.
  return selection.mode === 'except' ? !selection.entries.has(name) : selection.entries.has(key)
}

export function clientCanCallTool(key: string, name: string): boolean {
  return selectionAllows(currentToolSelection(), key, name)
}

export function saveClientToolSelection(clientId: string, entries: readonly string[] | null, mode: SelectionMode = 'selected', note?: string | null): boolean {
  const db = getDb()
  return db.transaction((tx) => {
    const client = tx.select({ disabled: oauthClient.disabled }).from(oauthClient).where(eq(oauthClient.clientId, clientId)).get()
    if (!client || client.disabled) return false
    if (entries === null) {
      tx.delete(oauthClientToolPolicy).where(eq(oauthClientToolPolicy.clientId, clientId)).run()
    } else {
      const unique = [...new Set(entries)]
      // Keep the existing array format for allowlists. Older versions fail closed on the new form.
      const row = { clientId, allowed: JSON.stringify(mode === 'except' ? { mode, names: unique } : unique) }
      tx.insert(oauthClientToolPolicy).values(row).onConflictDoUpdate({ target: oauthClientToolPolicy.clientId, set: { allowed: row.allowed } }).run()
    }
    // A caller that doesn't edit the note leaves it alone, including after a mode change.
    if (note === null) {
      tx.delete(oauthClientNote).where(eq(oauthClientNote.clientId, clientId)).run()
    } else if (note !== undefined) {
      tx.insert(oauthClientNote).values({ clientId, note })
        .onConflictDoUpdate({ target: oauthClientNote.clientId, set: { note } }).run()
    }
    return true
  })
}
