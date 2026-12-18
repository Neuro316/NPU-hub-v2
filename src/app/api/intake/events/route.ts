// src/app/api/intake/events/route.ts
// POST /api/intake/events  (PUBLIC, exact path in src/lib/supabase-middleware.ts; coordinator, hub-ingest-chat-inbox
// 002, Dec 2 2026). The University posts its discovery call booking events here (UniversityBookingEvent in
// src/lib/ads/contract.ts): booked, rescheduled, held, no_show, enrolled.
//
// Its own check, first: Authorization: Bearer <HUB_INTAKE_SERVER_SECRET>, compared in constant time. Missing or wrong
// answers 401 and writes nothing; an unset secret refuses every call. Then the body is validated: a bad body answers 400
// with the field names only. Idempotent on external_id plus kind: a repeat answers 200 { outcome: 'duplicate' } and
// writes nothing new. An unknown Supabase project never writes (503).
// Logs carry the kind, the external_id and the outcome only: never the body, an email or a phone.
import { NextRequest, NextResponse } from 'next/server'
import { createAdminSupabase } from '@/lib/supabase'
import { intakeAuthorized, validateBookingEvent, handleBookingEvent, bookingOrg } from '@/lib/ads/booking-events'
import { inCampaign } from '@/lib/campaigns/run'
import { serverProject } from '@/lib/ads/klaviyo-import'

export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest) {
  if (!intakeAuthorized(req.headers.get('authorization'), process.env.HUB_INTAKE_SERVER_SECRET)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  const body = await req.json().catch(() => null)
  const v = validateBookingEvent(body)
  if (!v.ok) return NextResponse.json({ error: 'invalid', fields: v.fields }, { status: 400 })
  const ev = v.event
  if (serverProject().kind === 'unknown') {
    console.error(`[events-intake] kind=${ev.kind} external_id=${ev.external_id} refused: unknown project`)
    return NextResponse.json({ error: 'not_available' }, { status: 503 })
  }
  try {
    const db = createAdminSupabase()
    // the campaign of a booking: the booking link's utm_campaign (a campaign key); none or unknown is Dec 15, as before
    const org = await bookingOrg(db).catch(() => ({ orgId: null }))
    const r = org.orgId
      ? await inCampaign(db, org.orgId, { utmCampaign: ev.utm_campaign }, '[events-intake]', () => handleBookingEvent(db, ev))
      : await handleBookingEvent(db, ev)
    if ('problem' in r) {
      console.error(`[events-intake] kind=${ev.kind} external_id=${ev.external_id} problem=${r.problem}`)
      return NextResponse.json({ error: r.problem }, { status: 503 })
    }
    console.info(`[events-intake] kind=${ev.kind} external_id=${ev.external_id} outcome=${r.outcome} contact=${r.contact} events=${r.wrote.events} card=${r.wrote.card} skipped_move=${r.stage_move_skipped ?? 'none'} errors=${r.errors.map((e) => `${e.step}:${e.code}`).join(',') || 'none'}`)
    if (r.errors.length) return NextResponse.json({ error: 'partial', outcome: r.outcome }, { status: 500 })
    return NextResponse.json({ ok: true, outcome: r.outcome })
  } catch (e) {
    console.error(`[events-intake] kind=${ev.kind} external_id=${ev.external_id} failed: ${(e as Error).message}`)
    return NextResponse.json({ error: 'failed' }, { status: 500 })
  }
}
