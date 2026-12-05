// src/lib/ads/broadcasts.ts
// The Broadcasts section of the Ads page (hub-analytics inbox 006, ruling in hub-analytics-chat-inbox 007): one row per
// hub_broadcasts row, every number computed from hub_broadcast_sends and the message_sends rows they link, never from
// the counter columns on hub_broadcasts. PURE: no I/O; the route reads the rows and passes them in.
//
// What is real, from the repo (Dec 4 2026):
//   sent_at        set by the engine when Resend accepts the message
//   delivered_at, bounced_at, complained_at, opened_at, clicked_at
//                  stamped by POST /api/webhooks/resend from Resend's events. Resend sends email.opened and
//                  email.clicked only when open and click tracking are on for the sending domain in Resend itself; no
//                  file in this repo turns them on. So opens and clicks read "not tracked" until a message of the
//                  broadcast carries a stamp, and are never shown as 0 before that.
//   consent_events a revoke carries basis: 'bounce' and 'complaint' come from the webhook, so they are told apart from
//                  a person's own unsubscribe and left out of Unsubscribed (they have their own columns).
//   the hook       hub_broadcasts stores no hook or UTM key. Each broadcast's sign-up link carries utm_content in its
//                  body (the five Dec 9 hook-test groups carry email_dec9_h0, h1, h5, h6 and h7); BROADCAST_HOOKS ties a
//                  broadcast to its key by name. A stored key would be better; the table is Hub Campaigns'.
import { ratio, complaintAlert } from '@/lib/ads/roi'

/** Unsubscribes and discovery calls are credited for this many days after a contact's send. */
export const BROADCAST_WINDOW_DAYS = 14
const DAY_MS = 86_400_000
/** The newest broadcasts listed. */
export const BROADCAST_LIMIT = 50
/** external_id prefix of a booked row derived from the University booking (Ingest contract v5 section 13). */
export const BOOKING_PREFIX = 'booking:'

/**
 * The hook key (contact_attribution.utm_content) a broadcast's sign-up link carries, by broadcast name. A later
 * broadcast is one more entry. Dec 9 is five broadcasts, one per hook, each to a random fifth of the list (Cameron,
 * Dec 4 2:14 PM ET; hub-analytics inbox 008).
 */
export const BROADCAST_HOOKS: readonly { name: string; hook: string }[] = [
  { name: 'CYY Dec 9 H0', hook: 'email_dec9_h0' },
  { name: 'CYY Dec 9 H1', hook: 'email_dec9_h1' },
  { name: 'CYY Dec 9 H4', hook: 'email_dec9_h4' },
  { name: 'CYY Dec 9 H5', hook: 'email_dec9_h5' },
  { name: 'CYY Dec 9 H6', hook: 'email_dec9_h6' },
  // H7 replaced H4 in the Dec 9 email (Dec 5 2026); the H4 entry stays while nonprod still has an H4 broadcast
  { name: 'CYY Dec 9 H7', hook: 'email_dec9_h7' },
  // kept for nonprod, which still holds the "Sensorium, Dec 9 (nonprod test send)" broadcast; production has no
  // broadcast of this name any more, so the entry changes nothing there
  { name: 'Sensorium, Dec 9', hook: 'sensorium_dec9' },
]

/**
 * A name matches an entry when, compared without regard to case and with outer spaces trimmed, it equals the entry or
 * starts with the entry followed by a character that is not a letter or a digit. So "CYY Dec 9 H1 (nonprod)" is H1
 * and "CYY Dec 9 H10" is nothing. When more than one entry matches, the longest wins.
 */
export function hookFor(name: string | null | undefined): string | null {
  const n = String(name ?? '').trim().toLowerCase()
  let best: { len: number; hook: string } | null = null
  for (const h of BROADCAST_HOOKS) {
    const e = h.name.trim().toLowerCase()
    if (!e) continue
    const hit = n === e || (n.startsWith(e) && /[^a-z0-9]/.test(n.charAt(e.length)))
    if (hit && (!best || e.length > best.len)) best = { len: e.length, hook: h.hook }
  }
  return best ? best.hook : null
}

