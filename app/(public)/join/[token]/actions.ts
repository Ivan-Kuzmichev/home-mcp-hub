'use server'

import { redirect } from 'next/navigation'
import type { MemberFormState } from '@/app/admin/users/actions'
import { getAuth } from '@/lib/auth'
import { t } from '@/lib/i18n'
import { inviteAvailable, redeemInvite } from '@/lib/members/store'
import { href } from '@/lib/prefix'

export async function activateMemberAction(_state: MemberFormState, data: FormData): Promise<MemberFormState> {
  const token = data.get('token')
  const password = data.get('password')
  if (typeof token !== 'string' || !inviteAvailable(token)) return { error: t`This invitation is invalid, expired or already used.` }
  if (typeof password !== 'string' || password.length < 12 || password.length > 128 || password !== data.get('confirm')) {
    return { error: t`Passwords must match and be 12 to 128 characters long.` }
  }
  const ctx = await getAuth().$context
  if (!redeemInvite(token, await ctx.password.hash(password))) return { error: t`This invitation is invalid, expired or already used.` }
  redirect(href('/login'))
}
