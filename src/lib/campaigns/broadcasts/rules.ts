// src/lib/campaigns/broadcasts/rules.ts
// Pure decisions for the broadcast engine: the audience, merge tags, dedupe keys, batches, the complaint pause and
// the counters. No I/O, so scripts/campaigns/broadcast-tamper.cjs pins every rule.
import type { Broadcast, Counters, DryRunCounts, LinkedSend, Phase, RowStatus, TallyRow } from './types'

/** The merge tags the renderer (src/lib/crm-server.ts resolveMergeTags) fills for a broadcast. No others. */
export const BROADCAST_MERGE_TAGS = ['first_name', 'last_name', 'email', 'phone', 'org_name', 'discovery_booking_url'] as const

/** {{discovery_booking_url}} in any spacing. Only the exact token is filled (links.ts applyLinks), so any other
 *  spelling would go out blank: the draft check refuses it and the send path skips a message that still has one. */
export const BOOKING_TAG_ANY = /\{\{\s*discovery_booking_url\s*\}\}/g

/** True when the copy writes the booking tag with spaces inside the braces. */
export function bookingTagSpaced(subject: string | null, body: string | null): boolean {
  const text = `${subject ?? ''}\n${body ?? ''}`
  return (text.match(BOOKING_TAG_ANY) ?? []).some((t) => t !== '{{discovery_booking_url}}')
}

/** Rule, Dec 2 2026: every booking link comes from the University; no LeadConnector links in anything. */
export function hasLeadConnectorLink(subject: string | null, body: string | null): boolean {
  return /leadconnectorhq\.com/i.test(`${subject ?? ''}\n${body ?? ''}`)
}

/** Tags in the copy that a broadcast cannot fill. The renderer would blank them, so they are refused instead. */
export function unsupportedTags(subject: string | null, body: string | null): string[] {
  const found = `${subject ?? ''}\n${body ?? ''}`.match(/\{\{\s*([^}]+?)\s*\}\}/g) ?? []
  const names = found.map((t) => t.replace(/[{}\s]/g, ''))
  return Array.from(new Set(names.filter((n) => !(BROADCAST_MERGE_TAGS as readonly string[]).includes(n))))
}

const normEmail = (e: string | null | undefined) => String(e ?? '').trim().toLowerCase()

/**
 * The audience: the list's members minus everyone in the exclude list, one row per person. Members come from
 * hub_contact_facts, which already returns only surviving contacts (merged_into_id is null), so a merged family is
 * one contact. Two live records with the same email are one inbox: the first by contact_id is kept. An excluded
 * person is matched by contact id and by email, so a second record of an excluded address is excluded too.
 */
export function audienceFor(
  members: Array<{ contact_id: string; email: string | null }>,
  excluded: Array<{ contact_id: string; email: string | null }>,
): string[] {
  const exIds = new Set(excluded.map((x) => x.contact_id))
  const exEmails = new Set(excluded.map((x) => normEmail(x.email)).filter(Boolean))
  const seenIds = new Set<string>()
  const seenEmails = new Set<string>()
  const out: string[] = []
  for (const m of [...members].sort((a, b) => (a.contact_id < b.contact_id ? -1 : a.contact_id > b.contact_id ? 1 : 0))) {
    const em = normEmail(m.email)
    if (exIds.has(m.contact_id) || (em && exEmails.has(em))) continue
    if (seenIds.has(m.contact_id) || (em && seenEmails.has(em))) continue
    seenIds.add(m.contact_id)
    if (em) seenEmails.add(em)
    out.push(m.contact_id)
  }
  return out
}

/**
 * Dedupe key for one message of a broadcast. Stable across retries and concurrent calls, so public.claim_send's
 * unique index lets exactly one caller claim it. The dry run has its own key per run (a repeated dry run after an
 * edit renders again), and never shares one with a real send.
 */
export function broadcastDedupeKey(broadcastId: string, phase: Phase, run: number, contactId: string): string {
  return phase === 'dry' ? `broadcast:${broadcastId}:dry${run}:contact:${contactId}` : `broadcast:${broadcastId}:send:contact:${contactId}`
}

/** The phase a broadcast's status works in. paused belongs to sending; it processes nothing (see run.ts). */
export function phaseOf(status: string): Phase | null {
  if (status === 'dry_run') return 'dry'
  if (status === 'sending' || status === 'paused') return 'send'
  return null
}

const OPEN: RowStatus[] = ['pending', 'deferred']

export interface Tally {
  total: number
  unreleased: number
  /** released rows not finished: pending, or deferred by quiet hours */
  openReleased: number
  maxBatch: number
  /** open rows in the highest released batch */
  openInLastBatch: number
  byStatus: Record<string, number>
}

export function summarize(rows: TallyRow[], phase: Phase): Tally {
  const t: Tally = { total: 0, unreleased: 0, openReleased: 0, maxBatch: 0, openInLastBatch: 0, byStatus: {} }
  const live = rows.filter((r) => (phase === 'dry' ? r.batch_number === 0 || r.batch_number === null : r.batch_number !== 0))
  for (const r of live) if (r.batch_number !== null && r.batch_number > t.maxBatch) t.maxBatch = r.batch_number
  for (const r of live) {
    t.total += r.n
    t.byStatus[r.status] = (t.byStatus[r.status] ?? 0) + r.n
    if (r.batch_number === null && r.status === 'pending') t.unreleased += r.n
    // in a dry run a quiet-hours deferral is a result, not unfinished work
    const open = phase === 'dry' ? r.status === 'pending' : OPEN.includes(r.status)
    if (r.batch_number !== null && open) {
      t.openReleased += r.n
      if (r.batch_number === t.maxBatch) t.openInLastBatch += r.n
    }
  }
  return t
}

