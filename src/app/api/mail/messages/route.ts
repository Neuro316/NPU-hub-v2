// GET   /api/mail/messages?view=review|all&mailbox=&category=&status=&before=   triaged mail, newest first
//         view=review (the Inbox default): only messages whose draft row is drafted or needs_person
//         each message carries its draft badge and who set its priority by hand; needs_review is the count
//         view=review leaves out messages marked done (Handled)
// PATCH /api/mail/messages {id, status}                            mark new / seen / done (Handled); nothing else.
//         Handled also closes the earlier open emails of the same thread in the same mailbox; returns closed ids and
//         the new Needs review count
// PATCH /api/mail/messages {id, no_reply_needed: reason}           q49: No reply needed (handled_elsewhere, not_needed, spam,
//         fyi). Status done with the outcome, who and when, and one timeline entry. Never sends, never calls Gmail, never
//         touches a Gmail draft (a draft held in the Hub is closed quietly, as Handled does). src/lib/mail/outcome.ts
// Reopen (status new or seen) also clears a q49 outcome and records reopened_at (clearOutcome).
// PATCH /api/mail/messages {id, priority?, category?, reason?}     the priority control (inbox learning build 1): a
//         change records one hub_priority_feedback row (sender, agent vs person values, a reason key; no email text)
// Superadmin only. Messages follow their mailbox's visibility (phase 1 rules): private
// mailboxes to the owner, shared ones to superadmins in that org, anything else 404.
// Returns metadata and the AI summary only; bodies are never stored.
import { NextResponse } from 'next/server'
import { withStaff, forbidden, bad, type StaffContext } from '@/lib/api-guard'
import { listVisible, loadVisible } from '@/lib/mail/google'
import { CATEGORIES } from '@/lib/mail/triage'
import { parseCorrection, senderParts } from '@/lib/mail/priority'
import { closeHeldDrafts, draftBadges, prioritySetters, reviewQueue } from '@/lib/drafts/inbox'
import { OUTCOME_COLUMNS, clearOutcome, outcomePill, parseNoReplyReason, recordNoReplyNeeded } from '@/lib/mail/outcome'

export const dynamic = 'force-dynamic'

const STATUSES = ['new', 'seen', 'done']
const PAGE = 50
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COLUMNS =
  'id, connection_id, gmail_thread_id, from_address, from_name, subject, received_at, category, priority, ' +
  'summary, suggested_action, status, triaged_at, triage_attempts, triage_error, created_at'
/** hub_251. Read when present, so the list keeps working on a database where it is not applied yet. */
const AGENT_COLUMNS = ', agent_priority, agent_category, priority_source, priority_reason'
const NOT_READY = 'Priority corrections need hub_251, which is not applied yet.'
const notReady = (e: { code?: string } | null) => !!e && ['42P01', '42703', 'PGRST204', 'PGRST205'].includes(String(e.code))

const notFound = () => NextResponse.json({ error: 'Not found.' }, { status: 404 })

