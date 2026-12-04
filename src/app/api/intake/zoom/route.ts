// src/app/api/intake/zoom/route.ts
// POST /api/intake/zoom  (STAFF ONLY: withStaff, roles super_admin, admin or team_member of the org). Not public: the
// middleware sends an anonymous caller to /login, and withStaff answers 401 or 403 itself. No middleware change.
//
// Body: { org_id, action, source?, csv?, preview_hash?, confirm? }
//   env                    the Supabase project this server writes to (the screen's banner)
//   test                   the Zoom connection test (no token, no secret, no personal data)
//   registrants_preview    pulls the meeting's approved registrants and plans; writes nothing
//   registrants_write      pulls again, refuses when the list differs from the preview (preview_hash), then writes
//   participants_preview   source 'zoom' (the participant report) or 'csv' (an uploaded participant CSV); writes nothing
//   participants_write     the same input again (preview_hash must match), then writes, then the call-task step (only a
//                          qualified lead gets a task: attended and Q2 ready now or in the next few months), and answers
//                          the giveaway eligible list for the screen's "Download eligible list" (a list only; it picks nothing)
// The meeting id is always hub_cyy.meeting_id, read at run time.
// ENVIRONMENT: every write re-derives the project on the server (serverProject) and asks writeGate: nonprod writes;
// production only with confirm === 'PRODUCTION' typed on the screen; an unknown project never.
// Never sends, never enrolls, never records consent. Logs carry counts and codes only.
import { NextRequest, NextResponse } from 'next/server'
import { createHash } from 'node:crypto'
import { withStaff, requireOrg, bad } from '@/lib/api-guard'
import { writeGate, gateText } from '@/lib/ads/contract'
import { serverProject } from '@/lib/ads/klaviyo-import'
import { listRegistrants, participantReport, connectionTest, configured, ZoomError } from '@/lib/ads/zoom'
import {
  loadCyySettings, planRegistrantSync, writeRegistrantSync, planParticipantImport, writeParticipantImport, readParticipantCsv,
  fromApi, offsetOf, eligibleList, type PRow,
} from '@/lib/ads/zoom-import'
import { planCallTasks, writeCallTasks } from '@/lib/ads/call-tasks'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

const MAX_CSV_CHARS = 5_000_000
const ACTIONS = ['env', 'test', 'registrants_preview', 'registrants_write', 'participants_preview', 'participants_write'] as const
type Action = (typeof ACTIONS)[number]

