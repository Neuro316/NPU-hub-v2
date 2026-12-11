// src/lib/campaigns/broadcasts/run.ts
// The broadcast engine: prepare the audience, dry run, release batches, process chunks, pause on complaints,
// finish. Every message goes through the store's gate (public.gate_check) and claim (public.claim_send) in the
// order src/lib/marketing/engine.ts uses: gate, claim, store the rendered message, then the provider. Rendering is
// src/lib/marketing/render.ts renderStep; nothing here renders, gates or sends any other way.
//
// Safe to call twice at once and to re-run after a crash: a row that has a message_send_id is never worked again,
// claim_send's unique index lets one caller claim a message, and the row is stamped with that claim before any
// provider call. Never logs an address or a body: ids, statuses and codes.
import type { EmailProvider } from '@/lib/marketing/providers/types'
import { renderStep } from '@/lib/marketing/render'
import { senderProblem } from '@/lib/marketing/policy'
import { mintUnsubscribeToken } from '@/lib/marketing/tokens'
import { PLACEHOLDER, emailIdempotencyKey } from '@/lib/marketing/engine'
import { BOOKING_TOKEN, applyLinks } from '@/lib/marketing/links'
import {
  BOOKING_TAG_ANY, PROVIDER_RETRY_SECONDS, audienceFor, broadcastDedupeKey, complaintPause, countersFrom, dryRunCounts, phaseOf, providerRetryAt,
  releaseProblem, releaseSize, summarize,
} from './rules'
import type { Pacer } from './pacing'
import { CHUNK_SIZE, TIME_BUDGET_MS, type Broadcast, type BroadcastStore, type Gate, type Phase, type SendRow, type StepCopy } from './types'

export interface RunDeps {
  store: BroadcastStore
  email: EmailProvider
  now: () => Date
  appUrl: string
  /** Spaces provider calls (pacing.ts). The routes pass sharedPacer; with none, calls are not spaced. */
  pacer?: Pacer
}

export type Outcome = { ok: true; [k: string]: unknown } | { ok: false; problem: string; [k: string]: unknown }

const iso = (d: Date) => d.toISOString()

// ─── prepare: snapshot the audience once ─────────────────────────────────────────────────────────────────────────

/**
 * Inserts one pending row per audience contact. The caller resolves both lists with the existing smart-list
 * loader and members() (src/lib/marketing/smart-lists). A second prepare adds only people not already in it.
 * Allowed in draft or dry_run; new rows make a completed dry run stale, so the broadcast goes back to draft.
 */
export async function prepare(deps: RunDeps, b: Broadcast,
  members: Array<{ contact_id: string; email: string | null }>, excluded: Array<{ contact_id: string; email: string | null }>): Promise<Outcome> {
  if (b.status !== 'draft' && b.status !== 'dry_run') return { ok: false, problem: 'not_editable' }
  const ids = audienceFor(members, excluded)
  const added = await deps.store.insertPending(b.id, b.org_id, ids)
  if (added > 0 && b.status === 'dry_run') {
    await deps.store.patchBroadcast(b.id, { status: 'draft', dry_run_result: b.dry_run_result ? { ...b.dry_run_result, completed_at: null } : null }, ['dry_run'])
  }
  const t = summarize(await deps.store.tally(b.id), 'dry')
  return { ok: true, added, audience: t.total }
}

// ─── dry run ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** Starts (or repeats) a dry run: every row back to pending, then all of them released as batch 0. */
export async function startDryRun(deps: RunDeps, b: Broadcast): Promise<Outcome> {
  if (b.status !== 'draft' && b.status !== 'dry_run') return { ok: false, problem: 'not_editable' }
  if (!b.campaign_id) return { ok: false, problem: 'no_backing_campaign' }
  const before = summarize(await deps.store.tally(b.id), 'dry')
  if (before.total === 0) return { ok: false, problem: 'not_prepared' }
  const run = (b.dry_run_result?.run ?? 0) + 1
  const ok = await deps.store.patchBroadcast(b.id, { status: 'dry_run', dry_run_result: { run, started_at: iso(deps.now()), completed_at: null } }, [b.status])
  if (!ok) return { ok: false, problem: 'changed_meanwhile' }
  await deps.store.resetRows(b.id)
  const released = await deps.store.releaseRows(b.id, 0, before.total)
  return { ok: true, run, released }
}

// ─── links ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** Resolved once per chunk: {{discovery_booking_url}} from the org setting, as engine.ts resolves it. */
interface LinkSet { links: Record<string, string>; problem: string | null }

