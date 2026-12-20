// src/app/api/intake/klaviyo/route.ts
// POST /api/intake/klaviyo  (STAFF ONLY: withStaff, roles super_admin, admin or team_member of the org)
//
// The Klaviyo list import for Choose Your Year Dec 15 (src/lib/ads/klaviyo-import.ts). Not public: the middleware
// sends an anonymous caller to /login, and withStaff answers 401 or 403 itself. Needs no middleware change.
//
// Body: { org_id, csv, mode: 'preview' | 'write', preview_hash? }
//   preview  reads and plans every row, writes nothing; answers the counts and a hash of the file
//   write    plans again from the same file on the server (the client's preview is never trusted) and writes it.
//            Requires preview_hash to equal the file's hash, so the file written is the file previewed. Refused
//            while an active campaign route listens on what the import writes (it would enroll someone).
//            ENVIRONMENT: the server derives its own Supabase project from NEXT_PUBLIC_SUPABASE_URL (the URL its
//            client uses) and asks writeGate: nonprod writes; production writes only with confirm === 'PRODUCTION'
//            typed on the screen; an unknown project never writes. Every answer carries `environment`.
// Never sends; enrolls only through an SMS marketing grant (cyy-sms-enroll.ts, inbox 023). Logs carry counts and codes only.
import { NextRequest, NextResponse } from 'next/server'
import { createHash } from 'node:crypto'
import { withStaff, type StaffContext, requireOrg, bad } from '@/lib/api-guard'
import { withRequestCampaign } from '@/lib/campaigns/run'
import { planImport, writeImport, writesNothing, serverProject, type ImportPlan } from '@/lib/ads/klaviyo-import'
import { writeGate, gateText } from '@/lib/ads/contract'
import { loadCyySettings } from '@/lib/ads/zoom-import'
import { planCallTasks, writeCallTasks, type CallTaskPlan } from '@/lib/ads/call-tasks'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

const MAX_CSV_CHARS = 5_000_000

const PROBLEMS: Record<string, string> = {
  missing_required_header: 'The file has no email column. Export the list from Klaviyo with the Email column.',
  pipeline_missing: 'The Choose Your Year Dec 15 pipeline is not set up in this workspace yet (migration hub_255).',
  tables_missing: 'The attribution tables are not set up yet (migration hub_255).',
  attribution_unreadable: 'The attribution table could not be read. Try again.',
  settings_malformed: 'The Choose Your Year settings (hub_cyy) are malformed, so nothing can be imported until they are fixed:',
}

/**
 * The call tasks this import would create: matched contacts by the full rule, which now needs a qualified lead (attended
 * and Q2 ready now or in the next few months). A contact this import creates has not attended, so it never gets one.
 */
function callView(c: CallTaskPlan) {
  return { off: c.off, would_create: c.rows.length, blocked: c.blocked, would_close: c.close.length }
}
const matchedIds = (plan: ImportPlan) => plan.plans.map((p) => p.contactId).filter((x): x is string => !!x)

function view(plan: ImportPlan, hash: string) {
  return {
    environment: serverProject(),
    hash,
    problem: plan.problem, problem_text: plan.problem ? [PROBLEMS[plan.problem] ?? plan.problem, plan.problemDetail].filter(Boolean).join(' ') : null,
    page_versions: (plan.settings?.versions ?? []).map((v) => ({ effective_at: v.effective_at, consent_version: v.consent_version ?? null, sms_kind: v.sms_kind })),
    extra_hook_codes: plan.settings?.extraHookCodes ?? [],
    blocked_by: plan.blockedBy,
    headers: { unrecognised: plan.read.headers.unrecognised, missing_required: plan.read.headers.missingRequired,
      missing_expected: plan.read.headers.missingExpected, ignored: plan.read.headers.ignored, has_email_state_column: plan.read.hasEmailStateColumn },
    summary: plan.summary,
    skipped: plan.read.skipped,
    // per line, no names, emails or answers
    rows: plan.plans.map((p) => ({ line: p.line, match: p.match, hook: p.hook, nothing: writesNothing(p),
      create: !!p.create, attribution: !!p.attribution, tags: p.tagsWritten.length, consent: p.consent.map((g) => `${g.channel}:${g.kind}`),
      consent_skipped: p.consentSkipped, lead_event: !!p.leadEvent, place: p.place, existing_client: p.existingClient })),
  }
}

