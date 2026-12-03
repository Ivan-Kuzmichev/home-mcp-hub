'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { hubUrls } from '@/lib/auth'
import { t } from '@/lib/i18n'
import { memberToolGroups } from '@/lib/members/permissions'
import { createMember, disableMember, reissueInvite, setMemberPermissions } from '@/lib/members/store'
import { requireAdmin } from '@/lib/session'

const PATH = '/admin/users'
export type MemberFormState = { error?: string; notice?: string; link?: string }
const value = (form: FormData, key: string) => String(form.get(key) ?? '').trim()

export async function createMemberAction(_state: MemberFormState, data: FormData): Promise<MemberFormState> {
  await requireAdmin()
  const name = value(data, 'name')
  const email = value(data, 'email').toLowerCase()
  if (!name || name.length > 64 || !z.email().max(254).safeParse(email).success) return { error: t`Enter a name and a valid email address.` }
  const token = createMember(name, email)
  if (!token) return { error: t`An account or invitation already uses this email.` }
  revalidatePath(PATH)
  return { link: `${hubUrls().issuer}/join/${token}` }
}

export async function renewInviteAction(_state: MemberFormState, data: FormData): Promise<MemberFormState> {
  await requireAdmin()
  const token = reissueInvite(value(data, 'id'))
  if (!token) return { error: t`This invitation can no longer be renewed.` }
  revalidatePath(PATH)
  return { link: `${hubUrls().issuer}/join/${token}` }
}

export async function savePermissionsAction(_state: MemberFormState, data: FormData): Promise<MemberFormState> {
  await requireAdmin()
  const instructions = value(data, 'instructions')
  if (instructions.length > 4000) return { error: t`Use at most 4000 characters for account instructions.` }
  const valid = new Set(memberToolGroups().flatMap((group) => group.tools.map((tool) => tool.key)))
  const tools = data.getAll('tools').map(String).filter((key) => valid.has(key))
  setMemberPermissions(value(data, 'id'), tools, instructions)
  revalidatePath(PATH)
  return { notice: t`Saved` }
}

export async function disableMemberAction(data: FormData): Promise<void> {
  await requireAdmin()
  if (data.get('confirm') !== 'yes') return
  disableMember(value(data, 'id'))
  revalidatePath(PATH)
}