const PROBLEMS: Record<string, string> = {
  settings_missing: 'The Choose Your Year settings (hub_cyy) have no meeting id in this workspace.',
  pipeline_missing: 'The Choose Your Year Dec 15 pipeline is not set up in this workspace yet (migration hub_255).',
  zoom_not_configured: 'Zoom is not connected on this deployment (ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET).',
  no_rows: 'The participant report has no rows.',
  missing_join_time_header: 'The file has no Join Time column. Export the meeting participants report from Zoom.',
  missing_identity_header: 'The file has no email, name or registrant id column.',
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const problem = (code: string, extra: Record<string, unknown> = {}) =>
  NextResponse.json({ error: PROBLEMS[code] ?? code, problem: code, environment: serverProject(), ...extra }, { status: 409 })

export const POST = withStaff(async (req: NextRequest, ctx) => {
  const body = await req.json().catch(() => null)
  const orgId = requireOrg(ctx, body?.org_id)
  if (typeof orgId !== 'string') return orgId
  const action = body?.action as Action
  if (!ACTIONS.includes(action)) return bad('Unknown action.')
  const environment = serverProject()
  if (action === 'env') return NextResponse.json({ ok: true, environment })

  const settings = await loadCyySettings(ctx.db, orgId).catch(() => null)
  if (!settings) return problem('settings_missing')
  const meeting = settings.meeting_id

  const isWrite = action.endsWith('_write')
  if (isWrite) {
    const gate = writeGate(environment, body?.confirm)
    if (!gate.ok) return NextResponse.json({ error: gateText(gate.reason, environment), environment }, { status: 403 })
  }

  try {
    if (action === 'test') {
      if (!configured()) return problem('zoom_not_configured')
      const result = await connectionTest(meeting)
      console.info(`[zoom-intake] test org=${orgId} token=${result.token} report=${result.participant_report}`)
      return NextResponse.json({ ok: true, environment, meeting_id: meeting, result })
    }

    if (action === 'registrants_preview' || action === 'registrants_write') {
      if (!configured()) return problem('zoom_not_configured')
      const registrants = (await listRegistrants(meeting)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      const hash = sha(JSON.stringify(registrants))
      const plan = await planRegistrantSync(ctx.db, orgId, meeting, registrants)
      const view = { environment, meeting_id: meeting, hash, problem: plan.problem, problem_text: plan.problem ? PROBLEMS[plan.problem] ?? plan.problem : null,
        blocked_by: plan.blockedBy, summary: plan.summary, without_email: plan.withoutEmail }
      console.info(`[zoom-intake] ${action} org=${orgId} read=${plan.summary.registrantsRead} new=${plan.summary.newContacts} matched=${plan.summary.alreadyInHub} unchanged=${plan.summary.nothingToWrite} blocked=${plan.blockedBy.length} problem=${plan.problem ?? 'none'}`)
      const matched = plan.plans.map((p) => p.contactId).filter((x): x is string => !!x)
      if (action === 'registrants_preview') {
        // a new Zoom registrant has no phone, so only matched contacts can get a call task here
        const ct = plan.problem ? null : await planCallTasks(ctx.db, orgId, settings, matched)
        return NextResponse.json({ ok: true, ...view, call_tasks: ct ? { off: ct.off, would_create: ct.rows.length, blocked: ct.blocked, would_close: ct.close.length } : null })
      }
      if (body?.preview_hash !== hash) return bad('The Zoom registrant list changed since the preview. Preview it again, then write.', view)
      if (plan.problem) return NextResponse.json({ error: view.problem_text, ...view }, { status: 409 })
      if (plan.blockedBy.length) return NextResponse.json({ error: 'A campaign route listens on a tag or stage this sync writes, so writing would enroll people. Turn those routes off first.', ...view }, { status: 409 })
      const result = await writeRegistrantSync(ctx.db, plan)
      console.info(`[zoom-intake] registrants wrote org=${orgId} created=${result.contactsCreated} filled=${result.idsFilled} leads=${result.leadEvents} cards=${result.cardsPlaced} errors=${result.errors.length}`)
      const ct = await planCallTasks(ctx.db, orgId, settings, [...matched, ...result.createdIds])
      const tasks = await writeCallTasks(ctx.db, ct)
      console.info(`[zoom-intake] call tasks org=${orgId} created=${tasks.created} closed=${tasks.closed} off=${ct.off ? 'yes' : 'no'} errors=${tasks.errors.length}`)
      return NextResponse.json({ ok: true, ...view, result, call_tasks: { off: ct.off, created: tasks.created, closed: tasks.closed, errors: tasks.errors } })
    }

    // participants
    const source = body?.source === 'csv' ? 'csv' : 'zoom'
    let rows: PRow[] = [], skipped = 0, hashInput = ''
    let headers: Record<string, unknown> | null = null, skippedLines: Array<{ line: number; reason: string }> = []
    if (source === 'csv') {
      const csv = typeof body?.csv === 'string' ? body.csv : ''
      if (!csv.trim()) return bad('Choose the Zoom participant CSV first.')
      if (csv.length > MAX_CSV_CHARS) return bad('That file is too large for one import (5 MB).')
      const read = readParticipantCsv(csv, offsetOf(settings.start_at))
      headers = { unrecognised: read.headers.unrecognised, missing_required: read.headers.missingRequired, header_line: read.headers.headerLine }
      if (read.headers.missingRequired.includes('join_time')) return problem('missing_join_time_header', { headers })
      if (read.headers.missingRequired.length) return problem('missing_identity_header', { headers })
      rows = read.rows; skipped = read.skipped.length; skippedLines = read.skipped; hashInput = csv
    } else {
      if (!configured()) return problem('zoom_not_configured')
      const api = await participantReport(meeting)
      rows = fromApi(api); hashInput = JSON.stringify(api)
    }
    const hash = sha(hashInput)
    const plan = await planParticipantImport(ctx.db, orgId, settings, rows, skipped)
    const view = { environment, meeting_id: meeting, source, hash, headers, skipped: skippedLines, problem: plan.problem,
      problem_text: plan.problem ? PROBLEMS[plan.problem] ?? plan.problem : null, blocked_by: plan.blockedBy, summary: plan.summary,
      warnings: plan.warnings, report_end: plan.end, drawing_time: settings.drawing_time, unmatched: plan.unmatched }
    console.info(`[zoom-intake] ${action} org=${orgId} source=${source} rows=${plan.summary.participantsRead} people=${plan.summary.people} unmatched=${plan.summary.unmatched} attended=${plan.summary.attended} blocked=${plan.blockedBy.length} problem=${plan.problem ?? 'none'}`)
    // the people this write marks attended: the call-task step treats them as attended in the preview
    const attendedNow = plan.plans.filter((p) => p.attended && p.contactId).map((p) => p.contactId as string)
    if (action === 'participants_preview') {
      const ct = plan.problem ? null : await planCallTasks(ctx.db, orgId, settings, attendedNow, { attendedNow })
      return NextResponse.json({ ok: true, ...view, call_tasks: ct ? { off: ct.off, would_create: ct.rows.length, blocked: ct.blocked, would_close: ct.close.length } : null })
    }
    if (body?.preview_hash !== hash) return bad('This is not the report you previewed. Preview it again, then write.', view)
    if (plan.problem) return NextResponse.json({ error: view.problem_text, ...view }, { status: 409 })
    if (plan.blockedBy.length) return NextResponse.json({ error: 'A campaign route listens on giveaway_eligible or an attendance stage, so writing would enroll people. Turn those routes off first.', ...view }, { status: 409 })
    const result = await writeParticipantImport(ctx.db, orgId, plan)
    console.info(`[zoom-intake] participants wrote org=${orgId} attended=${result.attendedRows} upgraded=${result.upgraded} tags=${result.tagsAdded} cards=${result.cardsMoved} errors=${result.errors.length}`)
    const ct = await planCallTasks(ctx.db, orgId, settings, attendedNow)
    const tasks = await writeCallTasks(ctx.db, ct)
    console.info(`[zoom-intake] call tasks org=${orgId} created=${tasks.created} closed=${tasks.closed} off=${ct.off ? 'yes' : 'no'} errors=${tasks.errors.length}`)
    const eligible = await eligibleList(ctx.db, orgId, meeting)
    return NextResponse.json({ ok: true, ...view, result, call_tasks: { off: ct.off, created: tasks.created, closed: tasks.closed, errors: tasks.errors }, eligible })
  } catch (e) {
    const code = e instanceof ZoomError ? e.code : 'ERROR'
    console.error(`[zoom-intake] ${action} org=${orgId} failed: ${e instanceof ZoomError ? e.code : (e as Error).message}`)
    if (e instanceof ZoomError) return NextResponse.json({ error: `Zoom answered ${code}. Run Test Zoom connection.`, code, environment }, { status: 502 })
    return NextResponse.json({ error: isWrite ? 'The write stopped part way. Run it again: what is already written is skipped.' : 'The preview could not be built. Try again.', environment }, { status: 500 })
  }
})
