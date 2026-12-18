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
//   participants_preview also answers, for each unmatched participant, the suggested registrant(s) by rule, and the
//                          campaign's registrants for the staff search (zoom-match.ts). An optional `chat` (Zoom's saved
//                          chat text) adds "email from chat" suggestions; it is read in memory only, never saved, never
//                          logged, never returned.
//   participants_confirm   { key, contact_id, rule }: one staff Confirm. The same report again (preview_hash must match),
//                          the import's own plan for that person with the confirmed participant's joins, written by the
//                          import's own writer (writeParticipantImport); the confirm entry (who, when, rule, what it
//                          wrote) goes in the attended row's metadata.confirms. The same pair again writes nothing.
//   participants_undo      { key, contact_id }: removes exactly what that confirm wrote (zoom-match.ts planUndo).
//   eligible               the giveaway eligible list now, with how many were left out by rule. Reads only.
// SALES NEW LEAD (inbox 025): participants_write and participants_confirm place each qualified attendee in the Sales
// Pipeline at New Lead, forward only, with the marker tag, in the same write (zoom-import.ts). A route on New Lead or the
// marker tag holds that step only (sales.held_by). The call-task step below is unchanged: hub_cyy.call_assignee_email is
// empty, so it creates no task. Notetaker bots are left out of every count and listed by display name (inbox 026).
// NEVER matches automatically: a suggestion is written only by participants_confirm. Nothing here draws a winner.
// A nonprod server accepts meeting_id in the body (digits) to test on a past meeting; production always uses hub_cyy.
// The meeting id is always hub_cyy.meeting_id, read at run time.
// ENVIRONMENT: every write re-derives the project on the server (serverProject) and asks writeGate: nonprod writes;
// production only with confirm === 'PRODUCTION' typed on the screen; an unknown project never.
// Never sends, never enrolls, never records consent. Logs carry counts and codes only.
import { NextRequest, NextResponse } from 'next/server'
import { createHash } from 'node:crypto'
import { withStaff, type StaffContext, requireOrg, bad } from '@/lib/api-guard'
import { withRequestCampaign } from '@/lib/campaigns/run'
import { writeGate, gateText } from '@/lib/ads/contract'
import { serverProject } from '@/lib/ads/klaviyo-import'
import { listRegistrants, participantReport, connectionTest, configured, ZoomError } from '@/lib/ads/zoom'
import {
  loadCyySettings, planRegistrantSync, writeRegistrantSync, planParticipantImport, writeParticipantImport, readParticipantCsv,
  fromApi, offsetOf, eligibleList, participantKey, attendedRows, cardAndTags, writeUndo, type PRow,
} from '@/lib/ads/zoom-import'
import {
  parseChat, chatEmails, chatSuggestions, suggestionsFor, planConfirm, planUndo, confirmsOf, CONFIRM_RULES, type ConfirmRule, type Suggestion,
} from '@/lib/ads/zoom-match'
import { planCallTasks, writeCallTasks } from '@/lib/ads/call-tasks'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

const MAX_CSV_CHARS = 5_000_000
const MAX_CHAT_CHARS = 2_000_000
const ACTIONS = ['env', 'test', 'registrants_preview', 'registrants_write', 'participants_preview', 'participants_write',
  'participants_confirm', 'participants_undo', 'eligible'] as const
const WRITES: readonly string[] = ['registrants_write', 'participants_write', 'participants_confirm', 'participants_undo']
type Action = (typeof ACTIONS)[number]

