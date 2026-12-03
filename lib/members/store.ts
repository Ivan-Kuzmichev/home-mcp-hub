import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { and, eq, gt, isNull } from 'drizzle-orm'
import { getDb } from '../db'
import { account, hubMember, oauthAccessToken, oauthConsent, oauthRefreshToken, session, twoFactor, user } from '../db/schema'

export type Principal = { kind: 'owner'; userId: string } | { kind: 'member'; userId: string; tools: string[]; instructions: string }
const TOKEN = /^[A-Za-z0-9_-]{43}$/
const inviteHash = (token: string) => createHash('sha256').update(token).digest('hex')

// Closed signup and an atomic invite claim ensure a guest is never an unassigned user.
// Fail closed if an out-of-band database import introduced two possible owners.
export function isHubOwner(userId: string): boolean {
  const owners = getDb().select({ id: user.id }).from(user).leftJoin(hubMember, eq(hubMember.userId, user.id))
    .where(isNull(hubMember.id)).limit(2).all()
  return owners.length === 1 && owners[0]?.id === userId
}

export function principalFor(userId: unknown): Principal | null {
  if (typeof userId !== 'string' || !userId) return null
  const db = getDb()
  if (!db.select({ twoFactor: user.twoFactorEnabled }).from(user).where(eq(user.id, userId)).get()?.twoFactor) return null
  const m = db.select().from(hubMember).where(eq(hubMember.userId, userId)).get()
  if (!m) return isHubOwner(userId) ? { kind: 'owner', userId } : null
  return m.enabled ? { kind: 'member', userId, tools: m.tools, instructions: m.instructions } : null
}

export function listMembers() {
  return getDb().select({ id: hubMember.id, userId: hubMember.userId, name: hubMember.name, email: hubMember.email,
    enabled: hubMember.enabled, tools: hubMember.tools, instructions: hubMember.instructions, inviteExpires: hubMember.inviteExpires })
    .from(hubMember).orderBy(hubMember.name, hubMember.id).all()
}

function newInvite() {
  const token = randomBytes(32).toString('base64url')
  return { token, inviteHash: inviteHash(token), inviteExpires: new Date(Date.now() + 48 * 60 * 60 * 1000) }
}

export function createMember(name: string, email: string): string | null {
  const db = getDb()
  const { token, ...invite } = newInvite()
  return db.transaction((tx) => {
    if (tx.select({ id: user.id }).from(user).where(eq(user.email, email)).get()) return null
    const result = tx.insert(hubMember).values({ id: randomUUID(), name, email, ...invite }).onConflictDoNothing().run()
    return result.changes ? token : null
  }, { behavior: 'immediate' })
}

/** Keep the credentials, required second factor and restricted identity in one transaction. */
export function provisionMember(name: string, email: string, password: string, secret: string, backupCodes: string): boolean {
  return getDb().transaction((tx) => {
    if (tx.select({ id: user.id }).from(user).where(eq(user.email, email)).get()
      || tx.select({ id: hubMember.id }).from(hubMember).where(eq(hubMember.email, email)).get()) return false
    const id = randomUUID()
    tx.insert(user).values({ id, name, email, twoFactorEnabled: true }).run()
    tx.insert(account).values({ id: randomUUID(), accountId: id, userId: id, providerId: 'credential', password }).run()
    tx.insert(twoFactor).values({ id: randomUUID(), userId: id, secret, backupCodes, verified: true }).run()
    tx.insert(hubMember).values({ id: randomUUID(), userId: id, name, email }).run()
    return true
  }, { behavior: 'immediate' })
}

export function reissueInvite(id: string): string | null {
  const { token, ...invite } = newInvite()
  const result = getDb().update(hubMember).set(invite).where(and(eq(hubMember.id, id), isNull(hubMember.userId), eq(hubMember.enabled, true))).run()
  return result.changes ? token : null
}

function inviteCondition(token: string) {
  return and(eq(hubMember.inviteHash, inviteHash(token)), eq(hubMember.enabled, true), isNull(hubMember.userId), gt(hubMember.inviteExpires, new Date()))
}

export function inviteAvailable(token: string): boolean {
  return TOKEN.test(token) && !!getDb().select({ id: hubMember.id }).from(hubMember).where(inviteCondition(token)).get()
}

/** A password has already been hashed using the existing better-auth verifier's hasher. */
export function redeemInvite(token: string, passwordHash: string): string | null {
  if (!TOKEN.test(token)) return null
  return getDb().transaction((tx) => {
    const m = tx.select().from(hubMember).where(inviteCondition(token)).get()
    if (!m || tx.select({ id: user.id }).from(user).where(eq(user.email, m.email)).get()) return null
    const id = randomUUID()
    tx.insert(user).values({ id, name: m.name, email: m.email }).run()
    tx.insert(account).values({ id: randomUUID(), accountId: id, userId: id, providerId: 'credential', password: passwordHash }).run()
    tx.update(hubMember).set({ userId: id, inviteHash: null, inviteExpires: null }).where(eq(hubMember.id, m.id)).run()
    return m.email
  }, { behavior: 'immediate' })
}

export function setMemberPermissions(id: string, tools: string[], instructions: string): void {
  getDb().update(hubMember).set({ tools: [...new Set(tools)], instructions }).where(eq(hubMember.id, id)).run()
}

/** Keep the restricted identity so disabling it cannot turn that user into an owner. */
export function disableMember(id: string): void {
  getDb().transaction((tx) => {
    const m = tx.select({ userId: hubMember.userId }).from(hubMember).where(eq(hubMember.id, id)).get()
    if (!m) return
    tx.update(hubMember).set({ enabled: false, tools: [], inviteHash: null, inviteExpires: null }).where(eq(hubMember.id, id)).run()
    if (!m.userId) return
    tx.delete(session).where(eq(session.userId, m.userId)).run()
    tx.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, m.userId)).run()
    tx.update(oauthRefreshToken).set({ revoked: new Date() }).where(eq(oauthRefreshToken.userId, m.userId)).run()
    tx.delete(oauthConsent).where(eq(oauthConsent.userId, m.userId)).run()
  }, { behavior: 'immediate' })
}
