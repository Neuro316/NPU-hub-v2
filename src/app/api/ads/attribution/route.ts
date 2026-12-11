// src/app/api/ads/attribution/route.ts
// The contact card's "Ad source" block and the pipeline card's ad chip (inbox 013 item 3, inbox 014 section 3 items 3
// and 6). STAFF ONLY (withStaff), every read pinned to the caller's org.
//
// GET ?contact_id=                      one contact's ad source (the contact's org, from the contact row)
// GET ?org_id=&pipeline_key=            { chips: { [contact_id]: ad } } for every card on one board: latest_content,
//                                       else the first-touch utm_content; contacts with neither are left out
//
// NEVER A CLICK ID: the selects below name has_click_id and latest_has_click_id only, never click_ids or
// latest_click_ids, so the id values never leave the database through this route. Nothing here is logged.
import { NextRequest, NextResponse } from 'next/server'
import { withStaff, requireOrg, bad } from '@/lib/api-guard'
import { findPipeline, loadPipelines } from '@/lib/pipelines/positions'

export const dynamic = 'force-dynamic'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CHUNK = 150
const MAX_CONTACTS = 3000

/** The columns the card shows. No click id value is ever selected. */
const CARD_SELECT = 'source, utm_source, utm_medium, utm_campaign, utm_content, utm_term, landing_page, has_click_id, first_touch_at, '
  + 'latest_source, latest_medium, latest_campaign, latest_content, latest_term, latest_landing_page, latest_has_click_id, latest_booked_at'

export const GET = withStaff(async (req: NextRequest, ctx) => {
  const sp = req.nextUrl.searchParams
  const contactId = sp.get('contact_id')
  if (contactId) {
    if (!UUID.test(contactId)) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
    const { data: contact } = await ctx.db.from('contacts').select('id, org_id').eq('id', contactId).maybeSingle()
    if (!contact) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
    const orgId = requireOrg(ctx, contact.org_id)
    if (orgId instanceof Response) return orgId
    const { data, error } = await ctx.db.from('contact_attribution').select(CARD_SELECT).eq('contact_id', contactId).eq('org_id', orgId).maybeSingle()
    if (error) return NextResponse.json({ error: 'The ad source could not be loaded.' }, { status: 500 })
    return NextResponse.json({ attribution: data ?? null })
  }

  const orgId = requireOrg(ctx, sp.get('org_id'))
  if (orgId instanceof Response) return orgId
  const pipelineKey = sp.get('pipeline_key')
  if (!pipelineKey) return bad('pipeline_key is required')
  let pipeline: ReturnType<typeof findPipeline> = null
  try { pipeline = findPipeline(await loadPipelines(ctx.db, orgId), pipelineKey) } catch {
    return NextResponse.json({ error: 'The board could not be loaded.' }, { status: 500 })
  }
  if (!pipeline) return NextResponse.json({ chips: {} })
  const { data: pos, error: pErr } = await ctx.db.from('contact_pipeline_positions').select('contact_id').eq('pipeline_id', pipeline.id).limit(MAX_CONTACTS)
  if (pErr) return NextResponse.json({ error: 'The board could not be loaded.' }, { status: 500 })
  const ids = Array.from(new Set((pos ?? []).map((p: any) => String(p.contact_id))))
  const chips: Record<string, string> = {}
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await ctx.db.from('contact_attribution').select('contact_id, utm_content, latest_content')
      .eq('org_id', orgId).in('contact_id', ids.slice(i, i + CHUNK))
    if (error) return NextResponse.json({ error: 'The ad chips could not be loaded.' }, { status: 500 })
    for (const r of (data ?? []) as Array<{ contact_id: string; utm_content: string | null; latest_content: string | null }>) {
      const ad = (r.latest_content ?? '').trim() || (r.utm_content ?? '').trim()
      if (ad) chips[r.contact_id] = ad.slice(0, 60)
    }
  }
  return NextResponse.json({ chips })
})