export const GET = withStaff(async (req, ctx) => {
  if (!ctx.isSuperadmin) return forbidden('The inbox is for superadmins.')
  const q = req.nextUrl.searchParams
  const mailbox = q.get('mailbox'), category = q.get('category'), status = q.get('status'), before = q.get('before')
  const view = q.get('view') === 'review' ? 'review' : 'all'
  if (category && !(CATEGORIES as readonly string[]).includes(category)) return bad('Unknown category.')
  if (status && !STATUSES.includes(status)) return bad('Unknown status.')
  if (before && Number.isNaN(Date.parse(before))) return bad('Bad cursor.')

  const visible = await listVisible(ctx)
  if (!visible) return NextResponse.json({ error: 'The inbox could not be loaded.' }, { status: 500 })
  const byId = new Map(visible.map(c => [c.id, c]))
  if (mailbox && !byId.has(mailbox)) return notFound()
  const ids = mailbox ? [mailbox] : Array.from(byId.keys())
  const mailboxes = visible.map(c => ({ id: c.id, email_address: c.email_address, visibility: c.visibility, status: c.status }))
  if (!ids.length) return NextResponse.json({ mailboxes, messages: [], next: null, needs_review: 0 })

  let queue: { count: number; messageIds: string[] }
  try { queue = await reviewQueue(ctx) } catch { queue = { count: 0, messageIds: [] } }
  if (view === 'review' && !queue.messageIds.length) return NextResponse.json({ mailboxes, messages: [], next: null, needs_review: queue.count })

  const list = (cols: string) => {
    let query = ctx.db.from('hub_mail_messages').select(cols).in('connection_id', ids)
    if (view === 'review') query = query.in('id', queue.messageIds).neq('status', 'done')
    if (category) query = query.eq('category', category)
    if (status) query = query.eq('status', status)
    if (before) query = query.lt('created_at', before)
    return query.order('created_at', { ascending: false }).limit(PAGE)
  }
  // hub_257's outcome columns, then hub_251's, each read only when present
  let { data, error } = await list(COLUMNS + AGENT_COLUMNS + OUTCOME_COLUMNS)
  if (notReady(error)) ({ data, error } = await list(COLUMNS + AGENT_COLUMNS))
  if (notReady(error)) ({ data, error } = await list(COLUMNS))
  if (error) return NextResponse.json({ error: 'The inbox could not be loaded.' }, { status: 500 })

  const listed = ((data ?? []) as any[]).map((m) => m.id as string)
  const [badges, setters] = await Promise.all([draftBadges(ctx.db, listed), prioritySetters(ctx.db, ctx.userId, listed)])
  const messages = (data ?? []).map((m: any) => {
    const email = byId.get(m.connection_id)!.email_address
    return {
      draft_status: badges.get(m.id)?.status ?? null,
      draft_badge: badges.get(m.id)?.badge ?? null,
      priority_set_by: setters.get(m.id)?.by ?? null,
      id: m.id,
      connection_id: m.connection_id,
      mailbox: email,
      from_name: m.from_name,
      from_address: m.from_address,
      subject: m.subject,
      received_at: m.received_at ?? m.created_at,
      category: m.category,
      priority: m.priority,
      agent_priority: m.agent_priority ?? null,
      agent_category: m.agent_category ?? null,
      priority_source: m.priority_source ?? 'agent',
      summary: m.summary,
      suggested_action: m.suggested_action,
      status: m.status,
      outcome: m.outcome ?? null,
      outcome_pill: outcomePill(m),
      outcome_at: m.outcome_at ?? null,
      replied_from: m.replied_from ?? null,
      triage: m.triaged_at ? 'done' : m.triage_attempts >= 3 ? 'failed' : 'waiting',
      triage_error: m.triaged_at ? null : m.triage_error,
      gmail_url: `https://mail.google.com/mail/?authuser=${encodeURIComponent(email)}#all/${m.gmail_thread_id}`,
    }
  })
  const next = (data?.length ?? 0) === PAGE ? (data as any[])[PAGE - 1].created_at : null
  return NextResponse.json({ mailboxes, messages, next, needs_review: queue.count })
})

export const PATCH = withStaff(async (req, ctx) => {
  if (!ctx.isSuperadmin) return forbidden('The inbox is for superadmins.')
  const body = await req.json().catch(() => ({}))
  if (typeof body.id !== 'string' || !UUID.test(body.id)) return notFound()
  if (body.no_reply_needed !== undefined) return noReplyNeeded(ctx, body)
  if (['priority', 'category', 'reason'].some((k) => body[k] !== undefined)) return setPriority(ctx, body)
  // status only: new, seen or done (Handled). It writes hub_mail_messages.status: no feedback row, no lesson, nothing in
  // Gmail, and draft rows are left as they are (rulings 10 and 11), except that a draft still held in the Hub on an email
  // Handled closes becomes 'rejected', quietly (ruling 15: closeHeldDrafts)
  if (!STATUSES.includes(body.status)) return bad('Status must be new, seen or done.')
  const { data: msg } = await ctx.db.from('hub_mail_messages').select('id, connection_id, gmail_thread_id, received_at, created_at').eq('id', body.id).maybeSingle()
  if (!msg || !(await loadVisible(ctx, msg.connection_id))) return notFound()
  // Reopen: a q49 outcome goes first (an outcome is always done), and reopened_at keeps the 5-minute check from
  // closing it again with a reply sent before now
  if (body.status !== 'done') await clearOutcome(ctx.db, msg.id, new Date())
  const { error } = await ctx.db.from('hub_mail_messages').update({ status: body.status }).eq('id', msg.id)
  if (error) return NextResponse.json({ error: 'The status could not be saved.' }, { status: 500 })
  const closed = [msg.id as string]
  if (body.status === 'done') {
    closed.push(...(await closeEarlierInThread(ctx, msg)))
    await closeHeldDrafts(ctx.db, closed, ctx.userId, new Date())
  }
  let needs_review: number | null = null
  try { needs_review = (await reviewQueue(ctx)).count } catch { needs_review = null }
  return NextResponse.json({ id: msg.id, status: body.status, closed, needs_review })
})