/** Why the next batch cannot be released now, or null. The complaint check runs before this (run.ts). */
export function releaseProblem(b: Pick<Broadcast, 'status'>, t: Tally): string | null {
  if (b.status === 'paused') return 'paused'
  if (b.status !== 'sending') return 'not_sending'
  if (t.maxBatch > 0 && t.openInLastBatch > 0) return 'previous_batch_unprocessed'
  if (t.unreleased === 0) return 'nothing_to_release'
  return null
}

/** How many rows the next release stamps: never more than batch_size. */
export function releaseSize(b: Pick<Broadcast, 'batch_size'>, t: Tally): number {
  return Math.max(0, Math.min(b.batch_size, t.unreleased))
}

/** Counters for one broadcast, from its linked message_sends rows. Dry runs are never counted. */
export function countersFrom(sends: LinkedSend[], unsubscribedIds: string[], repliedIds: string[]): Counters {
  const live = sends.filter((s) => !s.dry_run && s.status !== 'dry_run')
  const unsub = new Set(unsubscribedIds)
  const replied = new Set(repliedIds)
  return {
    sent_count: live.filter((s) => !!s.sent_at).length,
    delivered: live.filter((s) => !!s.delivered_at).length,
    opened: live.filter((s) => !!s.opened_at).length,
    clicked: live.filter((s) => !!s.clicked_at).length,
    complained: live.filter((s) => !!s.complained_at).length,
    unsubscribed: live.filter((s) => unsub.has(s.id)).length,
    replied: live.filter((s) => replied.has(s.id)).length,
  }
}

/** The complaint count at the last staff resume; 0 before any. */
export function complainedAtLastResume(b: Pick<Broadcast, 'resume_log'>): number {
  const log = Array.isArray(b.resume_log) ? b.resume_log : []
  return log.length ? Number(log[log.length - 1].complained) || 0 : 0
}

/**
 * The complaint pause: the rate is above the threshold AND there is a complaint the last resume did not already
 * see. At 0.1 percent one complaint in the first 1,000 sends pauses. Returns the reason to record, or null.
 */
export function complaintPause(b: Pick<Broadcast, 'complaint_threshold' | 'resume_log'>, c: Pick<Counters, 'sent_count' | 'complained'>): string | null {
  if (c.sent_count <= 0) return null
  const rate = c.complained / c.sent_count
  if (!(rate > Number(b.complaint_threshold))) return null
  if (c.complained <= complainedAtLastResume(b)) return null
  return `Paused automatically: ${c.complained} complaint${c.complained === 1 ? '' : 's'} in ${c.sent_count} sent (${(rate * 100).toFixed(2)} percent), above the limit of ${(Number(b.complaint_threshold) * 100).toFixed(2)} percent.`
}

/** The dry run's result table: the audience, who would get it, who the gate denied and for which reason. */
export function dryRunCounts(rows: TallyRow[], decisions: Array<{ contact_id: string; decision: string; reason: string }>): DryRunCounts {
  const dry = rows.filter((r) => r.batch_number === 0)
  const n = (s: RowStatus) => dry.filter((r) => r.status === s).reduce((a, r) => a + r.n, 0)
  const denied: Record<string, number> = {}
  for (const d of decisions) if (d.decision === 'deny') denied[d.reason] = (denied[d.reason] ?? 0) + 1
  return {
    audience: dry.reduce((a, r) => a + r.n, 0),
    would_send: n('dry_run'),
    deferred: n('deferred'),
    skipped: n('skipped'),
    denied,
  }
}

/**
 * Provider failures after which nothing was sent and the same message may go again shortly, with the seconds to
 * wait: Resend's rate limit (429), and a network error before any answer. The retry is a new claim with the same
 * Idempotency-Key (engine.ts emailIdempotencyKey of the same contact and dedupe key), so if a network error hid an
 * accepted request, Resend does not send it again. Every other failure stays failed, as before.
 */
export const PROVIDER_RETRY_SECONDS: Readonly<Record<string, number>> = { resend_429: 20, resend_network: 60 }

/** After this many deferred attempts at one message, the next deferrable failure stays failed (no endless retry). */
export const MAX_PROVIDER_DEFERRALS = 5

/**
 * When a failed provider call should be retried: an ISO time, or null for a final failure. `priorDeferrable` counts
 * this person's earlier failed attempts at the same message with a deferrable code. An accepted message (one with an
 * external id) is never retried.
 */
export function providerRetryAt(code: string, externalId: string | null | undefined, priorDeferrable: number, now: Date): string | null {
  const seconds = Object.prototype.hasOwnProperty.call(PROVIDER_RETRY_SECONDS, code) ? PROVIDER_RETRY_SECONDS[code] : 0
  if (!seconds || externalId || priorDeferrable >= MAX_PROVIDER_DEFERRALS) return null
  return new Date(now.getTime() + seconds * 1000).toISOString()
}
