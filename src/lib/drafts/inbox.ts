// src/lib/drafts/inbox.ts
// Drafts reviewed in the Inbox (feat/drafts-inbox-review). Server only (service role behind withStaff).
// Everything here follows the Inbox's mailbox rule (canSee in src/lib/mail/google.ts: a private mailbox to its owner,
// a shared one to superadmins of its org). A private mailbox's message, draft and lesson are never returned to anyone
// else, and its Gmail is never called for them.
//   reviewQueue   the messages that need review: a hub_drafts row in REVIEW_STATUSES (pending, drafted, needs_person), and
//                 the message not marked done (Handled, ruling 10 of hub-inbox-learning-rulings.md)
//   draftBadges   the draft badge of each listed message
//   reviewPane    one message: the email (metadata and the AI summary), what the drafter looked at (metadata only,
//                 nothing quoted from mail), the draft (a held draft from hub_drafts, ruling 15; a Gmail draft read live
//                 from Gmail, in memory only), its To and Cc, why it was written that way (from its shape), the lesson
//   closeHeldDrafts  Handled: a held draft on the emails it closes becomes 'rejected', with no lesson and no Gmail call
//   learning      the Learning tab: a 30-day scorecard per mailbox (with q49's No reply needed decisions), the lessons,
//                 the priority corrections
// q49: a message with an outcome (Replied, Dismissed, No reply needed) is always status done, so the "not done" filter
// below is what keeps it out of Needs review.
import type { SupabaseClient } from '@supabase/supabase-js'
import { listVisible, loadVisible, type MailConnectionRow } from '@/lib/mail/google'
import { priorityWhy } from '@/lib/mail/priority'
import { OUTCOME_COLUMNS, noReplyCounts, outcomePill } from '@/lib/mail/outcome'
import { getDraft } from './gmail-drafts'
import { draftsMode, type Mailbox } from './support'
import { reviewEmails } from './review-state'
import { draftRank, emailDone, loadCopies, pickCopy } from '@/lib/mail/email-group'
import { sendCopy } from './send-copy'
import { STOP_TEXT, badgeOf, draftUrl, whyLine, type Badge, type StopClass } from './rules'

export interface InboxViewer { db: SupabaseClient; userId: string; isSuperadmin: boolean; orgIds: string[]; orgRoles?: Record<string, string> }

const DAY = 86_400_000
const ctxOf = (v: InboxViewer) => ({ orgRoles: {}, ...v })
const escLike = (s: string) => s.replace(/[\\%_]/g, (x) => '\\' + x)
const missing = (e: { code?: string } | null | undefined) => !!e && ['42P01', '42703', 'PGRST204', 'PGRST205'].includes(String(e.code))

/** The emails needing review in the viewer's mailboxes: how many emails, and every copy's message id. */
export async function reviewQueue(v: InboxViewer, connectionIds?: string[]): Promise<{ count: number; messageIds: string[] }> {
  const boxes = (await listVisible(ctxOf(v))) ?? []
  const ids = boxes.map((b) => b.id).filter((id) => !connectionIds || connectionIds.includes(id))
  if (!ids.length) return { count: 0, messageIds: [] }
  // the one Needs review rule (review-state.ts), shared with the #np-follow-ups post
  const emails = await reviewEmails(v.db, { connectionIds: ids })
  return { count: emails.length, messageIds: emails.flatMap((e) => e.copyIds) }
}

/** Handled (ruling 15): every held ('pending') draft of these messages becomes 'rejected', quietly: no lesson, and no
 *  Gmail call (a held draft was never in Gmail). Drafts in any other status are left as they are (rulings 10 and 11). */
export async function closeHeldDrafts(db: SupabaseClient, messageIds: string[], userId: string, now: Date): Promise<number> {
  if (!messageIds.length) return 0
  const { data: held, error: hErr } = await db.from('hub_drafts').select('id').eq('source_table', 'hub_mail_messages').in('source_id', messageIds).eq('status', 'pending')
  const ids = ((held ?? []) as any[]).map((r) => r.id as string)
  if (hErr || !ids.length) return 0   // nothing held: nothing is written
  const iso = now.toISOString()
  const { data, error } = await db.from('hub_drafts').update({ status: 'rejected', reviewed_at: iso, reviewed_by: userId, updated_at: iso })
    .in('id', ids).eq('status', 'pending').select('id')
  if (error) return 0
  return ((data ?? []) as any[]).length
}

