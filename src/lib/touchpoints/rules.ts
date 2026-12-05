// src/lib/touchpoints/rules.ts
// Touchpoint monitoring, Part 1 (Running List q35): the "waiting on us" situations, their thresholds, severity, the
// plain one-line "why", and the daily fix suggestion. Pure: no imports, so the harness
// (scripts/touchpoints/touchpoints-tamper.cjs) runs it directly. The thresholds live here and only here.

export const SITUATIONS = ['booking_link_not_booked', 'inbound_no_reply', 'text_no_reply', 'coursework_quiet', 'discovery_no_followup'] as const
export type SituationKind = (typeof SITUATIONS)[number]

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** How long someone waits before it is a situation. One place, no settings UI in Part 1. */
export const THRESHOLDS: Record<SituationKind, number> = {
  booking_link_not_booked: 48 * HOUR,
  // hub-ops inbox 004 (Shane 2026-12-04): emails at 4 hours, drafted through the Inbox
  inbound_no_reply: 4 * HOUR,
  // THE text clock (hub-ops inbox 004): the #np-follow-ups text alert reads it (text-alerts.ts TEXT_WAIT_MS). The
  // text_no_reply situation itself is retired: a waiting text is the alert's text_waiting_1h row, with its draft
  text_no_reply: HOUR,
  coursework_quiet: 7 * DAY,
  discovery_no_followup: 48 * HOUR,
}
/** Triggering records older than this are not looked at (keeps the first run from raising a month of history). */
export const LOOKBACK_DAYS = 14
/** New cards per run, at most; the rest are raised on the next run. */
export const MAX_NEW_PER_RUN = 25

/** The situation in plain words, for the card title "<Name>: <this>". */
export const PLAIN: Record<SituationKind, string> = {
  booking_link_not_booked: 'booking link shared, no call booked',
  inbound_no_reply: 'emailed us, no reply yet',
  text_no_reply: 'texted us, no reply yet',
  coursework_quiet: 'coursework has gone quiet',
  discovery_no_followup: 'no follow-up after the discovery call',
}

export type Severity = 'low' | 'medium' | 'high'
/** How long they have waited against the threshold: past it low, twice it medium, four times it high. */
export function severity(kind: SituationKind, waitedMs: number): Severity {
  const x = waitedMs / THRESHOLDS[kind]
  return x >= 4 ? 'high' : x >= 2 ? 'medium' : 'low'
}

export function waited(ms: number): string {
  if (ms < 48 * HOUR) { const h = Math.max(1, Math.floor(ms / HOUR)); return `${h} hour${h === 1 ? '' : 's'}` }
  const d = Math.floor(ms / DAY)
  return `${d} days`
}

/**
 * The one-line why. `mailbox` is the mailbox address ONLY when the viewer may see it (mailView 'full'); the board
 * card is seen by everyone, so it is always written without one.
 */
export function whyLine(kind: SituationKind, waitedMs: number, mailbox: string | null = null): string {
  const w = waited(waitedMs)
  switch (kind) {
    case 'booking_link_not_booked': return `Booking link shared ${w} ago, no call booked`
    case 'inbound_no_reply': return `Emailed ${mailbox ?? 'one of our mailboxes'} ${w} ago, no reply`
    case 'text_no_reply': return `Texted us ${w} ago, no reply`
    case 'coursework_quiet': return `No lessons or practice for ${w}`
    case 'discovery_no_followup': return `Discovery call held ${w} ago, no follow-up since`
  }
}

/** The note added when a situation clears on its own. */
export const CLEARED: Record<SituationKind, string> = {
  booking_link_not_booked: 'they booked a call',
  inbound_no_reply: 'we replied',
  text_no_reply: 'we texted back',
  coursework_quiet: 'they came back to the coursework',
  discovery_no_followup: 'we followed up',
}
export const NO_LONGER = 'no longer waiting (record withdrawn, contact excluded, or outside the window)'

export const key = (contactId: string, kind: SituationKind, triggerId: string) => `${contactId}:${kind}:${triggerId}`.slice(0, 200)

/** Pure: which of the found situations to raise. Never one whose key was raised before, and one open per contact and kind. */
export function toRaise<T extends { contactId: string; kind: SituationKind; key: string }>(found: T[], knownKeys: Set<string>, openPairs: Set<string>, max = MAX_NEW_PER_RUN): T[] {
  const out: T[] = []
  const pairs = new Set(openPairs)
  for (const s of found) {
    if (knownKeys.has(s.key)) continue
    const pair = `${s.contactId}:${s.kind}`
    if (pairs.has(pair)) continue
    pairs.add(pair)
    out.push(s)
    if (out.length >= max) break
  }
  return out
}

// ── the daily fix suggestion ──────────────────────────────────────────────────────────────────────────────────
/** Automation first: one fixed suggestion per situation. No AI in Part 1. */
export const SUGGESTION: Record<SituationKind, string> = {
  booking_link_not_booked: 'turn on the Discovery booked reminder campaign, so a shared link gets a nudge at 48 hours',
  inbound_no_reply: 'route admin@ to a shared inbox with a 24 hour reply rule',
  text_no_reply: 'turn on a missed-text auto reply that says when we will answer, and add unanswered texts to the morning brief',
  coursework_quiet: 'turn on the coursework re-engagement campaign at 5 days quiet, before it reaches 7',
  discovery_no_followup: 'turn on the post-discovery follow-up campaign that sends the recap and booking link the same day',
}
export const DIGEST_MIN = 3
export const DIGEST_HOUR_ET = 8

