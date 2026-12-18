// GET /api/cron/booking-sync (Vercel cron, every 5 minutes)
//
// Build 1: every University booking whose appointment type has a row in
// nr_booking_pipeline_routes becomes a Hub contact at the route's stage, with its answers
// on the contact card (src/lib/bookings/sync.ts). Idempotent on the booking id. One
// summary row per run in job_runs, carrying counts only. Fails closed on CRON_SECRET.
import { NextRequest, NextResponse } from 'next/server'
import { createAdminSupabase } from '@/lib/supabase'
import { cronAuthorized } from '@/lib/cron-auth'
import { withJobRun } from '@/lib/marketing/job-runs'
import { runBookingSync } from '@/lib/bookings/sync'
import { dryLapsedBookings, runLapsedBookings } from '@/lib/bookings/lapsed'

export const maxDuration = 60
export const dynamic = 'force-dynamic'
// and no fetch in this route may be answered from the Data Cache (see createAdminSupabase)
export const fetchCache = 'force-no-store'

/** Stop starting new bookings this long after the run begins. */
const WORK_WINDOW_MS = 45_000

export async function GET(req: NextRequest) {
  if (!cronAuthorized(req, 'cron/booking-sync')) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const db = createAdminSupabase()
  const deadline = Date.now() + WORK_WINDOW_MS
  try {
    // ?lapsed=dry&since=YYYY-MM-DD: who the lapsed-booking catch-up would place; reads only, nothing else runs
    if (req.nextUrl.searchParams.get('lapsed') === 'dry') {
      const since = req.nextUrl.searchParams.get('since') ?? ''
      if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) return NextResponse.json({ error: 'since=YYYY-MM-DD is required' }, { status: 400 })
      return NextResponse.json({ lapsed_dry: await dryLapsedBookings(db, since) })
    }
    const r = await withJobRun(db, 'booking-sync', async () => {
      const counts = await runBookingSync(db, deadline)
      return { rows: counts.synced + counts.rescheduled + counts.cancelled, detail: { ...counts } }
    })
    // released, never-confirmed discovery bookings (inert until org_settings 'hub_lapsed_bookings' is set)
    let lapsed: Record<string, unknown> = {}
    try {
      const l = await withJobRun(db, 'lapsed-bookings', async () => {
        const counts = await runLapsedBookings(db, deadline)
        return { rows: counts.placed + counts.kept, detail: { ...counts } }
      })
      lapsed = l.detail ?? {}
    } catch (e: any) {
      console.error(`[cron/booking-sync] lapsed bookings failed: ${e?.name ?? 'Error'}`)
      lapsed = { error: 'failed' }
    }
    return NextResponse.json({ ...r.detail, lapsed })
  } catch (e: any) {
    console.error(`[cron/booking-sync] failed: ${e?.name ?? 'Error'}`)
    return NextResponse.json({ error: 'run failed' }, { status: 500 })
  }
}