/** message id -> its draft's status and badge (for messages in mailboxes the caller already checked). */
export async function draftBadges(db: SupabaseClient, messageIds: string[]): Promise<Map<string, { status: string; badge: Badge }>> {
  const out = new Map<string, { status: string; badge: Badge }>()
  if (!messageIds.length) return out
  const { data } = await db.from('hub_drafts').select('source_id, status').eq('source_table', 'hub_mail_messages').in('source_id', messageIds)
  for (const r of (data ?? []) as any[]) out.set(r.source_id, { status: r.status, badge: badgeOf(r.status) })
  return out
}

/** message id -> who last set its priority or category by hand ('you' or 'teammate'). Empty before hub_251. */
export async function prioritySetters(db: SupabaseClient, viewerId: string, messageIds: string[]): Promise<Map<string, { by: 'you' | 'teammate'; reason: string | null }>> {
  const out = new Map<string, { by: 'you' | 'teammate'; reason: string | null }>()
  if (!messageIds.length) return out
  const { data, error } = await db.from('hub_priority_feedback').select('message_id, created_by, reason, created_at').in('message_id', messageIds).order('created_at', { ascending: false })
  if (error) return out
  for (const r of (data ?? []) as any[]) if (!out.has(r.message_id)) out.set(r.message_id, { by: r.created_by === viewerId ? 'you' : 'teammate', reason: r.reason ?? null })
  return out
}

export interface Pane {
  email: { id: string; subject: string | null; from_name: string | null; from_address: string | null; mailbox: string; received_at: string; category: string | null
    /** every mailbox the viewer may see that it reached */
    mailboxes?: string[]
    priority: string | null; summary: string | null; suggested_action: string | null; why_priority: string; priority_set_by: 'you' | 'teammate' | null; gmail_url: string
    agent_priority: string | null; agent_category: string | null; status: string
    /** q49 (hub_257): what became of it, and its pill; null before hub_257 or with no outcome */
    outcome: string | null; outcome_pill: string | null; outcome_at: string | null; outcome_note: string | null; replied_from: string | null }
  looked_at: {
    contact: { id: string; name: string } | null
    pipelines: Array<{ pipeline: string; stage: string }>
    university: string | null
    calendar: string | null
    recent_threads: number
  }
  draft: null | {
    id: string; status: string; badge: Badge; reason: string | null; url: string | null
    /** a held draft (status pending): its stored text, To and Cc; a Gmail draft: read live from Gmail */
    live: { from: string; to: string; cc: string; subject: string; text: string } | null
    live_error: string | null
    /** held in the Hub (pending): nothing is in Gmail until Approve */
    held: boolean
    why: string | null
    lesson: string | null
    lesson_pending: boolean
  }
  /** drafting mode is on for the mailbox's org */
  drafting: boolean
  /** Draft a reply is offered: drafting on, no hub_drafts row for this message at all, and a category that may be drafted */
  can_draft: boolean
}

const fmtDay = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' })

