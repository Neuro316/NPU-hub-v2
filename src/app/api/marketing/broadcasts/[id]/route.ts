// /api/marketing/broadcasts/[id]   (staff to read, org admin to act)
// GET  ?org_id=: the broadcast, its message, batch progress and counters (counters are refreshed on every load).
// POST { org_id, action, ... } with action one of:
//   update     edit a draft (draft or dry_run; a completed dry run is marked stale)
//   prepare    snapshot the audience: the smart list minus the exclude list, one pending row per person
//   dry_run    start or repeat the dry run (batch 0); then call process until remaining is 0
//   start      dry_run to sending, only after a completed dry run
//   release    the next batch of batch_size people
//   process    one chunk (at most 25); returns remaining
//   pause      staff pause
//   resume     staff resume, recorded with who and when
//   test_send  one message to the allowlisted test contact (campaign_test_contacts), through the same gate
// Every send goes through public.gate_check and public.claim_send (src/lib/campaigns/broadcasts/run.ts).
import { NextResponse, type NextRequest } from 'next/server'
import { withStaff, requireOrg, isOrgAdmin, forbidden, bad } from '@/lib/api-guard'
import { resendProvider } from '@/lib/marketing/providers/resend'
import { sharedPacer } from '@/lib/campaigns/broadcasts/pacing'
import { getFlags } from '@/lib/marketing/flags'
import { supabaseBroadcastStore } from '@/lib/campaigns/broadcasts/supabase-store'
import { resolveLists, updateDraft } from '@/lib/campaigns/broadcasts/backing'
import {
  pause, prepare, processChunk, refreshCounters, releaseNextBatch, resume, startDryRun, startSending, testSend, type RunDeps,
} from '@/lib/campaigns/broadcasts/run'
import { summarize } from '@/lib/campaigns/broadcasts/rules'
import type { Broadcast } from '@/lib/campaigns/broadcasts/types'

// a process call works for up to TIME_BUDGET_MS (40 s, src/lib/campaigns/broadcasts/types.ts), so the route needs 60 s
export const maxDuration = 60
export const dynamic = 'force-dynamic'
export const fetchCache = 'force-no-store'

/** Plain words for each refusal the engine returns. */
const PROBLEMS: Record<string, string> = {
  not_editable: 'Only a draft can be changed.',
  no_backing_campaign: 'This broadcast has lost its backing campaign. Make a new one.',
  no_backing_step: 'This broadcast has lost its message. Make a new one.',
  not_prepared: 'Prepare the audience first.',
  changed_meanwhile: 'The broadcast changed meanwhile. Reload the page.',
  dry_run_not_complete: 'Run the dry run to the end before sending.',
  paused: 'The broadcast is paused. Read the reason, then resume it if it is safe.',
  not_sending: 'The broadcast is not sending.',
  not_paused: 'The broadcast is not paused.',
  previous_batch_unprocessed: 'The previous batch still has people waiting. Process it first.',
  nothing_to_release: 'Everyone has been released already.',
  not_found: 'That broadcast was not found.',
}
const say = (p: string) => PROBLEMS[p] ?? (p.startsWith('not_running_') ? 'The broadcast is not running.' : 'That could not be done. Try again.')

function deps(ctx: { db: any }): RunDeps | null {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || ''
  if (!appUrl) return null
  return { store: supabaseBroadcastStore(ctx.db), email: resendProvider, now: () => new Date(), appUrl, pacer: sharedPacer }
}

async function load(db: any, id: string, org: string): Promise<Broadcast | null> {
  const { data } = await db.from('hub_broadcasts').select('*').eq('id', id).eq('org_id', org).maybeSingle()
  return (data as Broadcast) ?? null
}

