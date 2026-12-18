// GET /api/cron/booking-sync (Vercel cron, every 5 minutes)
//
// Build 1: every University booking whose appointment type has a row in
// nr_booking_pipeline_routes becomes a Hub contact at the route's stage, with its answers
// on the contact card (src/lib/bookings/sync.ts). Idempotent on the booking id. One
// summary row per run in job_runs, carrying counts only. Fails closed on CRON_SECRET.
//
// Then, in the time left: discovery calls held or missed from Zoom (src/lib/ads/call-attendance.ts, inbox 021), its own
// job_runs row 'call-attendance'. A failure there is logged and recorded and never fails the booking sync's answer.
import { NextRequest, NextResponse } from 'next/server'
import { createAdminSupabase } from '@/lib/supabase'
import { cronAuthorized } from '@/lib/cron-auth'
import { withJobRun } from '@/lib/marketing/job-runs'
import { runBookingSync } from '@/lib/bookings/sync'
import { runCallAttendance } from '@/lib/ads/call-attendance'
import { runMissedPost } from '@/lib/bookings/missed-post'
import { postToChannel } from '@/lib/touchpoints/slack-channel'

export const maxDuration = 60
export const dynamic = 'force-dynamic'
// and no fetch in this route may be answered from the Data Cache (see createAdminSupabase)
export const fetchCache = 'force-no-store'

/** Stop starting new bookings this long after the run begins. */
const WORK_WINDOW_MS = 45_000
/** Stop starting new Zoom checks this long after the run begins. */
const ATTENDANCE_WINDOW_MS = 52_000

export async function GET(req: NextRequest) {
  if (!cronAuthorized(req, 'cron/booking-sync')) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const db = createAdminSupabase()
  const started = Date.now()
  const deadline = started + WORK_WINDOW_MS
  try {
    const r = await withJobRun(db, 'booking-sync', async () => {
      const counts = await runBookingSync(db, deadline)
      return { rows: counts.synced + counts.rescheduled + counts.cancelled, detail: { ...counts } }
    })
    let attendance: Record<string, unknown> = {}
    try {
      const a = await withJobRun(db, 'call-attendance', async () => {
        const counts = await runCallAttendance(db, started + ATTENDANCE_WINDOW_MS)
        return { rows: counts.held + counts.missed + counts.exceptions, detail: { ...counts } }
      })
      attendance = a.detail ?? {}
    } catch (e: any) {
      console.error(`[cron/booking-sync] call attendance failed: ${e?.name ?? 'Error'}`)
      attendance = { error: 'failed' }
    }
    // a Zoom-missed discovery call posts one line in #np-follow-ups (from 8 AM ET), recorded as its own job
    try {
      await withJobRun(db, 'call-missed-post', async () => {
        const counts = await runMissedPost(db, postToChannel)
        return { rows: counts.posted, detail: { ...counts } }
      })
    } catch (e: any) {
      console.error(`[cron/booking-sync] missed post failed: ${e?.name ?? 'Error'}`)
    }
    return NextResponse.json({ ...r.detail, attendance })
  } catch (e: any) {
    console.error(`[cron/booking-sync] failed: ${e?.name ?? 'Error'}`)
    return NextResponse.json({ error: 'run failed' }, { status: 500 })
  }
}