async function handlePost(req: NextRequest, ctx: StaffContext): Promise<Response> {
  const body = await req.json().catch(() => null)
  const orgId = requireOrg(ctx, body?.org_id)
  if (typeof orgId !== 'string') return orgId
  const csv = typeof body?.csv === 'string' ? body.csv : ''
  if (!csv.trim()) return bad('Choose the Klaviyo CSV file first.')
  if (csv.length > MAX_CSV_CHARS) return bad('That file is too large for one import (5 MB).')
  const mode = body?.mode === 'write' ? 'write' : 'preview'
  const hash = createHash('sha256').update(csv).digest('hex')

  let plan: ImportPlan
  try {
    plan = await planImport(ctx.db, orgId, csv, new Date(), { ownRowsOnly: true })
  } catch (e) {
    console.error(`[klaviyo-import] plan org=${orgId} failed: ${(e as Error).message}`)
    return NextResponse.json({ error: 'The file could not be checked against the contacts. Try again.' }, { status: 500 })
  }
  console.info(`[klaviyo-import] ${mode} org=${orgId} rows=${plan.summary.rowsRead} new=${plan.summary.newContacts} matched=${plan.summary.matchedContacts} unchanged=${plan.summary.nothingToWrite} blocked=${plan.blockedBy.length} problem=${plan.problem ?? 'none'}`)
  if (mode === 'preview') {
    let call_tasks: ReturnType<typeof callView> | null = null
    if (!plan.problem) {
      try { call_tasks = callView(await planCallTasks(ctx.db, orgId, await loadCyySettings(ctx.db, orgId).catch(() => null), matchedIds(plan))) }
      catch (e) { console.error(`[klaviyo-import] call tasks preview org=${orgId} failed: ${(e as Error).message}`) }
    }
    return NextResponse.json({ ok: true, mode, ...view(plan, hash), call_tasks })
  }

  if (body?.preview_hash !== hash) return bad('This is not the file you previewed. Preview it again, then import.')
  const project = serverProject()
  const gate = writeGate(project, body?.confirm)
  if (!gate.ok) return NextResponse.json({ error: gateText(gate.reason, project), environment: project }, { status: 403 })
  if (plan.problem) { const v = view(plan, hash); return NextResponse.json({ error: v.problem_text, ...v }, { status: 409 }) }
  if (plan.blockedBy.length) {
    return NextResponse.json({ error: 'A campaign route listens on a tag or stage this import writes, so importing would enroll people. Turn those routes off first.',
      ...view(plan, hash) }, { status: 409 })
  }
  try {
    const result = await writeImport(ctx.db, orgId, plan, ctx.userId)
    console.info(`[klaviyo-import] wrote org=${orgId} created=${result.contactsCreated} attribution=${result.attributionRows} consent=${result.consentGrants} leads=${result.leadEvents} cards=${result.cardsPlaced} unchanged=${result.rowsUnchanged} errors=${result.errors.length}`)
    // one more "write only what is missing" step: the call tasks (off while hub_cyy.call_assignee_email is unset)
    const ct = await planCallTasks(ctx.db, orgId, await loadCyySettings(ctx.db, orgId).catch(() => null), [...matchedIds(plan), ...result.createdIds])
    const tasks = await writeCallTasks(ctx.db, ct)
    console.info(`[klaviyo-import] call tasks org=${orgId} created=${tasks.created} closed=${tasks.closed} off=${ct.off ? 'yes' : 'no'} errors=${tasks.errors.length}`)
    const nothing = plan.plans.every(writesNothing) && !tasks.created && !tasks.closed
    return NextResponse.json({ ok: true, mode, nothing_written: nothing, result, call_tasks: { off: ct.off, created: tasks.created, closed: tasks.closed, errors: tasks.errors }, ...view(plan, hash) })
  } catch (e) {
    console.error(`[klaviyo-import] write org=${orgId} failed: ${(e as Error).message}`)
    return NextResponse.json({ error: 'The import stopped part way. Run the same file again: rows already written are skipped.' }, { status: 500 })
  }
}

// a request may name its campaign (`campaign`, a key); none is Dec 15, as before (hub_271)
export const POST = withStaff(async (req: NextRequest, ctx) => withRequestCampaign(ctx.db, req, () => handlePost(req, ctx)))
