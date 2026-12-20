// src/app/api/intake/backfill/route.ts
// POST /api/intake/backfill  (STAFF ONLY: withStaff, roles super_admin, admin or team_member of the org). Not public:
// the middleware sends an anonymous caller to /login, and withStaff answers 401 or 403 itself. No middleware change.
//
// The Choose Your Year backfill (hub-ingest inbox 015 section 5): every real sign-up since Dec 4 from Klaviyo list
// Ry8nWX (a CSV export), the Zoom registrants of hub_cyy.meeting_id and the Meta leads of hub_cyy.meta_form_ids, each a
// Hub contact with its first touch (when it has none) and its registration record. The same planners and writers as the
// live feeds (src/lib/ads/registrant-feed.ts). Staff and test sign-ups are left out (registrations.ts isStaffTest).
//
// Body: { org_id, action, sources?, klaviyo_csv?, meta_since?, confirm? }
//   env       the Supabase project this server writes to
//   dry_run   plans every source and answers COUNTS ONLY (read, staff tests, new, matched, registrations to write,
//             repeats, routes holding the write back). Writes nothing.
//   run       writeGate first (nonprod writes; production only with confirm === 'PRODUCTION'; unknown never), then
//             writes each source in the order klaviyo, zoom, meta, and answers the counts and the run id. Every
//             registration record carries metadata.run_id and metadata.run_wrote, every consent grant evidence.run_id,
//             for the rollback.
//   sources   any of 'klaviyo', 'zoom', 'meta' (default all three; klaviyo needs klaviyo_csv)
//   meta_since  YYYY-MM-DD, default 2026-12-04
// A second run writes nothing twice (each registration record is found by its source id). NEVER SENDS: no call task, no
// email, no SMS, no enrollment except an SMS marketing grant's (cyy-sms-enroll.ts, inbox 023; a listening route holds the write back).
// Logs carry counts and codes only.
import { NextRequest, NextResponse } from 'next/server'
import { randomBytes } from 'node:crypto'
import { withStaff, type StaffContext, requireOrg, bad } from '@/lib/api-guard'
import { withRequestCampaign } from '@/lib/campaigns/run'
import { writeGate, gateText } from '@/lib/ads/contract'
import { serverProject } from '@/lib/ads/klaviyo-import'
import { loadCyySettings } from '@/lib/ads/zoom-import'
import { listRegistrants, configured as zoomConfigured, ZoomError } from '@/lib/ads/zoom'
import { configured as metaConfigured, metaErrorName } from '@/lib/ads/meta'
import { pullLeads, readMetaSettings } from '@/lib/ads/meta-leads'
import { klaviyoFeed, zoomFeed, metaFeed, type FeedCounts, type FeedOptions, type FeedSource } from '@/lib/ads/registrant-feed'
import { readTestEmails } from '@/lib/ads/registrations'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

const SOURCES: readonly FeedSource[] = ['klaviyo', 'zoom', 'meta']
const DAY = /^\d{4}-\d{2}-\d{2}$/
const DEFAULT_SINCE = '2026-12-04'
const MAX_CSV_CHARS = 5_000_000

async function handlePost(req: NextRequest, ctx: StaffContext): Promise<Response> {
  const body = await req.json().catch(() => null)
  const orgId = requireOrg(ctx, body?.org_id)
  if (typeof orgId !== 'string') return orgId
  const action = String(body?.action ?? '')
  const environment = serverProject()
  if (action === 'env') return NextResponse.json({ ok: true, environment })
  if (action !== 'dry_run' && action !== 'run') return bad('Unknown action.')

  const sources: FeedSource[] = Array.isArray(body?.sources) ? SOURCES.filter((s) => body.sources.includes(s)) : [...SOURCES]
  if (!sources.length) return bad('Choose at least one source.')
  const csv = typeof body?.klaviyo_csv === 'string' ? body.klaviyo_csv : ''
  if (sources.includes('klaviyo') && !csv.trim()) return bad('The Klaviyo source needs the list export (klaviyo_csv).')
  if (csv.length > MAX_CSV_CHARS) return bad('That file is too large for one run (5 MB).')
  const since = String(body?.meta_since ?? DEFAULT_SINCE)
  if (!DAY.test(since) || !Number.isFinite(Date.parse(`${since}T00:00:00Z`))) return bad('meta_since must be YYYY-MM-DD.')

  const dryRun = action === 'dry_run'
  if (!dryRun) {
    const gate = writeGate(environment, body?.confirm)
    if (!gate.ok) return NextResponse.json({ error: gateText(gate.reason, environment), environment }, { status: 403 })
  }
  const settings = await loadCyySettings(ctx.db, orgId).catch(() => null)
  if (!settings) return NextResponse.json({ error: 'The Choose Your Year settings (hub_cyy) are missing in this workspace.', environment }, { status: 409 })
  const runId = dryRun ? null : `backfill-${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}-${randomBytes(3).toString('hex')}`
  const opts: FeedOptions = { dryRun, run: runId ? { id: runId } : null, skipStaffTests: true,
    testEmails: readTestEmails((settings as { test_emails?: unknown }).test_emails) }

  const results: FeedCounts[] = []
  let step = 'klaviyo'
  try {
    if (sources.includes('klaviyo')) results.push(await klaviyoFeed(ctx.db, orgId, csv, opts))
    step = 'zoom'
    if (sources.includes('zoom')) {
      if (!zoomConfigured() || !settings.meeting_id) return NextResponse.json({ error: 'Zoom is not connected on this deployment, or hub_cyy has no meeting id.', environment, run_id: runId, results }, { status: 409 })
      results.push(await zoomFeed(ctx.db, orgId, settings.meeting_id, await listRegistrants(settings.meeting_id), opts))
    }
    step = 'meta'
    if (sources.includes('meta')) {
      const forms = readMetaSettings(settings as unknown as Record<string, unknown>).settings.formIds
      if (!metaConfigured() || !forms.length) return NextResponse.json({ error: 'Meta is not connected on this deployment, or hub_cyy has no meta_form_ids.', environment, run_id: runId, results }, { status: 409 })
      results.push(await metaFeed(ctx.db, orgId, await pullLeads(forms, new Date(`${since}T00:00:00Z`)), opts))
    }
  } catch (e) {
    const name = e instanceof ZoomError ? e.code : step === 'meta' ? metaErrorName(e) : (e as Error).message
    console.error(`[backfill] ${action} org=${orgId} step=${step} failed: ${name}`)
    return NextResponse.json({ error: `The ${step} step stopped. Run it again: what is already written is skipped.`, environment, run_id: runId, results }, { status: 500 })
  }
  for (const r of results) {
    console.info(`[backfill] ${action} org=${orgId} run=${runId ?? 'dry'} source=${r.source} read=${r.read} staff=${r.staffTests} new=${r.newContacts} matched=${r.matched} registrations=${r.registrations} repeat=${r.alreadyRecorded} blocked=${r.blockedBy.length} problem=${r.problem ?? 'none'} wrote=${r.wrote ? r.wrote.registrations : 'none'} errors=${r.wrote?.errors ?? 0}`)
  }
  return NextResponse.json({ ok: true, environment, action, run_id: runId, results })
}

// a request may name its campaign (`campaign`, a key); none is Dec 15, as before (hub_271)
export const POST = withStaff(async (req: NextRequest, ctx) => withRequestCampaign(ctx.db, req, () => handlePost(req, ctx)))