const PROBLEMS: Record<string, string> = {
  settings_missing: 'The Choose Your Year settings (hub_cyy) have no meeting id in this workspace.',
  pipeline_missing: 'The Choose Your Year Dec 15 pipeline is not set up in this workspace yet (migration hub_255).',
  zoom_not_configured: 'Zoom is not connected on this deployment (ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET).',
  no_rows: 'The participant report has no rows.',
  missing_join_time_header: 'The file has no Join Time column. Export the meeting participants report from Zoom.',
  missing_identity_header: 'The file has no email, name or registrant id column.',
  sales_pipeline_missing: 'The Sales Pipeline (legacy key default) is not in this workspace, so nobody is placed at New Lead. The rest of the write goes on.',
  sales_stage_missing: 'The Sales Pipeline has no New Lead stage, so nobody is placed there. The rest of the write goes on.',
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const problem = (code: string, extra: Record<string, unknown> = {}) =>
  NextResponse.json({ error: PROBLEMS[code] ?? code, problem: code, environment: serverProject(), ...extra }, { status: 409 })

async function handlePost(req: NextRequest, ctx: StaffContext): Promise<Response> {
  const body = await req.json().catch(() => null)
  const orgId = requireOrg(ctx, body?.org_id)
  if (typeof orgId !== 'string') return orgId
  const action = body?.action as Action
  if (!ACTIONS.includes(action)) return bad('Unknown action.')
  const environment = serverProject()
  if (action === 'env') return NextResponse.json({ ok: true, environment })

  const settings = await loadCyySettings(ctx.db, orgId).catch(() => null)
  if (!settings) return problem('settings_missing')
  // testing on a past meeting: nonprod only, and only for the attendance actions (never the registrant sync)
  const asked = typeof body?.meeting_id === 'string' && (action.startsWith('participants_') || action === 'eligible') ? body.meeting_id.trim() : ''
  if (asked && (environment.kind !== 'nonprod' || !/^\d{9,12}$/.test(asked))) return bad('A meeting id other than hub_cyy.meeting_id is accepted on nonprod only (digits).')
  const meeting = asked || settings.meeting_id
  const runSettings = { ...settings, meeting_id: meeting }

  const isWrite = WRITES.includes(action)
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

    if (action === 'eligible') {
      const list = await eligibleList(ctx.db, orgId, meeting, settings)
      console.info(`[zoom-intake] eligible org=${orgId} rows=${list.rows.length} left_out=${list.leftOut.staff_or_test + list.leftOut.giveaway_excluded}`)
      return NextResponse.json({ ok: true, environment, meeting_id: meeting, eligible: list.rows, left_out: list.leftOut })
    }

    if (action === 'participants_undo') {
      const key = String(body?.key ?? ''), contactId = String(body?.contact_id ?? '')
      if (!key || !contactId) return bad('Choose the confirmed pair to undo.')
      const row = (await attendedRows(ctx.db, orgId, meeting)).find((r) => r.contact_id === contactId && confirmsOf(r.metadata).some((c) => c.key === key))
      if (!row) return NextResponse.json({ error: 'That pair is not confirmed, so there is nothing to undo.', environment }, { status: 409 })
      const u = planUndo(row, key, await cardAndTags(ctx.db, orgId, contactId))
      if (u.outcome === 'not_last') return NextResponse.json({ error: 'A later confirm on this person must be undone first.', environment }, { status: 409 })
      const result = await writeUndo(ctx.db, orgId, contactId, u)
      console.info(`[zoom-intake] undo org=${orgId} deleted=${result.deleted} restored=${result.restored} tags=${result.tagsRemoved} card=${result.cardMoved ? 'moved' : u.cardLeft ? 'left' : 'unchanged'} sales=${result.salesRemoved ? 'removed' : u.salesLeft ? 'left' : 'unchanged'} errors=${result.errors.length}`)
      return NextResponse.json({ ok: true, environment, outcome: 'undone', result, card_left: u.cardLeft, sales_left: u.salesLeft })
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

    if (action === 'participants_confirm') {
      const key = String(body?.key ?? ''), contactId = String(body?.contact_id ?? ''), rule = String(body?.rule ?? '')
      if (!key || !contactId || !CONFIRM_RULES.includes(rule)) return bad('Choose a participant and a registrant.')
      if (body?.preview_hash !== hash) return bad('This is not the report you previewed. Preview it again, then confirm.')
      if (!rows.some((r) => participantKey(r) === key)) return bad('That participant is not in this report. Preview it again.')
      const base = await planParticipantImport(ctx.db, orgId, runSettings, rows, skipped)
      if (base.problem) return NextResponse.json({ error: PROBLEMS[base.problem] ?? base.problem, environment }, { status: 409 })
      if (base.blockedBy.length) return NextResponse.json({ error: 'A campaign route listens on giveaway_eligible or an attendance stage, so writing would enroll people. Turn those routes off first.', environment, blocked_by: base.blockedBy }, { status: 409 })
      if (!base.registrants.some((r) => r.id === contactId)) return bad('That person is not a registrant of this campaign.')
      const owner = Array.from(base.stored.entries()).find(([, st]) => confirmsOf(st.metadata).some((c) => c.key === key))?.[0]
      if (owner && owner !== contactId) return NextResponse.json({ error: 'This participant is already confirmed as someone else. Undo that first.', environment }, { status: 409 })
      if (!owner && !base.unmatched.some((u) => u.key === key)) return bad('That participant is already matched by the import.')
      const plan = await planParticipantImport(ctx.db, orgId, runSettings, rows, skipped, { confirm: { key, contactId } })
      const person = plan.plans.find((x) => x.contactId === contactId)
      if (!person) return bad('That participant is not in this report. Preview it again.')
      const c = planConfirm(person, plan.stored.get(contactId) ?? null, { key, by: ctx.userId, at: new Date().toISOString(), rule: rule as ConfirmRule })
      if (!c.plan) {
        console.info(`[zoom-intake] confirm org=${orgId} outcome=${c.outcome}`)
        return NextResponse.json({ ok: true, environment, outcome: c.outcome })
      }
      const result = await writeParticipantImport(ctx.db, orgId, { ...plan, plans: [c.plan] })
      console.info(`[zoom-intake] confirm org=${orgId} rule=${rule} attended=${result.attendedRows} upgraded=${result.upgraded} tags=${result.tagsAdded} cards=${result.cardsMoved} sales=${result.salesPlaced} sales_held=${plan.salesHeldBy.length} errors=${result.errors.length}`)
      return NextResponse.json({ ok: true, environment, outcome: 'confirmed', result, sales_held_by: plan.salesHeldBy, sales_problem: plan.salesProblem })
    }

    const plan = await planParticipantImport(ctx.db, orgId, runSettings, rows, skipped)
    const chatText = typeof body?.chat === 'string' ? body.chat.slice(0, MAX_CHAT_CHARS) : ''
    const fromChat = chatText ? chatSuggestions(chatEmails(parseChat(chatText)), plan.unmatched, plan.registrants) : new Map<string, Suggestion>()
    const suggestions = suggestionsFor(plan.unmatched, plan.registrants, new Set(plan.plans.map((x) => x.contactId)), fromChat)
    const nameOf = new Map(plan.registrants.map((r) => [r.id, [r.first_name, r.last_name].map((x) => String(x ?? '').trim()).filter((x) => x && x !== 'Unknown').join(' ')]))
    const confirmed = Array.from(plan.stored.entries()).flatMap(([cid, st]) => confirmsOf(st.metadata)
      .map((c) => ({ key: c.key, contact_id: cid, name: nameOf.get(cid) ?? '', rule: c.rule, at: c.at })))
    const listNow = await eligibleList(ctx.db, orgId, meeting, settings)
    const view = { environment, meeting_id: meeting, source, hash, headers, skipped: skippedLines, problem: plan.problem,
      problem_text: plan.problem ? PROBLEMS[plan.problem] ?? plan.problem : null, blocked_by: plan.blockedBy, summary: plan.summary,
      warnings: plan.warnings, report_end: plan.end, drawing_time: settings.drawing_time, unmatched: plan.unmatched,
      suggestions, confirmed, chat_used: !!chatText, eligible_now: listNow.rows.length, notetakers: plan.notetakers,
      sales: { problem: plan.salesProblem, problem_text: plan.salesProblem ? PROBLEMS[plan.salesProblem] : null, held_by: plan.salesHeldBy,
        to_place: plan.summary.salesToPlace, held: plan.summary.salesHeld },
      registrants: plan.registrants.map((r) => ({ id: r.id, name: nameOf.get(r.id) ?? '', email: r.email })) }
    console.info(`[zoom-intake] ${action} org=${orgId} source=${source} rows=${plan.summary.participantsRead} people=${plan.summary.people} unmatched=${plan.summary.unmatched} notetakers=${plan.summary.notetakers} suggested=${Object.keys(suggestions).length} attended=${plan.summary.attended} sales=${plan.summary.salesToPlace} sales_held=${plan.summary.salesHeld} blocked=${plan.blockedBy.length} problem=${plan.problem ?? 'none'}`)
    // the people this write marks attended: the call-task step treats them as attended in the preview
    const attendedNow = plan.plans.filter((p) => p.attended && p.contactId).map((p) => p.contactId as string)
    if (action === 'participants_preview') {
      const ct = plan.problem ? null : await planCallTasks(ctx.db, orgId, runSettings, attendedNow, { attendedNow })
      return NextResponse.json({ ok: true, ...view, call_tasks: ct ? { off: ct.off, would_create: ct.rows.length, blocked: ct.blocked, would_close: ct.close.length } : null })
    }
    if (body?.preview_hash !== hash) return bad('This is not the report you previewed. Preview it again, then write.', view)
    if (plan.problem) return NextResponse.json({ error: view.problem_text, ...view }, { status: 409 })
    if (plan.blockedBy.length) return NextResponse.json({ error: 'A campaign route listens on giveaway_eligible or an attendance stage, so writing would enroll people. Turn those routes off first.', ...view }, { status: 409 })
    const result = await writeParticipantImport(ctx.db, orgId, plan)
    console.info(`[zoom-intake] participants wrote org=${orgId} attended=${result.attendedRows} upgraded=${result.upgraded} tags=${result.tagsAdded} cards=${result.cardsMoved} sales=${result.salesPlaced} errors=${result.errors.length}`)
    const ct = await planCallTasks(ctx.db, orgId, runSettings, attendedNow)
    const tasks = await writeCallTasks(ctx.db, ct)
    console.info(`[zoom-intake] call tasks org=${orgId} created=${tasks.created} closed=${tasks.closed} off=${ct.off ? 'yes' : 'no'} errors=${tasks.errors.length}`)
    const list = await eligibleList(ctx.db, orgId, meeting, settings)
    return NextResponse.json({ ok: true, ...view, result, call_tasks: { off: ct.off, created: tasks.created, closed: tasks.closed, errors: tasks.errors }, eligible: list.rows, left_out: list.leftOut })
  } catch (e) {
    const code = e instanceof ZoomError ? e.code : 'ERROR'
    console.error(`[zoom-intake] ${action} org=${orgId} failed: ${e instanceof ZoomError ? e.code : (e as Error).message}`)
    if (e instanceof ZoomError) return NextResponse.json({ error: `Zoom answered ${code}. Run Test Zoom connection.`, code, environment }, { status: 502 })
    return NextResponse.json({ error: isWrite ? 'The write stopped part way. Run it again: what is already written is skipped.' : 'The preview could not be built. Try again.', environment }, { status: 500 })
  }
}

// a request may name its campaign (`campaign`, a key); none is Dec 15, as before (hub_271)
export const POST = withStaff(async (req: NextRequest, ctx) => withRequestCampaign(ctx.db, req, () => handlePost(req, ctx)))
