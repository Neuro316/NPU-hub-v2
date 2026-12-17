// POST { org_id, contact_id, body }: a note typed in the Hub. The author is the signed-in caller, never the body.
import { NextRequest, NextResponse } from 'next/server'
import { requireOrgMember } from '@/lib/api-guard'
import { ACTOR } from '@/lib/actor'
import { teamMemberId } from '@/lib/marketing/team-member'

export const dynamic = 'force-dynamic'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const say = (error: string, status: number) => NextResponse.json({ error }, { status })

export async function POST(request: NextRequest) {
  const input = await request.json().catch(() => null)
  const ctx = await requireOrgMember(input?.org_id)
  if (ctx instanceof Response) return ctx
  const contactId = input?.contact_id
  const text = typeof input?.body === 'string' ? input.body : ''
  if (typeof contactId !== 'string' || !UUID.test(contactId)) return say('contact_id is required', 400)
  if (!text.trim()) return say('A note needs some text.', 400)

  const { data: contact, error: cErr } = await ctx.db.from('contacts').select('org_id').eq('id', contactId).maybeSingle()
  if (cErr) return say('The contact could not be read. Try again.', 500)
  if (!contact || (contact as any).org_id !== ctx.orgId) return say('That contact was not found.', 404)

  const { data: note, error } = await ctx.db.from('contact_notes').insert({
    org_id: ctx.orgId, contact_id: contactId, body: text, type: 'manual',
    author_id: await teamMemberId(ctx.db, ctx.orgId, ctx.userId),
    actor_user_id: ctx.userId, actor_source: ACTOR.hubUi,
  }).select().single()
  if (error) {
    console.error(`[notes] contact=${contactId} insert failed: ${error.code ?? 'unknown'}`)
    return say('The note could not be saved. Try again.', 500)
  }
  return NextResponse.json({ note })
}
