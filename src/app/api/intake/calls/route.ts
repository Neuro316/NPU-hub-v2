// src/app/api/intake/calls/route.ts
// POST /api/intake/calls  (STAFF ONLY: withStaff. Not public: the middleware sends an anonymous caller to /login.)
//
// Body: { org_id, action, task_id?, outcome? }
//   env      the Supabase project this server writes to (the screen's banner)
//   queue    the open Choose Your Year call tasks in queue order, and the events whose stage move a route kept back
//   outcome  one staff outcome on one call task (src/lib/ads/call-tasks.ts outcomeEffects)
// Call outcomes are normal staff work: no typed PRODUCTION word. An unknown Supabase project never writes.
// Logs carry the task id, the outcome and counts: never a name or a phone.
import { NextRequest, NextResponse } from 'next/server'
import { withStaff, requireOrg, bad } from '@/lib/api-guard'
import { CALL_OUTCOMES, type CallOutcome } from '@/lib/ads/contract'
import { serverProject } from '@/lib/ads/klaviyo-import'
import { loadCyySettings } from '@/lib/ads/zoom-import'
import { loadQueue, applyOutcome } from '@/lib/ads/call-tasks'

export const dynamic = 'force-dynamic'

const ACTIONS = ['env', 'queue', 'outcome'] as const
type Action = (typeof ACTIONS)[number]
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const POST = withStaff(async (req: NextRequest, ctx) => {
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
      return NextResponse.json({ ok: true, environment, ...view })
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
})
