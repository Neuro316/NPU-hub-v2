// GET /api/cron/ads-spend (Vercel cron, daily at 10:05 and 11:05 UTC: 06:05 New York in summer and in winter).
// The Meta ad spend import (src/lib/ads/spend.ts): runs only in the 6 o'clock hour in New York and returns skipped
// otherwise. An authorized request with ?days=1..90 skips the hour gate (a manual run). One row per run in job_runs
// (job ads-spend) with the window, the day count, the campaign count and whether the 90-day backfill is complete.
// Fails closed on CRON_SECRET. Safe to re-run: the upsert replaces a day, it never doubles it.
// After the import, the Conversions API queue (src/lib/ads/capi.ts) runs in its own job_runs row (job ads-capi), so a
// failure there never fails the import. It sends nothing while hub_ads.capi_enabled is off (the default).
// Then the Google Ads spend import (src/lib/ads/google-spend.ts) in its own job_runs row (job ads-spend-google), so a
// Google failure never fails the Meta import; it returns skipped until its eight env names are set, and outside a
// Vercel function (no x-vercel-oidc-token header).
import { NextRequest, NextResponse } from 'next/server'
import { createAdminSupabase } from '@/lib/supabase'
import { cronAuthorized } from '@/lib/cron-auth'
import { withJobRun } from '@/lib/marketing/job-runs'
import { importSpend, spendDue, JOB, BACKFILL_DAYS, NP_ORG } from '@/lib/ads/spend'
import { sendConversions, CAPI_JOB } from '@/lib/ads/capi'
import { importGoogleSpend, GOOGLE_JOB } from '@/lib/ads/google-spend'
import { parseHubAds } from '@/lib/ads/roi'

export const maxDuration = 120
export const dynamic = 'force-dynamic'
export const fetchCache = 'force-no-store'

export async function GET(req: NextRequest) {
  if (!cronAuthorized(req, 'cron/ads-spend')) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const raw = req.nextUrl.searchParams.get('days')
  let days: number | undefined
  if (raw !== null) {
    days = Number(raw)
    if (!Number.isInteger(days) || days < 1 || days > BACKFILL_DAYS) {
      return NextResponse.json({ error: `days must be 1 to ${BACKFILL_DAYS}` }, { status: 400 })
    }
  } else if (!spendDue(new Date())) {
    return NextResponse.json({ skipped: 'not the 6 AM hour in New York' })
  }
  const db = createAdminSupabase()
  const t0 = Date.now()
  try {
    const r = await withJobRun(db, JOB, () => importSpend(db, { days }))
    let capi: Record<string, unknown>
    try {
      const { data, error } = await db.from('org_settings').select('setting_value').eq('org_id', NP_ORG).eq('setting_key', 'hub_ads').maybeSingle()
      if (error) throw new Error(`hub_ads read: ${error.code ?? 'unknown'}`)
      const ads = parseHubAds((data as any)?.setting_value)
      const c = await withJobRun(db, CAPI_JOB, () => sendConversions(db, ads))
      capi = { rows: c.rows, ...c.detail }
    } catch (e: any) {
      console.error(`[cron/ads-spend] capi failed: ${e?.name ?? 'Error'}`)
      capi = { error: 'capi run failed' }
    }
    let google: Record<string, unknown>
    try {
      // inside this route's 120 seconds: the Google import gets what the Meta import and the CAPI run left
      const left = 105_000 - (Date.now() - t0)
      if (left < 15_000) google = { skipped: 'no time left after the Meta import; the next run or Run Google import continues' }
      else {
        const g = await withJobRun(db, GOOGLE_JOB, () => importGoogleSpend(db, { budgetMs: left - 10_000, oidcToken: req.headers.get('x-vercel-oidc-token') }))
        google = { rows: g.rows, ...g.detail }
      }
    } catch (e: any) {
      console.error(`[cron/ads-spend] google failed: ${e?.name ?? 'Error'}`)
      google = { error: 'google run failed' }
    }
    return NextResponse.json({ rows: r.rows, ...r.detail, capi, google })
  } catch (e: any) {
    console.error(`[cron/ads-spend] failed: ${e?.name ?? 'Error'}`)
    return NextResponse.json({ error: 'run failed' }, { status: 500 })
  }
}
