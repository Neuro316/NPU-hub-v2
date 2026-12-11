// POST /api/cron/booking-sync/attendance-check  (check only, never scheduled)
//
// Lets the coordinator test the Zoom side of the call attendance runner against real past calls
// (src/lib/ads/call-attendance-check.ts). It sits under /api/cron, which the session middleware does not run on, so the
// CRON_SECRET bearer (cronAuthorized: fail closed, constant time) is its only gate, exactly as for the cron routes.
// It is deliberately not in vercel.json: nothing calls it on a schedule.
//
// Body (JSON, never a query string): { "items": [ { "zoom_meeting_id", "ends_at", "client_email"?, "facilitator_email"? } ] },
// at most 10 items. Writes nothing. The answer and the logs carry no name and no email address.
import { NextRequest, NextResponse } from 'next/server'
import { createAdminSupabase } from '@/lib/supabase'
import { cronAuthorized } from '@/lib/cron-auth'
import { parseCheckRequest, runAttendanceCheck } from '@/lib/ads/call-attendance-check'

export const maxDuration = 60
export const dynamic = 'force-dynamic'
export const fetchCache = 'force-no-store'

export async function POST(req: NextRequest) {
  if (!cronAuthorized(req, 'cron/booking-sync/attendance-check')) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  if (new URL(req.url).search) return NextResponse.json({ error: 'send the items in the JSON body, not the query string' }, { status: 400 })
  let body: unknown
  try { body = await req.json() } catch { return NextResponse.json({ error: 'body: JSON required' }, { status: 400 }) }
  const parsed = parseCheckRequest(body)
  if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 })
  try {
    const results = await runAttendanceCheck(createAdminSupabase(), parsed.items)
    return NextResponse.json({ checked_at: new Date().toISOString(), results })
  } catch (e: any) {
    console.error(`[attendance-check] failed: ${e?.name ?? 'Error'}`)
    return NextResponse.json({ error: 'check failed' }, { status: 500 })
  }
}