/** The New York calendar day and hour of a time. */
export function nyDayHour(now: number): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now))
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00'
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) }
}

/** The digest is due on the first run at or after 8 AM ET on a day it has not been claimed. */
export function digestDue(now: number, claimedDays: string[]): string | null {
  const { day, hour } = nyDayHour(now)
  if (hour < DIGEST_HOUR_ET) return null
  return claimedDays.includes(day) ? null : day
}

/** The message, or null when no situation reached 3 in the last 7 days. */
export function digestText(counts: Partial<Record<SituationKind, number>>): string | null {
  const hot = SITUATIONS.filter((k) => (counts[k] ?? 0) >= DIGEST_MIN)
  if (!hot.length) return null
  const lines = hot.map((k) => `- ${PLAIN[k]}: ${counts[k]} in the last 7 days. Suggested fix: ${SUGGESTION[k]}.`)
  return ['Touchpoints: people left waiting on us this week', ...lines, 'Each one is posted in #np-follow-ups with a link to the conversation and its drafted reply.'].join('\n')
}

// ── follow-up types, modes and campaign coverage (hub-ops inbox 004 and 005) ─────────────────────────────────────
/** The follow-up types a mode is read for: the text alert ('text') and the situations that still raise. */
export const FOLLOWUP_TYPES = ['text', 'inbound_no_reply', 'booking_link_not_booked', 'discovery_no_followup', 'coursework_quiet'] as const
export type FollowupType = (typeof FOLLOWUP_TYPES)[number]
/** 'review' (the Slack link flow, the default) and 'off' (hub-ops inbox 009: neither drafted nor posted) are honoured;
 *  'buttons' and 'auto' are reserved for later. */
export type FollowupMode = 'review' | 'off'
export const RESERVED_MODES = ['buttons', 'auto']
/** org_settings 'hub_followup_modes' (a JSON object of type to mode): 'off' turns a type off, every other type is
 *  'review'. Any other value, reserved or unknown, is noted in the run detail and treated as 'review'. The master pause
 *  stays org_settings 'hub_text_alerts' (text-alerts.ts). */
export function followupModes(raw: unknown): { modes: Record<FollowupType, FollowupMode>; ignored: string[] } {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  const modes = {} as Record<FollowupType, FollowupMode>
  const ignored: string[] = []
  for (const t of FOLLOWUP_TYPES) {
    const v = obj[t]
    modes[t] = v === 'off' ? 'off' : 'review'
    if (v !== undefined && v !== 'review' && v !== 'off') ignored.push(`${t}: '${String(v).slice(0, 20)}' is not honoured yet, so review`)
  }
  return { modes, ignored }
}

/** 005: a touchpoint follow-up is not drafted or posted while a funnel campaign covers the person for that situation:
 *  an ACTIVE, unfinished campaign_enrollments row in one of these funnel campaigns (by name, case and spacing aside).
 *  inbound_no_reply and the text alert are one-off replies: no campaign covers them. */
export const COVERED_BY: Partial<Record<SituationKind, string[]>> = {
  discovery_no_followup: ['Post-discovery follow-up', 'Discovery no-show'],
  coursework_quiet: ['Drop-off nudge'],
  booking_link_not_booked: ['Post-discovery follow-up'],
}
export const campaignKey = (name: unknown) => String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/** hub-ops inbox 009: the follow-up type a situation kind belongs to (the text alert's rows are 'text'). */
export function typeOf(kind: string): FollowupType | null {
  if (kind === 'text_waiting_1h') return 'text'
  return (FOLLOWUP_TYPES as readonly string[]).includes(kind) ? kind as FollowupType : null
}

/** hub-ops inbox 009, no backlog dump: a situation is posted only while its wait is inside this window, from the
 *  threshold to a short limit. Older ones are never posted as New. */
export const POST_WINDOW: Partial<Record<SituationKind, readonly [number, number]>> = {
  inbound_no_reply: [4 * HOUR, 3 * DAY],
  booking_link_not_booked: [48 * HOUR, 7 * DAY],
  discovery_no_followup: [48 * HOUR, 7 * DAY],
  coursework_quiet: [7 * DAY, 14 * DAY],
}

/** Pure: may this open situation be drafted and posted? Its type is not 'off', it was not raised under the old board
 *  cards (task_id set), and its wait is inside POST_WINDOW. The text alert's own rows follow only the off switch. */
export function followupEligible(row: { kind: string; task_id?: string | null; waiting_since: string }, now: number, modes: Record<FollowupType, FollowupMode>): boolean {
  const t = typeOf(row.kind)
  if (!t || modes[t] === 'off') return false
  if (t === 'text') return true
  if (row.task_id) return false
  const w = POST_WINDOW[row.kind as SituationKind]
  const waitedMs = now - Date.parse(row.waiting_since)
  return !!w && waitedMs >= w[0] && waitedMs <= w[1]
}