/** No reply needed (q49). The mailbox rule first (404 otherwise), then the reason; nothing is written for a bad one. */
async function noReplyNeeded(ctx: StaffContext, body: any) {
  const reason = parseNoReplyReason(body.no_reply_needed)
  const { data: msg } = await ctx.db.from('hub_mail_messages').select('id, connection_id, from_address').eq('id', body.id).maybeSingle()
  const box = msg ? await loadVisible(ctx, msg.connection_id) : null
  if (!msg || !box) return notFound()
  if (!reason) return bad('Choose a reason: handled elsewhere, not needed, spam or FYI.')
  const now = new Date()
  const r = await recordNoReplyNeeded(ctx.db, msg as any, box, reason, ctx.userId, now)
  if (r.status !== 200) return NextResponse.json(r.body, { status: r.status })
  await closeHeldDrafts(ctx.db, [msg.id], ctx.userId, now)
  let needs_review: number | null = null
  try { needs_review = (await reviewQueue(ctx)).count } catch { needs_review = null }
  return NextResponse.json({ ...r.body, closed: [msg.id], needs_review })
}

/** Handled on one email also closes the OTHER open emails of the same Gmail thread in the SAME mailbox that were
 *  received at or before it (duplicates of what was just answered). Later ones stay open; another mailbox's emails are
 *  never read or touched. Status only, as above. Returns the ids it closed. */
async function closeEarlierInThread(ctx: StaffContext, msg: any): Promise<string[]> {
  if (!msg.gmail_thread_id) return []
  const at = Date.parse(msg.received_at ?? msg.created_at)
  const { data, error } = await ctx.db.from('hub_mail_messages').select('id, received_at, created_at')
    .eq('connection_id', msg.connection_id).eq('gmail_thread_id', msg.gmail_thread_id).neq('status', 'done').neq('id', msg.id)
  if (error || Number.isNaN(at)) return []
  const ids = ((data ?? []) as any[]).filter((r) => Date.parse(r.received_at ?? r.created_at) <= at).map((r) => r.id as string)
  if (!ids.length) return []
  const { error: uErr } = await ctx.db.from('hub_mail_messages').update({ status: 'done' }).eq('connection_id', msg.connection_id).in('id', ids)
  return uErr ? [] : ids
}

/** The priority control. A save that changes the priority or the category records one correction first (if it cannot
 *  be recorded, nothing changes), then updates the message. A save that changes neither writes nothing. The agent
 *  values are never written here. */
async function setPriority(ctx: StaffContext, body: any) {
  const p = parseCorrection(body)
  if (!p.ok) return bad(p.error)
  const { data: msg, error: rErr } = await ctx.db.from('hub_mail_messages')
    .select('id, connection_id, from_address, priority, category, agent_priority, agent_category, triaged_at').eq('id', body.id).maybeSingle()
  if (rErr) return NextResponse.json({ error: notReady(rErr) ? NOT_READY : 'The priority could not be saved.' }, { status: notReady(rErr) ? 503 : 500 })
  const conn = msg ? await loadVisible(ctx, msg.connection_id) : null
  if (!msg || !conn) return notFound()
  const toPriority = p.priority ?? msg.priority, toCategory = p.category ?? msg.category
  if (!msg.triaged_at || !toPriority || !toCategory) return NextResponse.json({ error: 'This email is not classified yet.' }, { status: 409 })
  const changed = toPriority !== msg.priority || toCategory !== msg.category
  if (!changed) return NextResponse.json({ id: msg.id, priority: msg.priority, category: msg.category, changed: false })
  const sender = senderParts(msg.from_address)
  const { error: fErr } = await ctx.db.from('hub_priority_feedback').insert({
    message_id: msg.id, connection_id: msg.connection_id, sender_address: sender.address, sender_domain: sender.domain,
    agent_priority: msg.agent_priority ?? null, user_priority: toPriority, agent_category: msg.agent_category ?? null, user_category: toCategory,
    reason: p.reason, created_by: ctx.userId,
  })
  if (fErr) return NextResponse.json({ error: notReady(fErr) ? NOT_READY : 'The priority could not be saved.' }, { status: notReady(fErr) ? 503 : 500 })
  const { error } = await ctx.db.from('hub_mail_messages')
    .update({ priority: toPriority, category: toCategory, priority_source: 'user', priority_reason: p.reason }).eq('id', msg.id)
  if (error) return NextResponse.json({ error: 'The priority could not be saved.' }, { status: 500 })
  return NextResponse.json({ id: msg.id, priority: toPriority, category: toCategory, priority_source: 'user', priority_set_by: 'you', changed: true })
}