async function resolveLinks(deps: RunDeps, b: Broadcast, step: StepCopy): Promise<LinkSet> {
  if (!new RegExp(BOOKING_TAG_ANY.source).test(`${step.subject ?? ''}\n${step.body ?? ''}`)) return { links: {}, problem: null }
  const url = await deps.store.bookingUrl(b.org_id)
  return url ? { links: { [BOOKING_TOKEN]: url }, problem: null } : { links: {}, problem: 'booking_url_unset' }
}

// ─── one message ─────────────────────────────────────────────────────────────────────────────────────────────────

interface SendOneResult {
  outcome: string
  status: SendRow['status']
  sendId: string | null
  /** true only when this call claimed the message and stamped the caller's row with it */
  ours?: boolean
  retryAt?: string | null
  gate?: Gate
}

/**
 * Gate, claim, render, provider: the order engine.ts runOne uses. `forceDry` records an allowed message as a dry
 * run whatever mode the gate chose. `onClaimed` stamps the caller's row before anything else happens.
 * A provider failure that sent nothing and may be retried (rules.ts providerRetryAt) comes back as status deferred
 * with the failed message's id and retryAt; processChunk then lets the row go (store.deferRow).
 */
async function sendOne(deps: RunDeps, b: Broadcast, step: StepCopy, links: LinkSet, contactId: string, dedupeKey: string, forceDry: boolean,
  onClaimed: (sendId: string, status: SendRow['status']) => Promise<boolean>): Promise<SendOneResult> {
  const { store } = deps
  const now = deps.now()
  const g = await store.gate({ contactId, campaignId: b.campaign_id!, now })
  if (g.decision === 'defer') return { outcome: `defer_${g.reason}`, status: 'deferred', sendId: null, retryAt: g.retry_at ?? null, gate: g }
  if (g.decision === 'deny') return { outcome: `deny_${g.reason}`, status: 'denied', sendId: null, gate: g }

  const mode: 'live' | 'dry_run' = forceDry ? 'dry_run' : g.mode
  const who = g.contact_id ?? contactId
  // an earlier attempt whose outcome is unknown may have reached the person: never again
  const prior = await store.priorSends(who, dedupeKey)
  const unknown = prior.find((p) => p.skip_reason === 'outcome_unknown')
  if (unknown) {
    const stamped = await onClaimed(unknown.id, 'skipped')
    return { outcome: 'outcome_unknown_not_retried', status: 'skipped', sendId: unknown.id, ours: stamped, gate: g }
  }
  const sid = await store.claim({ contactId, dedupeKey, campaignId: b.campaign_id!, stepId: step.id, mode, to: g.to_address,
    consentEventId: g.consent_event_id, snapshot: { gate: g, broadcast_id: b.id, kind: 'broadcast' } })
  if (!sid) {
    // someone else holds this message: attach it, never send it again
    const held = await store.claimedSend(who, dedupeKey)
    if (held) await onClaimed(held.id, held.status as SendRow['status'])
    return { outcome: 'already_claimed', status: (held?.status as SendRow['status']) ?? 'skipped', sendId: held?.id ?? null, ours: false, gate: g }
  }
  const stamped = await onClaimed(sid, mode === 'live' ? 'sending' : 'dry_run')
  if (!stamped) {
    // the row was stamped by another caller between our read and our claim: release ours unsent
    await store.markSend(sid, { status: 'skipped', skip_reason: 'broadcast_row_taken' }, mode === 'live' ? 'sending' : 'dry_run')
    return { outcome: 'row_taken', status: 'skipped', sendId: null, gate: g }
  }

  let providerCalled = false
  try {
    const [contact, orgName] = await Promise.all([store.contact(who), store.orgName(b.org_id)])
    const token = mintUnsubscribeToken(sid)
    const unsubscribeUrl = token ? `${deps.appUrl.replace(/\/+$/, '')}/api/email/unsubscribe?t=${token}` : null
    const r = renderStep({ channel: 'email', kind: 'marketing', subject: applyLinks(step.subject ?? '', links.links) || null, body: applyLinks(step.body || '', links.links),
      contact: { first_name: contact?.first_name ?? '', last_name: contact?.last_name ?? '', email: contact?.email ?? '', phone: contact?.phone ?? '' } as any,
      orgName, unsubscribeUrl, assetUrl: null, previewText: b.preview_text ?? null })
    await store.storeRendered(sid, r.subject || null, r.html)
    // a booking link that did not resolve, or a booking tag left unfilled, is never sent with a blank link, live or
    // dry run (the way engine.ts records an unresolved link)
    const linkProblem = links.problem ?? (new RegExp(BOOKING_TAG_ANY.source).test(`${r.subject}\n${r.text}`) ? 'booking_tag_unfilled' : null)
    if (linkProblem) {
      await store.markSend(sid, { status: 'skipped', skip_reason: linkProblem })
      return { outcome: `skipped_${linkProblem}`, status: 'skipped', sendId: sid, ours: true, gate: g }
    }
    if (PLACEHOLDER.test(`${r.subject}\n${r.text}`)) {
      await store.markSend(sid, { status: 'skipped', skip_reason: 'unfilled_placeholder' })
      return { outcome: 'skipped_unfilled_placeholder', status: 'skipped', sendId: sid, ours: true, gate: g }
    }
    if (mode !== 'live') return { outcome: 'dry_run', status: 'dry_run', sendId: sid, ours: true, gate: g }

    // live: the provider gates engine.ts applies, then the one send
    const [flags, policy] = await Promise.all([store.flags(b.org_id), store.policy(b.org_id)])
    const problem = !flags.provider_email ? 'provider_email_off' : !policy ? 'policy_unreadable'
      : senderProblem(policy) ?? (!unsubscribeUrl ? 'unsubscribe_secret_missing' : null)
    if (problem) {
      await store.markSend(sid, { status: 'skipped', skip_reason: problem }, 'sending')
      return { outcome: `skipped_${problem}`, status: 'skipped', sendId: sid, ours: true, gate: g }
    }
    await deps.pacer?.wait()
    providerCalled = true
    const res = await deps.email.send({ orgId: b.org_id, sendId: sid, idempotencyKey: emailIdempotencyKey(who, dedupeKey), from: policy!.from_address,
      replyTo: policy!.reply_to, to: g.to_address!, subject: r.subject, html: r.html, text: r.text, unsubscribeUrl: unsubscribeUrl ?? undefined, kind: 'marketing' })
    if (res.ok) {
      await store.markSend(sid, { status: 'sent', provider: res.provider, external_message_id: res.externalId, sent_at: new Date().toISOString(), attempts: 1 }, 'sending')
      return { outcome: 'sent', status: 'sent', sendId: sid, ours: true, gate: g }
    }
    await store.markSend(sid, { status: 'failed', provider: res.provider, error_code: res.code, attempts: 1 }, 'sending')
    if (res.code === 'resend_429') deps.pacer?.rateLimited()
    // Nothing was accepted, so the claim is freed (message_sends_once covers only sending and sent) and the row waits
    // for retry_at with no message. The next attempt passes the gate again and claims a new message_sends row.
    const deferrable = prior.filter((p) => p.status === 'failed' && !!p.error_code && Object.prototype.hasOwnProperty.call(PROVIDER_RETRY_SECONDS, p.error_code)).length
    const retryAt = providerRetryAt(res.code, null, deferrable, deps.now())
    if (retryAt) return { outcome: `deferred_${res.code}`, status: 'deferred', sendId: sid, ours: true, retryAt, gate: g }
    return { outcome: `failed_${res.code}`, status: 'failed', sendId: sid, ours: true, gate: g }
  } catch (e) {
    // before the provider call nothing went out: the message is recorded failed and the row keeps its id, so it is
    // never sent again. After it, the row stays 'sending' and the engine's reaper records outcome_unknown.
    if (!providerCalled) await store.markSend(sid, { status: 'failed', error_code: 'broadcast_error' }, mode === 'live' ? 'sending' : undefined)
    throw e
  }
}