/** One message's review pane. null when the caller may not see it (the route answers 404). */
export async function reviewPane(v: InboxViewer, messageId: string, mailbox: (connectionId: string) => Promise<Mailbox>, now: number): Promise<Pane | null> {
  const { db } = v
  const PANE_COLS = 'id, connection_id, gmail_thread_id, from_address, from_name, subject, received_at, created_at, category, priority, summary, suggested_action, status'
  let { data: m, error: mErr } = await db.from('hub_mail_messages').select(`${PANE_COLS}, agent_priority, agent_category${OUTCOME_COLUMNS}`).eq('id', messageId).maybeSingle()
  if (missing(mErr)) ({ data: m, error: mErr } = await db.from('hub_mail_messages').select(`${PANE_COLS}, agent_priority, agent_category`).eq('id', messageId).maybeSingle())
  if (missing(mErr)) ({ data: m } = await db.from('hub_mail_messages').select(PANE_COLS).eq('id', messageId).maybeSingle())
  const msg = m as any
  if (!msg) return null
  const box = await loadVisible(ctxOf(v), msg.connection_id) as MailConnectionRow | null
  if (!box) return null

  // every copy of this email the viewer may see: one status, one outcome, one draft
  const visible = (await listVisible(ctxOf(v))) ?? []
  const copies = (await loadCopies(db, [msg.id], visible.map((b) => b.id))).get(msg.id) ?? [msg]
  const copyIds = copies.map((c) => c.id as string)
  const closedCopy = copyIds.length > 1 ? copies.find((c) => c.id !== msg.id && c.status === 'done') : undefined
  if (closedCopy && !msg.outcome) {
    const { data: o } = await db.from('hub_mail_messages').select(`id${OUTCOME_COLUMNS}`).in('id', copyIds).eq('status', 'done')
    const found = ((o ?? []) as any[]).find((r) => r.outcome)
    if (found) msg.outcome = found.outcome, msg.outcome_reason = found.outcome_reason, msg.outcome_at = found.outcome_at, msg.outcome_note = found.outcome_note, msg.replied_from = found.replied_from
  }
  const status = emailDone([msg, ...copies.filter((c) => c.id !== msg.id)]) ? 'done' : msg.status ?? 'new'

  const setters = await prioritySetters(db, v.userId, copyIds)
  const set = copyIds.map((id) => setters.get(id)).find(Boolean) ?? null
  const email: Pane['email'] = {
    id: msg.id, subject: msg.subject ?? null, from_name: msg.from_name ?? null, from_address: msg.from_address ?? null, mailbox: box.email_address,
    mailboxes: Array.from(new Set(copies.map((c) => visible.find((b) => b.id === c.connection_id)?.email_address ?? box.email_address))).sort(),
    received_at: msg.received_at ?? msg.created_at, category: msg.category ?? null, priority: msg.priority ?? null, summary: msg.summary ?? null,
    suggested_action: msg.suggested_action ?? null, why_priority: priorityWhy(msg.priority ?? null, msg.category ?? null, set ? { reason: set.reason, byViewer: set.by === 'you' } : null),
    priority_set_by: set?.by ?? null,
    agent_priority: msg.agent_priority ?? null, agent_category: msg.agent_category ?? null, status,
    outcome: msg.outcome ?? null, outcome_pill: outcomePill(msg), outcome_at: msg.outcome_at ?? null, outcome_note: msg.outcome_note ?? null,
    replied_from: msg.replied_from ?? null,
    gmail_url: `https://mail.google.com/mail/?authuser=${encodeURIComponent(box.email_address)}#all/${msg.gmail_thread_id}`,
  }

  // ── what the drafter looked at: metadata only ──
  const addr = String(msg.from_address ?? '').trim().toLowerCase()
  const looked: Pane['looked_at'] = { contact: null, pipelines: [], university: null, calendar: null, recent_threads: 0 }
  const DRAFT_COLS = 'id, contact_id, status, reason, gmail_draft_id, gmail_draft_message_id, gmail_thread_id, draft_shape, lesson, reviewed_at'
  let { data: d, error: dErr }: { data: any; error: any } = await db.from('hub_drafts').select(`${DRAFT_COLS}, source_id, connection_id, subject, body, to_header, cc_header`)
    .eq('source_table', 'hub_mail_messages').in('source_id', copyIds)
  if (missing(dErr)) ({ data: d } = await db.from('hub_drafts').select(`${DRAFT_COLS}, source_id, connection_id`).eq('source_table', 'hub_mail_messages').in('source_id', copyIds))
  // the email's one draft: the furthest along; among equals, the one in the viewer's own mailbox
  const rows = ((d ?? []) as any[]).filter((r) => copyIds.includes(r.source_id))
  const own = (r: any) => (visible.find((b) => b.id === r.connection_id)?.owner_user_id === v.userId ? 1 : 0)
  const draftRow = rows.sort((a, b) => draftRank(b.status) - draftRank(a.status) || own(b) - own(a))[0] ?? null
  let contactId: string | null = draftRow?.contact_id ?? null
  if (!contactId && addr.includes('@')) {
    const { data: c } = await db.from('contacts').select('id').eq('org_id', box.org_id).ilike('email', escLike(addr)).is('merged_into_id', null).limit(1)
    contactId = (c as any[] | null)?.[0]?.id ?? null
  }
  if (contactId) {
    const { data: c } = await db.from('contacts').select('id, first_name, last_name').eq('id', contactId).maybeSingle()
    if (c) looked.contact = { id: (c as any).id, name: [(c as any).first_name, (c as any).last_name].filter(Boolean).join(' ').trim() || 'Contact' }
    const { data: pos } = await db.from('contact_pipeline_positions').select('pipeline_id, stage_id').eq('org_id', box.org_id).eq('contact_id', contactId)
    const pIds = ((pos ?? []) as any[]).map((p) => p.pipeline_id), sIds = ((pos ?? []) as any[]).map((p) => p.stage_id)
    if (pIds.length) {
      const [{ data: ps }, { data: ss }] = await Promise.all([
        db.from('pipelines').select('id, name').in('id', pIds), db.from('pipeline_stages').select('id, name').in('id', sIds),
      ])
      const pn = new Map(((ps ?? []) as any[]).map((p) => [p.id, p.name])), sn = new Map(((ss ?? []) as any[]).map((s) => [s.id, s.name]))
      looked.pipelines = ((pos ?? []) as any[]).map((p) => ({ pipeline: String(pn.get(p.pipeline_id) ?? 'Pipeline'), stage: String(sn.get(p.stage_id) ?? 'Stage') }))
    }
    const { data: ev } = await db.from('hub_lifecycle_events').select('event_type, occurred_at').eq('org_id', box.org_id).eq('contact_id', contactId)
      .order('occurred_at', { ascending: false }).limit(1)
    const e = (ev as any[] | null)?.[0]
    if (e) looked.university = `Last University event: ${String(e.event_type).replace(/_/g, ' ')} on ${fmtDay(e.occurred_at)}`
    const { data: bk } = await db.from('hub_booking_syncs').select('appointment_type, starts_at, status').eq('org_id', box.org_id).eq('contact_id', contactId)
      .order('starts_at', { ascending: false }).limit(10)
    const books = (bk ?? []) as any[]
    const next = books.filter((b) => Date.parse(b.starts_at) >= now && b.status !== 'cancelled').sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at))[0]
    const last = books.find((b) => Date.parse(b.starts_at) < now)
    looked.calendar = next ? `Next: ${next.appointment_type ?? 'call'} on ${fmtDay(next.starts_at)}`
      : last ? `Last: ${last.appointment_type ?? 'call'} on ${fmtDay(last.starts_at)} (${last.status ?? 'booked'})` : 'No calls booked'
  }
  if (!looked.university && addr.includes('@')) {
    const { data: p } = await db.from('profiles').select('id').ilike('email', escLike(addr)).limit(1)
    looked.university = (p as any[] | null)?.length ? 'Has a University account' : 'No University account found'
  }
  if (addr.includes('@')) {
    const { data: threads } = await db.from('hub_mail_messages').select('gmail_thread_id').eq('connection_id', box.id).ilike('from_address', escLike(addr))
      .gte('received_at', new Date(now - 90 * DAY).toISOString()).limit(200)
    looked.recent_threads = new Set(((threads ?? []) as any[]).map((t) => t.gmail_thread_id)).size
  }

  // ── the draft, live from Gmail (in memory only) ──
  let draft: Pane['draft'] = null
  if (draftRow && draftRow.status !== 'skipped') {
    const open = ['drafted', 'approved', 'edited'].includes(draftRow.status)
    const held = draftRow.status === 'pending'
    let live: NonNullable<Pane['draft']>['live'] = null, liveError: string | null = null
    if (held) {
      // held in the Hub: shown from hub_drafts, Gmail is not called
      // the mailbox Approve will save it in, with that owner's sign-off (send-copy.ts)
      const send = await sendCopy(db, draftRow, copies, visible, v.userId, box.org_id)
      live = { from: send.box?.email_address ?? box.email_address, to: draftRow.to_header ?? '', cc: draftRow.cc_header ?? '', subject: draftRow.subject ?? '', text: send.body ?? draftRow.body ?? '' }
    } else if (open && draftRow.gmail_draft_id) {
      try {
        const g = await getDraft((await mailbox(draftRow.connection_id ?? msg.connection_id)).gmail, draftRow.gmail_draft_id)
        if (g) live = { from: g.from, to: g.to, cc: g.cc, subject: g.subject, text: g.text }
        else liveError = 'This draft is no longer in Gmail. It was sent or deleted there.'
      } catch {
        liveError = 'Gmail could not be reached. Try again.'
      }
    }
    draft = {
      id: draftRow.id, status: draftRow.status, badge: badgeOf(draftRow.status),
      reason: draftRow.status === 'needs_person' ? STOP_TEXT[draftRow.reason as StopClass] ?? 'flagged' : null,
      url: open ? draftUrl(visible.find((b) => b.id === draftRow.connection_id)?.email_address ?? box.email_address, draftRow.gmail_draft_message_id ?? null, draftRow.gmail_thread_id) : null,
      live, live_error: liveError, held, why: whyLine(draftRow.draft_shape),
      lesson: draftRow.lesson ?? null, lesson_pending: !draftRow.lesson && ['approved', 'edited'].includes(draftRow.status),
    }
  }
  const drafting = (await draftsMode(db, box.org_id)) === 'on'
  // Draft a reply, on any email (ruling 13): no draft row yet, or a needs_person one left by the old topic rules
  const can_draft = drafting && (!draftRow || draftRow.status === 'needs_person')
  return { email, looked_at: looked, draft, drafting, can_draft }
}

