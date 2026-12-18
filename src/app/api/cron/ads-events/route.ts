// GET /api/cron/ads-events (Vercel cron, 7,37 * * * *: two minutes after the 5 and 35 runs of /api/cron/booking-sync)
//
// Choose Your Year Dec 15: booked, held and enrolled ad_events derived from the Hub's own data (hub_booking_syncs and the
// platform's payments), for the one org that holds hub_cyy. The same plan and the same write as the staff tab on
// /ads/import (planDerivation and writeDerivation in src/lib/ads/booking-events.ts). Never needs the typed PRODUCTION
// word; refuses on an unknown Supabase project. Writes only ad_events, contacts.tags for no_show and the card through
// hub_pipeline_place. Never creates a contact, records consent, opens a task, sends or enrolls.
//
// Auth: fails closed (src/lib/cron-auth.ts). /api/cron is outside the session middleware, so this check is the only
// gate. Records every run in job_runs (job ads-events). Logs counts only.
import { NextRequest, NextResponse } from 'next/server'
import { createAdminSupabase } from '@/lib/supabase'
import { cronAuthorized } from '@/lib/cron-auth'
import { withJobRun } from '@/lib/marketing/job-runs'
import { serverProject } from '@/lib/ads/klaviyo-import'
import { bookingOrg, planDerivation, writeDerivation } from '@/lib/ads/booking-events'
import { eachPullCampaign } from '@/lib/campaigns/run'

export const maxDuration = 60
export const dynamic = 'force-dynamic'
// and no fetch in this route may be answered from the Data Cache (see createAdminSupabase)
export const fetchCache = 'force-no-store'

export async function GET(req: NextRequest) {
  if (!cronAuthorized(req, 'cron/ads-events')) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const project = serverProject()
  if (project.kind === 'unknown') {
    console.error('[cron/ads-events] unknown Supabase project; refusing to write')
    return NextResponse.json({ error: 'unknown project' }, { status: 503 })
  }
  const db = createAdminSupabase()
  try {
    const r = await withJobRun(db, 'ads-events', async () => {
      const org = await bookingOrg(db)
      if (!org.orgId) return { rows: 0, detail: { skipped: org.problem ?? 'no_org' } }
      // each campaign that is not completed derives its own booked, held and enrolled events and moves its own cards;
      // with the campaigns table missing or switched off that is Dec 15 alone, exactly as before
      const runs = await eachPullCampaign(db, org.orgId, async () => {
        const d = await planDerivation(db, org.orgId!)
        if (d.problem) return { rows: 0, detail: { skipped: d.problem } as Record<string, unknown> }
        const w = await writeDerivation(db, org.orgId!, d)
        const s = d.summary
        if (w.errors.length) throw new Error(`write errors ${w.errors.length}`)
        return {
          rows: w.events + w.patched + w.deleted + w.cards,
          detail: { bookings: s.bookingsRead, matched: s.matched, booked: s.booked, held_real: s.heldReal, held_inferred: s.heldInferred,
            no_show: s.noShowMarks, enrolled: s.enrolled, already_done: s.alreadyDone, moves_skipped: s.movesSkipped, no_card: s.noCard,
            events: w.events, patched: w.patched, deleted: w.deleted, tags: w.tags, cards: w.cards } as Record<string, unknown>,
        }
      })
      const first = runs[0]
      if (!first?.ok) throw new Error('first campaign failed')
      const others = runs.slice(1)
      return {
        rows: runs.reduce((n, x) => n + (x.ok ? x.value!.rows : 0), 0),
        detail: others.length ? { ...first.value!.detail, other_campaigns: Object.fromEntries(others.map((x) => [x.key, x.ok ? x.value!.detail : { error: x.error }])) } : first.value!.detail,
      }
    })
    return NextResponse.json(r.detail ?? {})
  } catch (e: any) {
    console.error(`[cron/ads-events] failed: ${e?.name ?? 'Error'}`)
    return NextResponse.json({ error: 'run failed' }, { status: 500 })
  }
}