// ─── chunks ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface ChunkOptions {
  /** epoch ms the time budget counts from; one tick shares it across broadcasts. Default: this call's start. */
  startedAt?: number
  /** the cron tick passes 'send': it never works a dry run, and with that a broadcast nobody has started */
  requirePhase?: Phase
}

const budgetLeft = (deps: RunDeps, startedAt: number) => deps.now().getTime() - startedAt < TIME_BUDGET_MS

/**
 * Works at most CHUNK_SIZE due rows of one broadcast, then refreshes counters, checks complaints and finishing.
 * Stops starting new rows once TIME_BUDGET_MS has passed (budget_stopped); rows it did not reach stay released and
 * unclaimed, so the next call takes them, and none is worked twice.
 */
export async function processChunk(deps: RunDeps, broadcastId: string, opts: ChunkOptions = {}): Promise<Outcome> {
  const { store } = deps
  const startedAt = opts.startedAt ?? deps.now().getTime()
  const b = await store.getBroadcast(broadcastId)
  if (!b) return { ok: false, problem: 'not_found' }
  const phase = phaseOf(b.status)
  if (!phase) return { ok: false, problem: `not_running_${b.status}` }
  if (opts.requirePhase && phase !== opts.requirePhase) return { ok: false, problem: `not_running_${b.status}` }
  if (b.status === 'paused') return { ok: false, problem: 'paused', remaining: summarize(await store.tally(b.id), phase).openReleased }
  if (!b.campaign_id) return { ok: false, problem: 'no_backing_campaign' }
  const step = await store.getStep(b)
  if (!step) return { ok: false, problem: 'no_backing_step' }
  const run = b.dry_run_result?.run ?? 0
  const links = await resolveLinks(deps, b, step)

  const rows = await store.dueRows(b.id, phase, deps.now(), CHUNK_SIZE)
  const outcomes: Record<string, number> = {}
  let worked = 0, budgetStopped = false
  for (const row of rows) {
    if (!budgetLeft(deps, startedAt)) { budgetStopped = true; break }
    worked++
    if (row.message_send_id) continue
    const key = broadcastDedupeKey(b.id, phase, run, row.contact_id)
    try {
      const r = await sendOne(deps, b, step, links, row.contact_id, key, phase === 'dry',
        (sendId, status) => store.updateRow(row.id, { message_send_id: sendId, status, retry_at: null }, true))
      if (r.status === 'deferred' && r.sendId && r.ours && r.retryAt) {
        // a provider deferral: the row lets go of its failed message and waits for retry_at
        await store.deferRow(row.id, r.sendId, r.retryAt)
      } else if (r.status === 'denied' || r.status === 'deferred') {
        await store.updateRow(row.id, { status: r.status, retry_at: r.status === 'deferred' ? r.retryAt ?? null : null }, true)
      } else if (r.sendId && r.ours) {
        // only the caller that claimed the message records its outcome; a concurrent caller leaves the row alone
        await store.updateRow(row.id, { status: r.status }, false)
      }
      outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1
    } catch (e: any) {
      console.error(`[broadcasts] broadcast=${b.id} row=${row.id} threw ${e?.name ?? 'Error'}: ${String(e?.message ?? '').slice(0, 160)}`)
      outcomes.error = (outcomes.error ?? 0) + 1
    }
  }

  const after = await afterChunk(deps, b.id, phase)
  return { ok: true, processed: worked, outcomes, ...(budgetStopped ? { budget_stopped: true } : {}), ...after }
}