export interface Learning {
  mailboxes: Array<{ id: string; email_address: string; drafted: number; approved: number; edited: number; rejected: number; needs_person: number
    /** q49: No reply needed decisions in the same 30 days (hub_mail_messages.outcome); 0 before hub_257 */
    no_reply_needed: number }>
  lessons: Array<{ id: string; mailbox: string; lesson: string; status: string; at: string | null; is_pinned: boolean; retired: boolean }>
  corrections: Array<{ id: string; mailbox: string; from_address: string | null; subject: string | null; agent_priority: string | null; user_priority: string
    agent_category: string | null; user_category: string; reason: string | null; by: 'you' | 'teammate'; at: string }>
  pin_ready: boolean
}

/** The Learning tab, for the mailboxes the viewer may see. */
export async function learning(v: InboxViewer, now: number): Promise<Learning> {
  const { db } = v
  const boxes = (await listVisible(ctxOf(v))) ?? []
  const byId = new Map(boxes.map((b) => [b.id, b]))
  const ids = Array.from(byId.keys())
  const out: Learning = { mailboxes: [], lessons: [], corrections: [], pin_ready: true }
  if (!ids.length) return out
  const since = new Date(now - 30 * DAY).toISOString()

  const { data: recent } = await db.from('hub_drafts').select('connection_id, status, draft_shape').in('connection_id', ids).gte('created_at', since).limit(2000)
  const noReply = await noReplyCounts(db, ids, since)
  for (const b of boxes) {
    const rows = ((recent ?? []) as any[]).filter((r) => r.connection_id === b.id && r.status !== 'skipped')
    const edited = (r: any) => r.status === 'edited' || (r.status === 'sent' && r.draft_shape?.edited === true)
    out.mailboxes.push({
      id: b.id, email_address: b.email_address,
      drafted: rows.filter((r) => r.status !== 'needs_person').length,
      approved: rows.filter((r) => r.status === 'approved' || (r.status === 'sent' && !edited(r))).length,
      edited: rows.filter(edited).length,
      rejected: rows.filter((r) => r.status === 'rejected').length,
      needs_person: rows.filter((r) => r.status === 'needs_person').length,
      no_reply_needed: noReply.get(b.id) ?? 0,
    })
  }

  let lessons: any[] = []
  const withPins = await db.from('hub_drafts').select('id, connection_id, lesson, status, reviewed_at, sent_at, is_pinned, retired_at').in('connection_id', ids).not('lesson', 'is', null)
    .order('reviewed_at', { ascending: false }).limit(100)
  if (missing(withPins.error)) {
    out.pin_ready = false
    const plain = await db.from('hub_drafts').select('id, connection_id, lesson, status, reviewed_at, sent_at').in('connection_id', ids).not('lesson', 'is', null)
      .order('reviewed_at', { ascending: false }).limit(100)
    lessons = (plain.data ?? []) as any[]
  } else lessons = (withPins.data ?? []) as any[]
  out.lessons = lessons.filter((l) => byId.has(l.connection_id)).map((l) => ({
    id: l.id, mailbox: byId.get(l.connection_id)!.email_address, lesson: String(l.lesson), status: l.status, at: l.sent_at ?? l.reviewed_at ?? null,
    is_pinned: !!l.is_pinned, retired: !!l.retired_at,
  }))

  const { data: fb, error: fErr } = await db.from('hub_priority_feedback').select('id, message_id, connection_id, sender_address, agent_priority, user_priority, agent_category, user_category, reason, created_by, created_at')
    .in('connection_id', ids).order('created_at', { ascending: false }).limit(50)
  if (!fErr && fb?.length) {
    const { data: ms } = await db.from('hub_mail_messages').select('id, subject').in('id', (fb as any[]).map((f) => f.message_id))
    const meta = new Map(((ms ?? []) as any[]).map((x) => [x.id, x]))
    out.corrections = (fb as any[]).filter((f) => byId.has(f.connection_id)).map((f) => ({
      id: f.id, mailbox: byId.get(f.connection_id)!.email_address, from_address: f.sender_address ?? null, subject: meta.get(f.message_id)?.subject ?? null,
      agent_priority: f.agent_priority ?? null, user_priority: f.user_priority, agent_category: f.agent_category ?? null, user_category: f.user_category,
      reason: f.reason ?? null, by: f.created_by === v.userId ? 'you' : 'teammate', at: f.created_at,
    }))
  }
  return out
}