export interface BBroadcast {
  id: string; name: string; kind: string; status: string
  complaint_threshold?: number | string | null
  campaign_id?: string | null
  dry_run_result?: { counts?: { audience?: number; would_send?: number } | null } | null
  /** the counter columns hub_broadcasts carries (refreshCounters keeps them); compared, never shown as the number */
  sent_count?: number | null; delivered?: number | null; opened?: number | null; clicked?: number | null; complained?: number | null
}
export interface BMessage {
  dry_run: boolean; status: string; claimed_at?: string | null
  sent_at: string | null; delivered_at: string | null; bounced_at: string | null; complained_at: string | null
  opened_at: string | null; clicked_at: string | null
}
/** One hub_broadcast_sends row with its message_sends row (null when the gate never passed it). */
export interface BSend { broadcast_id: string; contact_id: string; status: string; message: BMessage | null }
export interface BRevoke { contact_id: string; occurred_at: string; basis: string }
export interface BBooking { contact_id: string; at: string; external_id: string | null }

export type Tracked = number | 'not tracked'
export interface BroadcastRow {
  id: string; name: string; kind: string; status: string
  dry_run: boolean
  /** dry run only: the would-send count (dry_run_result, else the dry run rows) */
  would_send: number | null
  first_sent_at: string | null; last_sent_at: string | null; sending: boolean
  sent: number | null; audience: number | null
  delivered: number | null; delivered_rate: number | null
  bounced: number | null; bounce_rate: number | null
  complained: number | null; complaint_rate: number | null; complaint_threshold: number | null; complaint_alert: boolean
  opened: Tracked | null; open_rate: Tracked | null
  clicked: Tracked | null; click_rate: Tracked | null
  unsubscribed: number | null
  booked: number | null
  hook: string | null
  signups: number | 'waiting on import' | null
  /** where the hub_broadcasts counters disagree with the count here: column, stored, counted */
  counter_differences: { column: string; stored: number; counted: number }[]
}

const real = (m: BMessage | null): m is BMessage => !!m && !m.dry_run && m.status !== 'dry_run' && !!m.sent_at
const t = (s: string | null | undefined) => Date.parse(String(s ?? ''))

/** The broadcast a contact's event is credited to: their most recent real send before it, if within the window. */
export function creditedTo(sends: readonly { broadcast_id: string; at: number }[], eventAt: number, days = BROADCAST_WINDOW_DAYS): string | null {
  let best: { broadcast_id: string; at: number } | null = null
  for (const s of sends) if (s.at < eventAt && (!best || s.at > best.at)) best = s
  if (!best) return null
  return eventAt - best.at <= days * DAY_MS ? best.broadcast_id : null
}

/** An opens or clicks cell: "not tracked" until at least one of the broadcast's messages carries the stamp. */
export function trackedCount(stamped: number): Tracked {
  return stamped > 0 ? stamped : 'not tracked'
}

export interface BroadcastOpts {
  /** hub_ads.complaint_alert_rate, used when the broadcast has no threshold of its own */
  fallbackRate: number
  /** the Dec 15 scorecard is waiting on import: sign-ups are still in Klaviyo */
  signupsWaiting: boolean
  /** contact_attribution.utm_content values of the sign-ups (one per contact attribution row) */
  signupHooks: readonly (string | null)[]
}