/** Counters, the complaint pause, and the end of a dry run or of sending. */
async function afterChunk(deps: RunDeps, broadcastId: string, phase: Phase): Promise<Record<string, unknown>> {
  const { store } = deps
  await store.syncSendingRows(broadcastId)
  const counters = await refreshCounters(deps, broadcastId)
  const b = await store.getBroadcast(broadcastId)
  if (!b) return {}
  const rows = await store.tally(broadcastId)
  const t = summarize(rows, phase)
  if (phase === 'send') {
    const paused = await pauseOnComplaints(deps, b, counters)
    if (paused) return { remaining: t.openReleased + t.unreleased, paused: true }
    if (t.openReleased === 0 && t.unreleased === 0 && b.status === 'sending') {
      await store.patchBroadcast(b.id, { status: 'sent' }, ['sending'])
      return { remaining: 0, finished: true }
    }
    return { remaining: t.openReleased + t.unreleased, released_remaining: t.openReleased }
  }
  if (t.openReleased === 0 && b.dry_run_result && !b.dry_run_result.completed_at) {
    const decisions = b.campaign_id ? await store.gateDecisions(b.campaign_id, b.dry_run_result.started_at) : []
    await store.patchBroadcast(b.id, { dry_run_result: { ...b.dry_run_result, completed_at: iso(deps.now()), counts: dryRunCounts(rows, decisions) } }, ['dry_run'])
    return { remaining: 0, dry_run_complete: true }
  }
  return { remaining: t.openReleased }
}

// ─── counters and the complaint pause ────────────────────────────────────────────────────────────────────────────

export async function refreshCounters(deps: RunDeps, broadcastId: string) {
  const { store } = deps
  const b = await store.getBroadcast(broadcastId)
  if (!b) return null
  const sends = await store.linkedSends(broadcastId)
  const live = sends.filter((s) => !s.dry_run)
  const [unsub, replied] = await Promise.all([
    store.unsubscribedSendIds(live.map((s) => s.id)),
    store.repliedSendIds(b.org_id, live),
  ])
  const c = countersFrom(sends, unsub, replied)
  await store.patchBroadcast(b.id, { ...c }, [b.status])
  return c
}

