import { base32 } from '@better-auth/utils/base32'
import { createOTP } from '@better-auth/utils/otp'
import { eq } from 'drizzle-orm'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { mockFetch, setupTempDb } from './helpers'

const cleanup = await setupTempDb()
process.env.BETTER_AUTH_SECRET = 's'.repeat(48)
process.env.BASE_URL = 'https://hub.example.com'
const { savePrefix } = await import('@/lib/prefix')
savePrefix('memberTestPrefix998')
const { getAuth, hubUrls } = await import('@/lib/auth')
const { getDb } = await import('@/lib/db')
const { user, hubMember, oauthClient, twoFactor } = await import('@/lib/db/schema')
const { hasAdminSession } = await import('@/lib/session')
const { connectorGrant, memberToolGroups, proxyGrant } = await import('@/lib/members/permissions')
const members = await import('@/lib/members/store')
const { POST } = await import('@/app/api/mcp/route')
const { saveConfig } = await import('@/lib/connectors/store')
const { getConnector } = await import('@/lib/connectors/registry')
const { setCustomInstructions } = await import('@/lib/settings')
const { saveProxySettings, saveProxyDiscovery, saveAllowedProxyTools, proxySource } = await import('@/lib/mcp-proxy/store')
afterAll(cleanup)

const password = 'correct horse member test'
const db = getDb()
const auth = await getAuth().$context
const hash = await auth.password.hash(password)
const owner = await auth.internalAdapter.createUser({ email: 'owner@example.test', name: 'Owner', emailVerified: true }, { method: 'email-password' })
await auth.internalAdapter.linkAccount({ userId: owner.id, providerId: 'credential', accountId: owner.id, password: hash })
const cookie = (response: Response) => response.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
const loginCookie = async (email: string) => cookie(await getAuth().api.signInEmail({ body: { email, password }, asResponse: true }))
const mark2fa = (id: string) => db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, id)).run()
const oauthClientId = 'common-test-client'
db.insert(oauthClient).values({ id: 'mcp-client', clientId: oauthClientId, redirectUris: ['https://chatgpt.com/connector_platform_oauth_redirect'] }).run()
saveConfig(getConnector('prototypes')!, {})
saveConfig(getConnector('scripts')!, {})
setCustomInstructions({ enabled: true, text: 'private owner instructions' })

const { privateKey, publicKey } = await generateKeyPair('EdDSA')
const jwk = { ...(await exportJWK(publicKey)), kid: 'member-test' }
const jwks = mockFetch(({ url }) => {
  expect(url.href).toBe(hubUrls().jwksLoopback)
  return Response.json({ keys: [jwk] })
})

function jwt(sub?: string) {
  const builder = new SignJWT({ azp: oauthClientId, scope: 'hub' }).setProtectedHeader({ alg: 'EdDSA', kid: 'member-test' })
    .setIssuer(hubUrls().issuer).setAudience(hubUrls().resource).setIssuedAt().setExpirationTime('5m')
  if (sub) builder.setSubject(sub)
  return builder.sign(privateKey)
}

async function invoke(token: string, method: string, params: object = {}) {
  const response = await POST(new Request(hubUrls().resource, { method: 'POST', headers: {
    authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18',
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }))
  const body = await response.text()
  return { status: response.status, data: JSON.parse(body.includes('data: ') ? body.split('data: ')[1]!.split('\n')[0]! : body) }
}

const initialize = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }

describe('shared Home Hub accounts', () => {
  it('redeems only the newest invite atomically and never gives the member the admin role', async () => {
    const ownerCookie = await loginCookie(owner.email)
    expect(await hasAdminSession(new Headers({ cookie: ownerCookie }))).toBe(false)
    mark2fa(owner.id)
    expect(await hasAdminSession(new Headers({ cookie: ownerCookie }))).toBe(true)
    expect(members.createMember('duplicate owner', owner.email)).toBeNull()
    const token = members.createMember('Member', 'member@example.test')!
    const row = members.listMembers().find((m) => m.name === 'Member')!
    expect(row.tools).toEqual([])
    expect(JSON.stringify(db.select().from(hubMember).all())).not.toContain(token)
    expect(members.inviteAvailable(token)).toBe(true)
    const replacement = members.reissueInvite(row.id)!
    expect(members.redeemInvite(token, hash)).toBeNull()
    expect(members.redeemInvite(replacement, hash)).toBe(row.email)
    expect(members.redeemInvite(replacement, hash)).toBeNull()
    expect(members.reissueInvite(row.id)).toBeNull()
    const memberCookie = await loginCookie(row.email)
    expect(memberCookie).not.toBe('')
    const id = members.listMembers().find((m) => m.id === row.id)!.userId!
    expect(members.principalFor(id)).toBeNull()
    mark2fa(id)
    expect(members.principalFor(id)).toMatchObject({ kind: 'member', tools: [] })
    expect(await hasAdminSession(new Headers({ cookie: memberCookie }))).toBe(false)
    expect(await hasAdminSession(new Headers({ cookie: ownerCookie }))).toBe(true)
  })

  it('provisions an account only after confirming the authenticator and requires it at login', async () => {
    const { startMemberProvision, finishMemberProvision } = await import('@/lib/members/provision')
    const email = 'provisioned@example.test'
    const { draft, uri } = startMemberProvision(owner.id, email)
    const secret = new URL(uri).searchParams.get('secret')!
    const otp = createOTP(base32.decode(secret))
    const code = await otp.totp()
    const input = { ownerId: owner.id, draft, name: 'Provisioned', password, code }
    expect(await finishMemberProvision({ ...input, ownerId: 'other' })).toEqual({ status: 'invalid' })
    expect(await finishMemberProvision({ ...input, draft: draft.replace(/^v1:/, 'bad:') })).toEqual({ status: 'invalid' })
    const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000)
    try { expect(await finishMemberProvision(input)).toEqual({ status: 'invalid' }) } finally { time.mockRestore() }
    expect(await finishMemberProvision({ ...input, code: 'not an OTP' })).toEqual({ status: 'code' })
    expect(members.listMembers().some((m) => m.email === email)).toBe(false)
    const created = await finishMemberProvision({ ...input, code: await otp.totp() })
    expect(created.status).toBe('created')
    if (created.status !== 'created') throw new Error('member was not created')
    expect(created.backupCodes).toHaveLength(10)
    const row = members.listMembers().find((m) => m.email === email)!
    expect(members.principalFor(row.userId)).toMatchObject({ kind: 'member', tools: [] })
    const factor = db.select().from(twoFactor).where(eq(twoFactor.userId, row.userId!)).get()!
    expect(factor.verified).toBe(true)
    expect(factor.secret).not.toContain(secret)
    expect(factor.backupCodes).not.toContain(created.backupCodes[0])
    expect(await finishMemberProvision({ ...input, code: await otp.totp() })).toEqual({ status: 'exists' })

    const login = async () => {
      const response = await getAuth().api.signInEmail({ body: { email, password }, asResponse: true })
      expect(await response.json()).toMatchObject({ twoFactorRedirect: true })
      const headers = new Headers({ cookie: cookie(response) })
      expect(await getAuth().api.getSession({ headers })).toBeNull()
      return headers
    }
    const verified = await getAuth().api.verifyTOTP({ body: { code: await otp.totp() }, headers: await login(), asResponse: true })
    expect(verified.ok).toBe(true)
    const headers = new Headers({ cookie: cookie(verified) })
    expect(await getAuth().api.getSession({ headers })).toMatchObject({ user: { id: row.userId } })
    expect(await hasAdminSession(headers)).toBe(false)
    const backupCode = created.backupCodes[0]!
    const backup = await getAuth().api.verifyBackupCode({ body: { code: backupCode }, headers: await login(), asResponse: true })
    expect(backup.ok).toBe(true)
    expect(await getAuth().api.getSession({ headers: new Headers({ cookie: cookie(backup) }) })).toMatchObject({ user: { id: row.userId } })
    const reused = await getAuth().api.verifyBackupCode({ body: { code: backupCode }, headers: await login(), asResponse: true })
    expect(reused.ok).toBe(false)
  })

  it('enforces expiry and revokes an unclaimed invitation', () => {
    const token = members.createMember('Expired', 'expired@example.test')!
    const row = members.listMembers().find((m) => m.name === 'Expired')!
    db.update(hubMember).set({ inviteExpires: new Date(1) }).where(eq(hubMember.id, row.id)).run()
    expect(members.redeemInvite(token, hash)).toBeNull()
    const latest = members.reissueInvite(row.id)!
    members.disableMember(row.id)
    expect(members.redeemInvite(latest, hash)).toBeNull()
  })

  it('enforces signed user identity and live permissions through the real MCP route', async () => {
    const invitation = members.createMember('MCP guest', 'mcp-guest@example.test')!
    members.redeemInvite(invitation, hash)
    const row = members.listMembers().find((m) => m.email === 'mcp-guest@example.test')!
    mark2fa(row.userId!)
    mark2fa(owner.id)
    const token = await jwt(row.userId!)
    const ownerToken = await jwt(owner.id)
    const list = (token: string) => invoke(token, 'tools/list')
    expect((await list(await jwt())).status).toBe(401)
    expect((await list(await jwt('unknown-user'))).status).toBe(401)
    const before = await list(token)
    expect(before.status).toBe(200)
    expect(before.data).toHaveProperty('result')
    expect(before.data.result.tools).toEqual([])

    const proxy = { alias: 'outside', label: 'Shared upstream', url: 'https://upstream.example.test/mcp', local: false, enabled: true }
    expect(saveProxySettings(proxy, false, 'none', '')).toBe(true)
    expect(saveProxyDiscovery('outside', proxySource('outside')!.revision, [{ name: 'search', inputSchema: { type: 'object' } }])).toBe(true)
    expect(saveAllowedProxyTools('outside', proxySource('outside')!.revision, ['search'])).toBe(true)
    expect(memberToolGroups().map((group) => group.id)).not.toContain('scripts')
    members.setMemberPermissions(row.id, [connectorGrant('prototypes', 'prototype_list'), proxyGrant(proxySource('outside')!, 'search')], 'member-only instructions')
    const [guest, own] = await Promise.all([list(token), list(ownerToken)])
    expect(guest.data.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['prototype_list', 'outside__search'])
    expect(own.data.result.tools).toContainEqual(expect.objectContaining({ name: 'hub_status' }))
    expect((await invoke(token, 'initialize', initialize)).data.result.instructions).toContain('member-only instructions')
    expect((await invoke(token, 'initialize', initialize)).data.result.instructions).not.toContain('private owner instructions')
    expect((await invoke(ownerToken, 'initialize', initialize)).data.result.instructions).toBe('private owner instructions')
    const permitted = await invoke(token, 'tools/call', { name: 'prototype_list', arguments: {} })
    expect(permitted.data.result).not.toHaveProperty('isError', true)
    for (const name of ['prototype_delete', 'hub_status', 'hub_guide', 'cron_list']) {
      const denied = await invoke(token, 'tools/call', { name, arguments: {} })
      expect(denied.data.error ?? denied.data.result?.isError).toBeTruthy()
    }

    // Replacing an upstream silently cannot carry the member's old grant over.
    expect(saveProxySettings({ ...proxy, label: 'Changed upstream' }, true, 'none', '')).toBe(true)
    expect((await list(token)).data.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['prototype_list'])
    members.setMemberPermissions(row.id, [], '')
    const denied = await invoke(token, 'tools/call', { name: 'prototype_list', arguments: {} })
    expect(denied.data.error ?? denied.data.result?.isError).toBeTruthy()
    members.disableMember(row.id)
    expect((await list(token)).status).toBe(401)
    expect((await list(ownerToken)).status).toBe(200)
    expect(jwks.length).toBeGreaterThan(0)
  })
})