/** Rows, newest first by first send time (a dry run by its first dry-run claim). Broadcasts with no send are left out. */
export function broadcastRows(broadcasts: readonly BBroadcast[], sends: readonly BSend[], revokes: readonly BRevoke[],
  bookings: readonly BBooking[], opts: BroadcastOpts): BroadcastRow[] {
  // every real send per contact, across the listed broadcasts, for crediting
  const perContact = new Map<string, { broadcast_id: string; at: number }[]>()
  for (const s of sends) {
    if (!real(s.message)) continue
    const l = perContact.get(s.contact_id) ?? []
    l.push({ broadcast_id: s.broadcast_id, at: t(s.message.sent_at) })
    perContact.set(s.contact_id, l)
  }
  const unsubBy = new Map<string, Set<string>>(), bookedBy = new Map<string, Set<string>>()
  const credit = (into: Map<string, Set<string>>, contact: string, at: number) => {
    const b = creditedTo(perContact.get(contact) ?? [], at)
    if (!b) return
    const set = into.get(b) ?? new Set<string>()
    set.add(contact)
    into.set(b, set)
  }
  for (const r of revokes) if (r.basis !== 'bounce' && r.basis !== 'complaint') credit(unsubBy, r.contact_id, t(r.occurred_at))
  for (const b of bookings) if (String(b.external_id ?? '').startsWith(BOOKING_PREFIX)) credit(bookedBy, b.contact_id, t(b.at))

  const signupCount = (hook: string) => opts.signupHooks.filter((h) => String(h ?? '').trim().toLowerCase() === hook.toLowerCase()).length

  const rows: (BroadcastRow & { order: number })[] = []
  for (const b of broadcasts) {
    const mine = sends.filter((s) => s.broadcast_id === b.id)
    const live = mine.map((s) => s.message).filter(real)
    const dryMsgs = mine.filter((s) => s.status === 'dry_run' || (s.message && (s.message.dry_run || s.message.status === 'dry_run')))
    if (!live.length && !dryMsgs.length) continue
    const hook = hookFor(b.name)
    const base = { id: b.id, name: b.name, kind: b.kind, status: b.status, hook, counter_differences: [] as BroadcastRow['counter_differences'] }
    const blank = {
      first_sent_at: null, last_sent_at: null, sending: false, sent: null, audience: null, delivered: null, delivered_rate: null,
      bounced: null, bounce_rate: null, complained: null, complaint_rate: null, complaint_threshold: null, complaint_alert: false,
      opened: null, open_rate: null, clicked: null, click_rate: null, unsubscribed: null, booked: null, signups: null,
    }
    if (!live.length) {
      const claims = dryMsgs.map((s) => t(s.message?.claimed_at)).filter(Number.isFinite)
      const would = Number(b.dry_run_result?.counts?.would_send)
      rows.push({ ...base, ...blank, dry_run: true, would_send: Number.isFinite(would) ? would : dryMsgs.length, order: claims.length ? Math.min(...claims) : 0 })
      continue
    }
    const times = live.map((m) => t(m.sent_at))
    const sent = live.length
    const delivered = live.filter((m) => !!m.delivered_at).length
    const bounced = live.filter((m) => !!m.bounced_at).length
    const complained = live.filter((m) => !!m.complained_at).length
    const opened = trackedCount(live.filter((m) => !!m.opened_at).length)
    const clicked = trackedCount(live.filter((m) => !!m.clicked_at).length)
    const own = Number(b.complaint_threshold)
    const threshold = b.complaint_threshold != null && Number.isFinite(own) && own > 0 ? own : opts.fallbackRate
    const audience = Number(b.dry_run_result?.counts?.audience)
    const rate = (x: Tracked) => (x === 'not tracked' ? x : ratio(x, delivered))
    const diffs: BroadcastRow['counter_differences'] = []
    const cmp = (column: string, stored: number | null | undefined, counted: Tracked) => {
      if (stored == null || counted === 'not tracked' && Number(stored) === 0) return
      const c = counted === 'not tracked' ? 0 : counted
      if (Number(stored) !== c) diffs.push({ column, stored: Number(stored), counted: c })
    }
    cmp('sent_count', b.sent_count, sent); cmp('delivered', b.delivered, delivered); cmp('complained', b.complained, complained)
    cmp('opened', b.opened, opened); cmp('clicked', b.clicked, clicked)
    rows.push({
      ...base, ...blank, dry_run: false, would_send: null,
      first_sent_at: new Date(Math.min(...times)).toISOString(), last_sent_at: new Date(Math.max(...times)).toISOString(),
      sending: b.status === 'sending',
      sent, audience: Number.isFinite(audience) ? audience : null,
      delivered, delivered_rate: ratio(delivered, sent),
      bounced, bounce_rate: ratio(bounced, sent),
      complained, complaint_rate: ratio(complained, delivered), complaint_threshold: threshold,
      complaint_alert: complaintAlert(complained, delivered, threshold),
      opened, open_rate: rate(opened), clicked, click_rate: rate(clicked),
      unsubscribed: unsubBy.get(b.id)?.size ?? 0,
      booked: bookedBy.get(b.id)?.size ?? 0,
      signups: hook === null ? null : opts.signupsWaiting ? 'waiting on import' : signupCount(hook),
      counter_differences: diffs,
      order: Math.min(...times),
    })
  }
  return rows.sort((a, b) => b.order - a.order).map(({ order, ...r }) => r)
}

// ── Hook test summary (hub-analytics inbox 008) ───────────────────────────────────────────────────────────────────
// A few broadcasts to random groups of one list, sent at the same time, compared on clicks and sign-ups. The summary
// states facts only: fixed hook order, never sorted by result, no winner named, no row highlighted.

export interface HookTest { label: string; hooks: readonly string[] }
export const HOOK_TESTS: readonly HookTest[] = [
  { label: 'CYY Dec 9 hook test', hooks: ['email_dec9_h0', 'email_dec9_h1', 'email_dec9_h5', 'email_dec9_h6', 'email_dec9_h7'] },
]