async function pauseOnComplaints(deps: RunDeps, b: Broadcast, c: { sent_count: number; complained: number } | null): Promise<boolean> {
  if (!c || b.status !== 'sending') return b.status === 'paused'
  const reason = complaintPause(b, c)
  if (!reason) return false
  await deps.store.patchBroadcast(b.id, { status: 'paused', paused_at: iso(deps.now()), pause_reason: reason }, ['sending'])
  return true
}

// ─── sending, batches, pause and resume ──────────────────────────────────────────────────────────────────────────

/** dry_run (completed) to sending. Every row goes back to pending and unreleased for the live batches. */
export async function startSending(deps: RunDeps, b: Broadcast): Promise<Outcome> {
  if (b.status !== 'dry_run' || !b.dry_run_result?.completed_at) return { ok: false, problem: 'dry_run_not_complete' }
  const ok = await deps.store.patchBroadcast(b.id, { status: 'sending' }, ['dry_run'])
  if (!ok) return { ok: false, problem: 'changed_meanwhile' }
  await deps.store.resetRows(b.id)
  return { ok: true }
}

/** Stamps the next batch_size pending rows with the next batch number, after the complaint check. */
export async function releaseNextBatch(deps: RunDeps, broadcastId: string): Promise<Outcome> {
  const { store } = deps
  const counters = await refreshCounters(deps, broadcastId)
  const b = await store.getBroadcast(broadcastId)
  if (!b) return { ok: false, problem: 'not_found' }
  if (b.status === 'paused') return { ok: false, problem: 'paused' }
  if (await pauseOnComplaints(deps, b, counters)) return { ok: false, problem: 'paused' }
  const t = summarize(await store.tally(b.id), 'send')
  const problem = releaseProblem(b, t)
  if (problem) return { ok: false, problem }
  const batch = t.maxBatch + 1
  const released = await store.releaseRows(b.id, batch, releaseSize(b, t))
  return { ok: true, batch, released }
}

export async function pause(deps: RunDeps, b: Broadcast, userId: string): Promise<Outcome> {
  const ok = await deps.store.patchBroadcast(b.id, { status: 'paused', paused_at: iso(deps.now()), pause_reason: `Paused by a staff member (${userId}).` }, ['sending'])
  return ok ? { ok: true } : { ok: false, problem: 'not_sending' }
}

/** paused to sending, recorded in resume_log. It pauses again only on a complaint this resume has not seen. */
export async function resume(deps: RunDeps, b: Broadcast, userId: string): Promise<Outcome> {
  if (b.status !== 'paused') return { ok: false, problem: 'not_paused' }
  const c = (await refreshCounters(deps, b.id)) ?? { complained: b.complained, sent_count: b.sent_count }
  const log = [...(Array.isArray(b.resume_log) ? b.resume_log : []), { at: iso(deps.now()), by: userId, complained: c.complained, sent_count: c.sent_count }]
  const ok = await deps.store.patchBroadcast(b.id, { status: 'sending', resume_log: log }, ['paused'])
  return ok ? { ok: true } : { ok: false, problem: 'changed_meanwhile' }
}

/**
 * One message to one allowlisted test contact through the same gate and claim. The caller checks the allowlist.
 * It never touches hub_broadcast_sends; with gate_live_sends off it is a dry run.
 */
export async function testSend(deps: RunDeps, b: Broadcast, contactId: string): Promise<Outcome> {
  if (!b.campaign_id) return { ok: false, problem: 'no_backing_campaign' }
  const step = await deps.store.getStep(b)
  if (!step) return { ok: false, problem: 'no_backing_step' }
  const key = `broadcast:${b.id}:test:${deps.now().getTime()}:contact:${contactId}`
  const r = await sendOne(deps, b, step, await resolveLinks(deps, b, step), contactId, key, false, async () => true)
  return { ok: true, outcome: r.outcome, status: r.status, send_id: r.sendId, mode: r.gate?.mode ?? null }
}

/**
 * The cron tick (src/app/api/cron/broadcasts): one chunk of every broadcast that is sending, within one shared time
 * budget. It never releases a batch and never starts a broadcast: it only works rows a staff member already released,
 * and deferred rows whose retry time has come. A paused broadcast, a dry run and a draft are not touched. The
 * complaint check runs after each chunk, as it does for the staff route.
 */
export async function processAllSending(deps: RunDeps): Promise<Record<string, Outcome>> {
  const out: Record<string, Outcome> = {}
  const startedAt = deps.now().getTime()
  for (const id of await deps.store.listBroadcastIds('sending')) {
    if (!budgetLeft(deps, startedAt)) { out[id] = { ok: false, problem: 'time_budget' }; continue }
    out[id] = await processChunk(deps, id, { startedAt, requirePhase: 'send' })
  }
  return out
}
