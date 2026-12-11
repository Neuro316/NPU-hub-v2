// GET /api/cron/broadcasts (Vercel cron, every 5 minutes)
//
// The broadcast tick: one chunk of every broadcast that is sending (processAllSending in
// src/lib/campaigns/broadcasts/run.ts). It never releases a batch and never starts a broadcast; it only works rows a
// staff member already released on /campaigns/broadcasts, and deferred rows whose retry time has come. Paused
// broadcasts, dry runs and drafts are not touched. Every message goes through public.gate_check then
// public.claim_send, exactly as src/lib/marketing/engine.ts calls them; with gate_live_sends off nothing goes live.
// One invocation stops starting new rows after TIME_BUDGET_MS (40 s) and leaves the rest for the next tick.
//
// Auth: fails closed (src/lib/cron-auth.ts). /api/cron is outside the session middleware, so this check is the only
// gate. Records every run in job_runs (job broadcasts). Logs ids and counts only.
import { NextRequest, NextResponse } from 'next/server'
import { createAdminSupabase } from '@/lib/supabase'
import { cronAuthorized } from '@/lib/cron-auth'
import { withJobRun } from '@/lib/marketing/job-runs'
import { resendProvider } from '@/lib/marketing/providers/resend'
import { sharedPacer } from '@/lib/campaigns/broadcasts/pacing'
import { supabaseBroadcastStore } from '@/lib/campaigns/broadcasts/supabase-store'
import { processAllSending } from '@/lib/campaigns/broadcasts/run'

export const maxDuration = 60
export const dynamic = 'force-dynamic'
// and no fetch in this route may be answered from the Data Cache (see createAdminSupabase)
export const fetchCache = 'force-no-store'

export async function GET(req: NextRequest) {
  if (!cronAuthorized(req, 'cron/broadcasts')) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || ''
  const db = createAdminSupabase()
  try {
    const r = await withJobRun(db, 'broadcasts', async () => {
      if (!appUrl) throw new Error('NEXT_PUBLIC_APP_URL is not set; unsubscribe links cannot be built')
      const per = await processAllSending({ store: supabaseBroadcastStore(db), email: resendProvider, now: () => new Date(), appUrl, pacer: sharedPacer })
      const counts: Record<string, number> = {}
      let rows = 0
      for (const o of Object.values(per)) {
        if (!o.ok) { counts[`skipped_${o.problem}`] = (counts[`skipped_${o.problem}`] ?? 0) + 1; continue }
        rows += Number(o.processed ?? 0)
        for (const [k, v] of Object.entries((o.outcomes as Record<string, number>) ?? {})) counts[k] = (counts[k] ?? 0) + v
        if (o.budget_stopped) counts.budget_stopped = (counts.budget_stopped ?? 0) + 1
      }
      return { rows, detail: { broadcasts: Object.keys(per).length, counts } }
    })
    return NextResponse.json({ processed: r.rows, broadcasts: r.detail?.broadcasts ?? 0, counts: r.detail?.counts ?? {} })
  } catch (e: any) {
    console.error(`[cron/broadcasts] failed: ${e?.name ?? 'Error'}`)
    return NextResponse.json({ error: 'run failed' }, { status: 500 })
  }
}