export const GET = withStaff<{ id: string }>(async (req: NextRequest, ctx, { id }) => {
  const org = requireOrg(ctx, new URL(req.url).searchParams.get('org_id'))
  if (typeof org !== 'string') return org
  const d = deps(ctx)
  if (!d) return NextResponse.json({ error: 'The app address is not set, so links cannot be built.' }, { status: 500 })
  let b = await load(ctx.db, id, org)
  if (!b) return bad('That broadcast was not found in this organization.')
  try {
    await refreshCounters(d, b.id)
    b = (await load(ctx.db, id, org))!
    const [step, rows, flags, { data: lists }] = await Promise.all([
      d.store.getStep(b), d.store.tally(b.id), getFlags(ctx.db, org),
      ctx.db.from('smart_lists').select('id, name').eq('org_id', org).is('archived_at', null).order('name'),
    ])
    const phase = b.status === 'dry_run' ? 'dry' : 'send'
    const t = summarize(rows, phase)
    return NextResponse.json({
      broadcast: b,
      message: step ? { subject: step.subject, body: step.body } : null,
      audience: rows.reduce((a, r) => a + r.n, 0),
      progress: { batches_released: phase === 'send' ? t.maxBatch : 0, unreleased: t.unreleased, waiting: t.openReleased, by_status: t.byStatus },
      lists: lists ?? [],
      gate_dry_run: !flags.gate_live_sends,
      can_edit: isOrgAdmin(ctx, org),
    })
  } catch (e) {
    console.error(`[broadcasts] read broadcast=${id}: ${(e as Error).message}`)
    return NextResponse.json({ error: 'The broadcast could not be loaded. Try again in a moment.' }, { status: 500 })
  }
})

export const POST = withStaff<{ id: string }>(async (req: NextRequest, ctx, { id }) => {
  const body = await req.json().catch(() => ({}))
  const org = requireOrg(ctx, body?.org_id)
  if (typeof org !== 'string') return org
  if (!isOrgAdmin(ctx, org)) return forbidden('Only an admin of this organization can change or send a broadcast.')
  const d = deps(ctx)
  if (!d) return NextResponse.json({ error: 'The app address is not set, so links cannot be built.' }, { status: 500 })
  const b = await load(ctx.db, id, org)
  if (!b) return bad('That broadcast was not found in this organization.')
  const reply = (r: { ok: boolean; problem?: string; [k: string]: unknown }) =>
    r.ok ? NextResponse.json(r) : NextResponse.json({ ...r, error: say(String(r.problem)) }, { status: 409 })

  try {
    switch (body?.action) {
      case 'update': {
        const r = await updateDraft(ctx.db, b, body)
        if (!r.ok) return r.status ? NextResponse.json({ error: r.message }, { status: r.status }) : bad(r.message)
        return NextResponse.json({ ok: true })
      }
      case 'prepare': {
        const lists = await resolveLists(ctx.db, b)
        if (!lists.ok) return bad(lists.message)
        return reply(await prepare(d, b, lists.members, lists.excluded))
      }
      case 'dry_run': return reply(await startDryRun(d, b))
      case 'start': return reply(await startSending(d, b))
      case 'release': return reply(await releaseNextBatch(d, b.id))
      case 'process': return reply(await processChunk(d, b.id))
      case 'pause': return reply(await pause(d, b, ctx.userId))
      case 'resume': return reply(await resume(d, b, ctx.userId))
      case 'test_send': {
        const { data: tests } = await ctx.db.from('campaign_test_contacts').select('email').eq('org_id', org)
        const emails = (tests ?? []).map((t: any) => String(t.email || '').toLowerCase()).filter(Boolean)
        if (!emails.length) return bad('Add a test contact to the allowlist first.')
        const { data: contacts } = await ctx.db.from('contacts').select('id').eq('org_id', org).is('merged_into_id', null)
          .in('email', emails).order('created_at', { ascending: true }).limit(1)
        if (!contacts?.[0]) return bad('No contact in this organization matches the test allowlist email.')
        return reply(await testSend(d, b, contacts[0].id))
      }
      default: return bad('Unknown action.')
    }
  } catch (e) {
    console.error(`[broadcasts] action=${String(body?.action)} broadcast=${id}: ${(e as Error).message}`)
    return NextResponse.json({ error: 'That could not be done. Nothing was sent twice; try again in a moment.' }, { status: 500 })
  }
})
