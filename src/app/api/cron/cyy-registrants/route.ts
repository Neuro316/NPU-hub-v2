// GET /api/cron/cyy-registrants (Vercel cron, 4-59/5 * * * *)
//
// Choose Your Year registrants pulled in within minutes (hub-ingest inbox 015), for the one org that holds hub_cyy, and
// only while hub_cyy.auto_pull is true (a person sets it; absent or anything else is off and the run says so).
//   - Zoom: the approved registrants of hub_cyy.meeting_id (needs ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET);
//   - Meta: the last 2 days of leads of hub_cyy.meta_form_ids (needs META_SYSTEM_USER_TOKEN, META_PAGE_ID), the catch-up
//     for a lead the webhook /api/intake/meta did not deliver.
// The same planners and writers as the staff buttons on /ads/import, through src/lib/ads/registrant-feed.ts: a repeat
// writes nothing, first touch is never overwritten, a route listening on what it writes holds the write back. Never
// needs the typed PRODUCTION word; refuses on an unknown Supabase project. Never sends, never opens a call task; it
// enrolls only through an SMS marketing grant (cyy-sms-enroll.ts, inbox 023). Klaviyo arrives by its own webhook (/api/webhooks/klaviyo-cyy).
//
// Auth: fails closed (src/lib/cron-auth.ts). /api/cron is outside the session middleware, so this check is the only
// gate. Records every run in job_runs (job cyy-registrants). Logs counts only.
import { NextRequest, NextResponse } from 'next/server'
import { createAdminSupabase } from '@/lib/supabase'
import { cronAuthorized } from '@/lib/cron-auth'
import { withJobRun } from '@/lib/marketing/job-runs'
import { serverProject } from '@/lib/ads/klaviyo-import'
import { bookingOrg } from '@/lib/ads/booking-events'
import { loadCyySettings } from '@/lib/ads/zoom-import'
import { eachPullCampaign } from '@/lib/campaigns/run'
import { listRegistrants, configured as zoomConfigured } from '@/lib/ads/zoom'
import { configured as metaConfigured } from '@/lib/ads/meta'
import { pullLeads, readMetaSettings } from '@/lib/ads/meta-leads'
import { zoomFeed, metaFeed, type FeedCounts } from '@/lib/ads/registrant-feed'
import { readTestEmails } from '@/lib/ads/registrations'

export const maxDuration = 120
export const dynamic = 'force-dynamic'
export const fetchCache = 'force-no-store'

const META_DAYS = 2
const brief = (c: FeedCounts) => ({ read: c.read, new: c.newContacts, matched: c.matched, registrations: c.wrote?.registrations ?? 0,
  repeat: c.alreadyRecorded, blocked: c.blockedBy.length, problem: c.problem, errors: c.wrote?.errors ?? 0 })

export async function GET(req: NextRequest) {
  if (!cronAuthorized(req, 'cron/cyy-registrants')) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  if (serverProject().kind === 'unknown') {
    console.error('[cron/cyy-registrants] unknown Supabase project; refusing to write')
    return NextResponse.json({ error: 'unknown project' }, { status: 503 })
  }
  const db = createAdminSupabase()
  try {
    const r = await withJobRun(db, 'cyy-registrants', async () => {
      const org = await bookingOrg(db)
      if (!org.orgId) return { rows: 0, detail: { skipped: org.problem ?? 'no_org' } }
      const orgId = org.orgId
      // each campaign that is not completed pulls its own Zoom registrants and Meta leads, inside its own settings and
      // pipeline, when its own auto_pull is on; with campaigns missing or off this is Dec 15 alone, as before
      const runs = await eachPullCampaign(db, orgId, async () => {
        const settings = await loadCyySettings(db, orgId)
        if (!settings) return { rows: 0, detail: { skipped: 'settings_missing' } }
        if ((settings as { auto_pull?: unknown }).auto_pull !== true) return { rows: 0, detail: { skipped: 'auto_pull_off' } }
        const opts = { dryRun: false, skipStaffTests: false, testEmails: readTestEmails((settings as { test_emails?: unknown }).test_emails) }
        const detail: Record<string, unknown> = {}
        let rows = 0, errors = 0
        if (zoomConfigured() && settings.meeting_id) {
          const z = await zoomFeed(db, orgId, settings.meeting_id, await listRegistrants(settings.meeting_id), opts)
          detail.zoom = brief(z); rows += z.wrote?.registrations ?? 0; errors += z.wrote?.errors ?? 0
        } else detail.zoom = { skipped: 'not_configured' }
        const forms = readMetaSettings(settings as unknown as Record<string, unknown>).settings.formIds
        if (metaConfigured() && forms.length) {
          const m = await metaFeed(db, orgId, await pullLeads(forms, new Date(Date.now() - META_DAYS * 86_400_000)), opts)
          detail.meta = brief(m); rows += m.wrote?.registrations ?? 0; errors += m.wrote?.errors ?? 0
        } else detail.meta = { skipped: forms.length ? 'not_configured' : 'no_forms' }
        if (errors) throw new Error(`write errors ${errors}`)
        return { rows, detail }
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
    console.error(`[cron/cyy-registrants] failed: ${e?.name ?? 'Error'}`)
    return NextResponse.json({ error: 'run failed' }, { status: 500 })
  }
}