export interface HookTestRow {
  /** H0 and so on, from the key */
  hook_label: string
  hook: string
  /** the broadcast's name, or null when the test's broadcast for this hook has no real send */
  broadcast: string | null
  sent: number | null; delivered: number | null
  clicked: Tracked | null
  /** clicked over delivered */
  click_rate: Tracked | null
  signups: number | 'waiting on import' | null
  /** sign-ups over sent */
  signup_rate: number | 'waiting on import' | null
  booked: number | null
}

/** The label of a key: the part after its last underscore, upper case (email_dec9_h0 is H0). */
export const hookLabel = (key: string): string => (key.split('_').pop() ?? key).toUpperCase()

/**
 * One row per hook of the test, in the test's order. Each takes the newest broadcast row with that hook and a real
 * send; a hook with none is a row of dashes. null (no summary) until at least one of the test's broadcasts has a real
 * send.
 */
export function hookTestRows(rows: readonly BroadcastRow[], test: HookTest): HookTestRow[] | null {
  const real = rows.filter((r) => !r.dry_run && r.sent != null && r.hook !== null)
  const out: HookTestRow[] = test.hooks.map((hook) => {
    const r = real.find((x) => x.hook === hook)
    if (!r) return { hook_label: hookLabel(hook), hook, broadcast: null, sent: null, delivered: null, clicked: null, click_rate: null, signups: null, signup_rate: null, booked: null }
    const clicked = r.clicked
    const signups = r.signups
    return {
      hook_label: hookLabel(hook), hook, broadcast: r.name, sent: r.sent, delivered: r.delivered,
      clicked,
      click_rate: clicked === null ? null : clicked === 'not tracked' ? 'not tracked' : ratio(clicked, r.delivered ?? 0),
      signups,
      signup_rate: signups === null ? null : signups === 'waiting on import' ? 'waiting on import' : ratio(signups, r.sent ?? 0),
      booked: r.booked,
    }
  })
  return out.some((x) => x.broadcast !== null) ? out : null
}

// ── CSV (Export broadcasts) ───────────────────────────────────────────────────────────────────────────────────────
// Percent columns as percent numbers (12.34 means 12.34%). A cell that reads in words on the page ("not tracked",
// "waiting on import") is exported as those words, never as an empty cell or 0. A dry run row exports its would-send
// count and a dash in every other number column, as the page shows it.
type CsvCell = string | number | null

/** A cell that may hold words: the words go out as they are. */
export function csvWord(v: number | string | null): CsvCell {
  if (typeof v === 'string') return v
  return v
}
const pctCell = (v: number | string | null): CsvCell => (typeof v === 'number' ? Math.round(v * 10000) / 100 : csvWord(v))

/** An ISO time as YYYY-MM-DD HH:mm in New York. */
export function nyTime(iso: string | null): string | null {
  if (!iso) return null
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(iso)).map((x) => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`
}

export const BROADCAST_CSV_HEAD = [
  'Broadcast', 'Kind', 'Status', 'Would send (dry run)', 'First send (New York)', 'Last send (New York)', 'Sent', 'Audience',
  'Delivered', 'Delivered rate (%)', 'Bounced', 'Bounce rate (%)', 'Complained', 'Complaint rate (%)', 'Complaint threshold (%)', 'Complaint alert',
  'Opened', 'Open rate (%)', 'Clicked', 'Click rate (%)', `Unsubscribed within ${BROADCAST_WINDOW_DAYS} days`, `Discovery calls booked within ${BROADCAST_WINDOW_DAYS} days`,
  'Hook key', 'Choose Your Year sign-ups',
]

export function broadcastCsvLines(rows: readonly BroadcastRow[]): CsvCell[][] {
  return rows.map((r) => {
    if (r.dry_run) {
      const cells: CsvCell[] = [r.name, r.kind, 'dry run', r.would_send, ...Array(BROADCAST_CSV_HEAD.length - 4).fill('-')]
      cells[BROADCAST_CSV_HEAD.indexOf('Hook key')] = r.hook ?? '-'
      return cells
    }
    return [
      r.name, r.kind, r.sending ? 'sending' : r.status, null, nyTime(r.first_sent_at), nyTime(r.last_sent_at), r.sent, r.audience,
      r.delivered, pctCell(r.delivered_rate), r.bounced, pctCell(r.bounce_rate), r.complained, pctCell(r.complaint_rate),
      pctCell(r.complaint_threshold), r.complaint_alert ? 'alert' : 'no',
      csvWord(r.opened), pctCell(r.open_rate), csvWord(r.clicked), pctCell(r.click_rate), r.unsubscribed, r.booked,
      r.hook ?? '-', r.hook === null ? '-' : csvWord(r.signups),
    ]
  })
}
