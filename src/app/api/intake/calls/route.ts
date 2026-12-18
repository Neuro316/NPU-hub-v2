// src/app/api/intake/calls/route.ts
// POST /api/intake/calls  (STAFF ONLY: withStaff. Not public: the middleware sends an anonymous caller to /login.)
//
// Body: { org_id, action, task_id?, outcome? }
//   env      the Supabase project this server writes to (the screen's banner)
//   queue    the open Choose Your Year call tasks in queue order, and the events whose stage move a route kept back, and
//            the discovery calls Zoom could not mark held or missed (hub_booking_attendance exceptions; null when unreadable)
//   outcome  one staff outcome on one call task (src/lib/ads/call-tasks.ts outcomeEffects)
//   derive_preview  booked, held and enrolled derived from hub_booking_syncs and payments (planDerivation); writes nothing
//   derive_write    plans again, refuses when the plan differs from the preview (preview_hash), then writes (writeDerivation).
//                   writeGate: nonprod writes; production only with confirm === 'PRODUCTION'; an unknown project never.
// Call outcomes are normal staff work: no typed PRODUCTION word. An unknown Supabase project never writes.
// Logs carry the task id, the outcome and counts: never a name or a phone.
import { NextRequest, NextResponse } from 'next/server'
import { withStaff, type StaffContext, requireOrg, bad } from '@/lib/api-guard'
import { withRequestCampaign } from '@/lib/campaigns/run'
import { CALL_OUTCOMES, writeGate, gateText, type CallOutcome } from '@/lib/ads/contract'
import { serverProject } from '@/lib/ads/klaviyo-import'
import { loadCyySettings } from '@/lib/ads/zoom-import'
import { loadQueue, applyOutcome } from '@/lib/ads/call-tasks'
import { planDerivation, writeDerivation } from '@/lib/ads/booking-events'
import { loadAttendanceExceptions } from '@/lib/ads/call-attendance'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

const DERIVE_PROBLEMS: Record<string, string> = {
  pipeline_missing: 'The Choose Your Year Dec 15 pipeline is not set up in this workspace yet (migration hub_255).',
}

const ACTIONS = ['env', 'queue', 'outcome', 'derive_preview', 'derive_write'] as const
type Action = (typeof ACTIONS)[number]
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function handlePost(req: NextRequest, ctx: StaffContext): Promise<Response> {
  const body = await req.json().catch(() => null)
  const orgId = requireOrg(ctx, body?.org_id)
  if (typeof orgId !== 'string') return orgId
  const action = body?.action as Action
  if (!ACTIONS.includes(action)) return bad('Unknown action.')
  const environment = serverProject()
  if (action === 'env') return NextResponse.json({ ok: true, environment })

  try {
    if (action === 'queue') {
      const settings = await loadCyySettings(ctx.db, orgId).catch(() => null)
      const view = await loadQueue(ctx.db, orgId, settings)
      if (!view) return NextResponse.json({ error: 'The Choose Your Year Dec 15 pipeline is not set up in this workspace yet (migration hub_255).', environment }, { status: 409 })
      const attendance = await loadAttendanceExceptions(ctx.db, orgId).catch(() => null)
      return NextResponse.json({ ok: true, environment, ...view, attendance })
    }

    if (action === 'derive_preview' || action === 'derive_write') {
      if (action === 'derive_write') {
        const gate = writeGate(environment, body?.confirm)
        if (!gate.ok) return NextResponse.json({ error: gateText(gate.reason, environment), environment }, { status: 403 })
      }
      const d = await planDerivation(ctx.db, orgId)
      const s = d.summary
      const view = { environment, hash: d.hash, problem: d.problem, problem_text: d.problem ? DERIVE_PROBLEMS[d.problem] ?? d.problem : null, summary: s,
        settings: { discovery_appointment_types: d.settings.discoveryTypes, held_statuses: d.settings.heldStatuses } }
      console.info(`[derive] ${action} org=${orgId} bookings=${s.bookingsRead} matched=${s.matched} inside=${s.insideWindow} booked=${s.booked} held_real=${s.heldReal} held_inferred=${s.heldInferred} no_show=${s.noShowMarks} enrolled=${s.enrolled} cards=${s.cardsToMove} skipped=${s.movesSkipped} done=${s.alreadyDone} problem=${d.problem ?? 'none'}`)
      if (action === 'derive_preview') return NextResponse.json({ ok: true, ...view })
      if (body?.preview_hash !== d.hash) return bad('The bookings or purchases changed since the preview. Preview again, then write.', view)
      if (d.problem) return NextResponse.json({ error: view.problem_text, ...view }, { status: 409 })
      const result = await writeDerivation(ctx.db, orgId, d)
      console.info(`[derive] wrote org=${orgId} events=${result.events} patched=${result.patched} deleted=${result.deleted} tags=${result.tags} cards=${result.cards} errors=${result.errors.length}`)
      if (result.errors.length) return NextResponse.json({ error: 'Part of the write did not land. Run it again: what is already written is skipped.', ...view, result }, { status: 500 })
      return NextResponse.json({ ok: true, ...view, result })
    }

    if (environment.kind === 'unknown') {
      return NextResponse.json({ error: `This Hub is connected to an unknown project (${environment.ref || 'none'}). Nothing can be written.`, environment }, { status: 403 })
    }
    const taskId = String(body?.task_id ?? '')
    const outcome = body?.outcome as CallOutcome
    if (!UUID.test(taskId)) return bad('Choose a call task.')
    if (!(CALL_OUTCOMES as readonly string[]).includes(outcome)) return bad('Choose an outcome.')
    const r = await applyOutcome(ctx.db, orgId, taskId, outcome, ctx.userId)
    if ('problem' in r) return NextResponse.json({ error: r.problem === 'task_not_found' ? 'That call task is not in this workspace.' : 'The pipeline is not set up.', environment }, { status: 404 })
    console.info(`[calls] outcome org=${orgId} task=${taskId} outcome=${outcome} contacted=${r.contacted} done=${r.done} closed=${r.closed} moved=${r.moved ?? 'none'} skipped=${r.move_skipped ?? 'none'} errors=${r.errors.join(',') || 'none'}`)
    if (r.errors.length) return NextResponse.json({ error: 'Part of the outcome was not saved. Check the contact card before pressing it again.', environment, result: r }, { status: 500 })
    return NextResponse.json({ ok: true, environment, result: r })
  } catch (e) {
    console.error(`[calls] ${action} org=${orgId} failed: ${(e as Error).message}`)
    return NextResponse.json({ error: 'Something went wrong. Try again.', environment }, { status: 500 })
  }
}

// a request may name its campaign (`campaign`, a key); none is Dec 15, as before (hub_271)
export const POST = withStaff(async (req: NextRequest, ctx) => withRequestCampaign(ctx.db, req, () => handlePost(req, ctx)))
