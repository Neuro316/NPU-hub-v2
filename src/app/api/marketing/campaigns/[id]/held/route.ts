// GET /api/marketing/campaigns/<id>/held   (staff of the campaign's org, read only)
// hub-ops 005 Part B: the campaign's steps held for a person (src/lib/marketing/held.ts), oldest first: who, the step,
// the channel and the copy that would go out, so a person can Send it or mark it Not needed
// (POST /api/marketing/campaigns/held). Nothing is sent from here.
import { NextResponse } from 'next/server'
import { withStaff } from '@/lib/api-guard'
import { heldItems } from '@/lib/marketing/held'

export const dynamic = 'force-dynamic'

export const GET = withStaff<{ id: string }>(async (_req, ctx, params) => {
  const db = ctx.db
  const { data: c } = await db.from('funnel_campaigns').select('id, org_id').eq('id', params.id).maybeSingle()
  if (!c || !ctx.orgIds.includes((c as any).org_id)) return NextResponse.json({ error: 'Campaign not found.' }, { status: 404 })
  const held = await heldItems(db, (c as any).org_id, { campaignId: (c as any).id }).catch(() => null)
  if (!held) return NextResponse.json({ error: 'The held steps could not be read.' }, { status: 503 })
  const ids = Array.from(new Set(held.map((h) => h.contactId)))
  const { data: people } = ids.length ? await db.from('contacts').select('id, first_name, last_name').in('id', ids) : { data: [] }
  const name = new Map(((people ?? []) as any[]).map((p) => [p.id as string, `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim() || 'Contact']))
  return NextResponse.json({
    held: held.map((h) => ({ id: h.id, contact_id: h.contactId, who: name.get(h.contactId) ?? 'Contact', channel: h.channel, step_order: h.stepOrder,
      subject: h.subject, text: h.text, created_at: h.createdAt })),
  }, { headers: { 'Cache-Control': 'no-store' } })
})
