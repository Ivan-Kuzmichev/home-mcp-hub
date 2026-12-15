import { eq } from 'drizzle-orm'
import { getDb } from '../db'
import { oauthClient, oauthClientToolPolicy } from '../db/schema'
import { mcpContext } from './context'

export function clientToolSelection(clientId: string): Set<string> | null {
  const row = getDb().select({ allowed: oauthClientToolPolicy.allowed }).from(oauthClientToolPolicy)
    .where(eq(oauthClientToolPolicy.clientId, clientId)).get()
  if (!row) return null
  try {
    const allowed: unknown = JSON.parse(row.allowed)
    if (Array.isArray(allowed) && allowed.every((item) => typeof item === 'string')) return new Set<string>(allowed)
  } catch { /* Corrupt policies must not unlock tools. */ }
  return new Set()
}

export function currentToolSelection(): Set<string> | null {
  const context = mcpContext.getStore()
  // The internal diagnostics transport has no request context. HTTP always supplies one.
  return context ? context.clientId ? clientToolSelection(context.clientId) : new Set() : null
}

export function clientCanCallTool(key: string): boolean {
  const selection = currentToolSelection()
  return selection === null || selection.has(key)
}

export function saveClientToolSelection(clientId: string, allowed: readonly string[] | null): boolean {
  const db = getDb()
  return db.transaction((tx) => {
    const client = tx.select({ disabled: oauthClient.disabled }).from(oauthClient).where(eq(oauthClient.clientId, clientId)).get()
    if (!client || client.disabled) return false
    if (allowed === null) {
      tx.delete(oauthClientToolPolicy).where(eq(oauthClientToolPolicy.clientId, clientId)).run()
    } else {
      const row = { clientId, allowed: JSON.stringify([...new Set(allowed)]) }
      tx.insert(oauthClientToolPolicy).values(row).onConflictDoUpdate({ target: oauthClientToolPolicy.clientId, set: { allowed: row.allowed } }).run()
    }
    return true
  })
}
