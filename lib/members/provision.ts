import { randomBytes } from 'node:crypto'
import { createOTP } from '@better-auth/utils/otp'
import { generateRandomString, symmetricEncrypt } from 'better-auth/crypto'
import { z } from 'zod'
import { getAuth } from '../auth'
import { decryptSecret, encryptSecret } from '../crypto'
import { provisionMember } from './store'

export const memberEmail = z.email().max(254)
const draftSchema = z.object({
  purpose: z.literal('hub-member-totp'),
  ownerId: z.string(),
  email: memberEmail,
  secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  expires: z.number(),
})

export function startMemberProvision(ownerId: string, email: string) {
  const secret = randomBytes(32).toString('base64url')
  const draft = encryptSecret(JSON.stringify({
    purpose: 'hub-member-totp', ownerId, email, secret, expires: Date.now() + 10 * 60_000,
  }))
  return { draft, email, uri: createOTP(secret).url('Home Hub', email) }
}

export async function finishMemberProvision(input: {
  ownerId: string; draft: string; name: string; password: string; code: string
}): Promise<{ status: 'invalid' | 'code' | 'exists' } | { status: 'created'; backupCodes: string[] }> {
  let draft: z.infer<typeof draftSchema>
  try {
    if (input.draft.length > 2048) return { status: 'invalid' }
    draft = draftSchema.parse(JSON.parse(decryptSecret(input.draft)))
  } catch {
    return { status: 'invalid' }
  }
  if (draft.ownerId !== input.ownerId || draft.expires <= Date.now()) return { status: 'invalid' }
  if (!/^\d{6}$/.test(input.code) || !await createOTP(draft.secret).verify(input.code)) return { status: 'code' }
  const ctx = await getAuth().$context
  const backupCodes = Array.from({ length: 10 }, () => {
    const code = generateRandomString(10, 'a-z', '0-9', 'A-Z')
    return `${code.slice(0, 5)}-${code.slice(5)}`
  })
  // Match the pinned Better Auth TOTP plugin: UTF-8 seed and encrypted JSON backup codes.
  const [password, secret, encryptedCodes] = await Promise.all([
    ctx.password.hash(input.password),
    symmetricEncrypt({ key: ctx.secretConfig, data: draft.secret }),
    symmetricEncrypt({ key: ctx.secretConfig, data: JSON.stringify(backupCodes) }),
  ])
  return provisionMember(input.name, draft.email, password, secret, encryptedCodes)
    ? { status: 'created', backupCodes }
    : { status: 'exists' }
}
