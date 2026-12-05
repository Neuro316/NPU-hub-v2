// src/lib/touchpoints/followup.ts
// q35 Part 2 (hub-ops inbox 001), reshaped by hub-ops inbox 004 and 005 (Shane 2026-12-04): every waiting person gets
// a drafted reply BEFORE they are posted in #np-follow-ups, through the ONE drafting core (src/lib/drafts/compose.ts,
// DRAFT_MODEL, Cameron's voice and every lesson). Server only (service role). Runs inside the touchpoint run.
//
//   a waiting text (text_waiting_1h, the alert's row)  a hub_drafts row, kind 'followup', channel sms, status pending:
//                       the conversation's reply box shows it (/api/touchpoints/followups?contact_id=), and the
//                       person sends it from Conversations (/api/sms/send closes it as sent, text-state.ts)
//   inbound_no_reply (4 hours)  the INBOX drafting path (drafts/support.draftMessage), not a second one: a draft on
//                       that message in the mailbox they wrote to; an existing Inbox draft is just linked. The
//                       situation's detail.inbox_message_id names the message the Slack link opens
//   booking, discovery, coursework  the channel last used (channel.ts). A text: as a waiting text. An email: on the
//                       Inbox message they last sent us (the mailbox they wrote to), as that message's Inbox draft, when
//                       it has none; with no such message, held in the Hub as a followup row (the 013 report names this)
//   covered by a funnel campaign (rules.COVERED_BY, ctx.skip): nothing is drafted
// NOTHING IS SENT HERE: no send function is reachable from this file.
// A model failure leaves no row, so the next run tries again; a reply the core will not keep is 'needs_person'.
// Text stays in memory and in hub_drafts.body only: nothing from a message or a draft is logged.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ModelClient } from '@/lib/agent/model'
import { compose, loadVoice } from '@/lib/drafts/compose'
import { replySubject, shapeOf } from '@/lib/drafts/rules'
import { draftMessage, draftsMode, orgEnv, screen, signerFor, MESSAGE_COLUMNS, type Mailbox } from '@/lib/drafts/support'
import { lessonFrom } from '@/lib/drafts/learn'
import { TEXT_WAIT_KIND } from './text-alerts'
import { subjectFor } from '@/lib/comms/history'
import { TEXT_SENT } from '@/lib/touch/first-touch'
import { linkUrl } from '@/lib/resources/links'
import { SITUATIONS, whyLine, type SituationKind } from './rules'
import { linkChannel, resolveChannel, LINK_SEND_WINDOW_MS, type Channel, type ChannelTouch } from './channel'

export const MAX_DRAFTS_PER_RUN = 10
export const DRAFT_BUDGET_MS = 50_000
export const DRAFT_CONCURRENCY = 3
const QUOTE_CHARS = 2000

export interface FollowupDeps {
  model: ModelClient
  /** the Gmail access of ONE connection (its own token): reads the waiting email for an inbound_no_reply card */
  mailbox: (connectionId: string) => Promise<Mailbox>
  /** how long drafting may take in one run (default DRAFT_BUDGET_MS) */
  budgetMs?: number
}
export interface FollowupRunOut { drafted: number; needs_person: number; failed: number; waiting: number; skipped?: string }
export interface DraftCtx { db: SupabaseClient; orgId: string; now: number; owner: string; hubUrl: string
  /** situations a funnel campaign covers (hub-ops inbox 005): never drafted */
  skip?: Set<string> }
type Ctx = DraftCtx

const iso = (t: number) => new Date(t).toISOString()
const lower = (s: unknown) => String(s ?? '').trim().toLowerCase()
const t = (s: unknown) => Date.parse(String(s ?? '')) || 0
/** hub_261 not applied: the channel column or the nullable mailbox is missing */
const schemaMissing = (e: { code?: string } | null | undefined) => !!e && ['42703', 'PGRST204', '23502'].includes(String(e.code))

/** The one-to-one touches with a person (decision 1): Hub texts a person sent and texts they sent us, mailbox emails
 *  to them and from them. Ids and times only: no body is selected. */
export async function oneToOneTouches(db: SupabaseClient, orgId: string, s: { ids: string[]; emails: string[] }): Promise<ChannelTouch[]> {
  const out: ChannelTouch[] = []
  const { data: convs } = s.ids.length ? await db.from('conversations').select('id').in('contact_id', s.ids) : { data: [] as any[] }
  const convIds = ((convs ?? []) as any[]).map((c) => c.id)
  if (convIds.length) {
    const { data: o } = await db.from('crm_messages').select('created_at').in('conversation_id', convIds).eq('direction', 'outbound')
      .in('status', TEXT_SENT).not('sent_by', 'is', null).order('created_at', { ascending: false }).limit(1)
    for (const m of (o ?? []) as any[]) out.push({ channel: 'sms', direction: 'outbound', at: t(m.created_at) })
    const { data: i } = await db.from('crm_messages').select('created_at').in('conversation_id', convIds).eq('direction', 'inbound')
      .order('created_at', { ascending: false }).limit(1)
    for (const m of (i ?? []) as any[]) out.push({ channel: 'sms', direction: 'inbound', at: t(m.created_at) })
  }
  if (s.emails.length) {
    const { data: boxes } = await db.from('hub_mail_connections').select('id').eq('org_id', orgId)
    const boxIds = ((boxes ?? []) as any[]).map((b) => b.id)
    if (boxIds.length) {
      const { data: o } = await db.from('hub_mail_sent').select('sent_at').in('connection_id', boxIds).in('to_address', s.emails)
        .order('sent_at', { ascending: false }).limit(1)
      for (const m of (o ?? []) as any[]) out.push({ channel: 'email', direction: 'outbound', at: t(m.sent_at) })
      const { data: i } = await db.from('hub_mail_messages').select('received_at').in('connection_id', boxIds).in('from_address', s.emails)
        .order('received_at', { ascending: false }).limit(1)
      for (const m of (i ?? []) as any[]) out.push({ channel: 'email', direction: 'inbound', at: t(m.received_at) })
    }
  }
  return out
}

/** The channel a booking link went out on: a Hub text carrying its /r/<code> (matched in the database, only the time
 *  is selected), or a mailbox email to them, within the hour after the link was made. */
async function bookingLinkChannel(db: SupabaseClient, orgId: string, linkId: string, s: { ids: string[]; emails: string[] }): Promise<Channel | null> {
  const { data: link } = await db.from('hub_resource_links').select('code, created_at').eq('id', linkId).maybeSingle()
  if (!link) return null
  const at = t((link as any).created_at)
  const until = iso(at + LINK_SEND_WINDOW_MS)
  const texts: number[] = [], emails: number[] = []
  const { data: convs } = s.ids.length ? await db.from('conversations').select('id').in('contact_id', s.ids) : { data: [] as any[] }
  const convIds = ((convs ?? []) as any[]).map((c) => c.id)
  if (convIds.length) {
    const { data } = await db.from('crm_messages').select('created_at').in('conversation_id', convIds).eq('direction', 'outbound')
      .ilike('body', `%/r/${(link as any).code}%`).gte('created_at', (link as any).created_at).lte('created_at', until)
    for (const m of (data ?? []) as any[]) texts.push(t(m.created_at))
  }
  if (s.emails.length) {
    const { data: boxes } = await db.from('hub_mail_connections').select('id').eq('org_id', orgId)
    const boxIds = ((boxes ?? []) as any[]).map((b) => b.id)
    if (boxIds.length) {
      const { data } = await db.from('hub_mail_sent').select('sent_at').in('connection_id', boxIds).in('to_address', s.emails)
        .gte('sent_at', (link as any).created_at).lte('sent_at', until)
      for (const m of (data ?? []) as any[]) emails.push(t(m.sent_at))
    }
  }
  return linkChannel(at, texts, emails)
}

/** The channel for one situation, from the person's communication history. */
export async function channelFor(db: SupabaseClient, orgId: string, row: { contact_id: string; kind: SituationKind; detail: any }): Promise<{ channel: Channel; why: string }> {
  const s = (await subjectFor(db, row.contact_id)) ?? { ids: [row.contact_id], emails: [], phones: [], orgId }
  const link = row.kind === 'booking_link_not_booked' && row.detail?.link_id ? await bookingLinkChannel(db, orgId, String(row.detail.link_id), s) : null
  return resolveChannel(row.kind, await oneToOneTouches(db, orgId, s), link)
}

/** The mailbox an email follow-up goes from (decision 5): the one their email arrived in for inbound_no_reply, else the
 *  card owner's own active mailbox. null when there is none (Approve and send then says so). */
async function mailboxFor(db: SupabaseClient, ctx: Ctx, row: { kind: SituationKind; detail: any }): Promise<{ id: string; owner_user_id: string | null } | null> {
  if (row.kind === 'inbound_no_reply' && row.detail?.mailbox_id) {
    const { data } = await db.from('hub_mail_connections').select('id, owner_user_id').eq('id', String(row.detail.mailbox_id)).maybeSingle()
    if (data) return data as any
  }
  const { data } = await db.from('hub_mail_connections').select('id, owner_user_id').eq('org_id', ctx.orgId).eq('owner_user_id', ctx.owner).eq('status', 'active').limit(1)
  return ((data ?? []) as any[])[0] ?? null
}

/** Drafts ONE situation and records its hub_drafts row. Returns what happened. Throws only on a model or Gmail failure
 *  (no row is written then, so the next run tries again). */
export async function draftOne(ctx: Ctx, f: FollowupDeps, raw: any): Promise<'drafted' | 'needs_person' | 'exists' | 'schema'> {
  const { db, orgId, now } = ctx
  // a waiting text (the alert's row) is drafted as a text_no_reply: a text, quoting their text
  const row = raw.kind === TEXT_WAIT_KIND ? { ...raw, kind: 'text_no_reply' } : raw
  if (row.kind === 'inbound_no_reply') return inboxDraft(ctx, f, row)
  const { data: c } = await db.from('contacts').select('id, first_name, last_name, email').eq('id', row.contact_id).maybeSingle()
  const contact = (c ?? {}) as any
  const { channel } = await channelFor(db, orgId, row)
  // an email goes on the Inbox message they last sent us, when that message has no draft yet (or is linked when it has
  // a pending one); with none, it is held in the Hub below
  const inboxMsg = channel === 'email' ? await lastInboxMessage(db, orgId, row.contact_id) : null
  if (inboxMsg?.draft === 'pending') { await linkInbox(db, row, inboxMsg.m.id, now); return 'exists' }
  const onInbox = inboxMsg && !inboxMsg.draft ? inboxMsg.m : null
  const box = onInbox ? { id: onInbox.connection_id, owner_user_id: onInbox.owner_user_id } : channel === 'email' ? await mailboxFor(db, ctx, row) : null
  const signer = await signerFor(db, orgId, box?.owner_user_id ?? ctx.owner)
  const why = whyLine(row.kind, now - t(row.waiting_since))
  let subject: string | null = null, quoted = '', threadId: string | null = null, toHeader: string | null = channel === 'email' ? (lower(contact.email) || null) : null
  const extra: string[] = []
  if (row.kind === 'inbound_no_reply' && row.detail?.message_id) {
    // the waiting email, read from Gmail in memory only
    const { data: m } = await db.from('hub_mail_messages').select('id, connection_id, gmail_message_id, gmail_thread_id, from_address').eq('id', String(row.detail.message_id)).maybeSingle()
    if (m) {
      const msg = await f.mailbox((m as any).connection_id).then((mb) => mb.read((m as any).gmail_message_id))
      subject = msg.subject ?? null
      quoted = String(msg.body ?? '').slice(0, QUOTE_CHARS)
      threadId = (m as any).gmail_thread_id ?? null
      toHeader = lower(msg.fromAddress ?? (m as any).from_address) || toHeader
    }
  }
  if (row.kind === 'text_no_reply' && row.detail?.message_id) {
    // their text, in memory only
    const { data: m } = await db.from('crm_messages').select('body').eq('id', String(row.detail.message_id)).maybeSingle()
    quoted = String((m as any)?.body ?? '').slice(0, QUOTE_CHARS)
  }
  if (row.kind === 'booking_link_not_booked' && row.detail?.link_id) {
    const { data: l } = await db.from('hub_resource_links').select('code').eq('id', String(row.detail.link_id)).maybeSingle()
    if ((l as any)?.code) extra.push(`Their booking link, to give again: ${linkUrl(ctx.hubUrl, (l as any).code)}`)
  }
  if (row.kind === 'coursework_quiet') extra.push('They are enrolled in the program. Encourage them back to their lessons and practice, kindly, with no pressure.')
  if (row.kind === 'discovery_no_followup') extra.push('They had a discovery call with us. Thank them for it and offer the clear next step.')
  const body = [`Why they are waiting on us: ${why}.`, quoted ? `\nTheir last message to us:\n${quoted}` : ''].join('\n')
  const out = await compose(f.model, 'followup', {
    fromName: [contact.first_name, contact.last_name].filter(Boolean).join(' ') || null, fromAddress: contact.email ?? null,
    subject, body, firstName: contact.first_name ?? null, signer, extra: extra.join('\n') || null, channel,
  }, await loadVoice(db, orgId))
  if (onInbox && out.ok) {
    // the Inbox's own draft for that message (kind support, held in the Hub until Approve saves it in Gmail)
    const { error } = await db.from('hub_drafts').insert({ org_id: orgId, kind: 'support', source_table: 'hub_mail_messages', source_id: onInbox.id, contact_id: row.contact_id,
      connection_id: onInbox.connection_id, gmail_thread_id: onInbox.gmail_thread_id, status: 'pending', subject: replySubject(out.draft.subject).slice(0, 998), body: out.draft.body,
      to_header: toHeader, cc_header: null, draft_shape: shapeOf(out.draft.body, contact.first_name ?? null, signer), created_at: iso(now), updated_at: iso(now) })
    if (error && error.code !== '23505') throw new Error(`hub_drafts write: ${error.code ?? 'unknown'}`)
    await linkInbox(db, row, onInbox.id, now)
    return error ? 'exists' : 'drafted'
  }
  const base = {
    org_id: orgId, kind: 'followup', source_table: 'hub_touchpoint_situations', source_id: row.id, contact_id: row.contact_id, channel,
    connection_id: channel === 'email' ? box?.id ?? null : null, gmail_thread_id: channel === 'email' ? threadId : null,
    to_header: channel === 'email' ? toHeader : null, created_at: iso(now), updated_at: iso(now),
  }
  const rec = out.ok
    ? { ...base, status: 'pending', subject: channel === 'email' ? out.draft.subject : null, body: out.draft.body, draft_shape: shapeOf(out.draft.body, contact.first_name ?? null, signer) }
    : { ...base, status: 'needs_person', reason: 'invalid' }
  const { error } = await db.from('hub_drafts').insert(rec)
  if (error?.code === '23505') return 'exists'
  if (schemaMissing(error)) return 'schema'
  if (error) throw new Error(`hub_drafts write: ${error.code ?? 'unknown'}`)
  return out.ok ? 'drafted' : 'needs_person'
}

/** The Inbox message the Slack link opens, kept on the situation (ids only). */
async function linkInbox(db: SupabaseClient, row: any, messageId: string, now: number) {
  await db.from('hub_touchpoint_situations').update({ detail: { ...(row.detail ?? {}), inbox_message_id: messageId }, updated_at: iso(now) }).eq('id', row.id)
}

/** The latest message the person sent to one of the org's active mailboxes, and whether it has an Inbox draft. */
async function lastInboxMessage(db: SupabaseClient, orgId: string, contactId: string): Promise<{ m: any; draft: 'pending' | 'other' | null } | null> {
  const s = await subjectFor(db, contactId)
  const emails = (s?.emails ?? []).map(lower).filter((e) => e.includes('@'))
  if (!emails.length) return null
  const { data: boxes } = await db.from('hub_mail_connections').select('id, owner_user_id').eq('org_id', orgId).eq('status', 'active')
  const owners = new Map(((boxes ?? []) as any[]).map((b) => [b.id as string, b.owner_user_id ?? null]))
  if (!owners.size) return null
  const { data: msgs } = await db.from('hub_mail_messages').select('id, connection_id, gmail_thread_id, received_at').in('connection_id', Array.from(owners.keys()))
    .in('from_address', emails).order('received_at', { ascending: false }).limit(1)
  const m = ((msgs ?? []) as any[])[0]
  if (!m) return null
  const { data: d } = await db.from('hub_drafts').select('status').eq('source_table', 'hub_mail_messages').eq('source_id', m.id).limit(1)
  const st = ((d ?? []) as any[])[0]?.status ?? null
  return { m: { ...m, owner_user_id: owners.get(m.connection_id) ?? null }, draft: st === null ? null : st === 'pending' ? 'pending' : 'other' }
}

/** inbound_no_reply (hub-ops inbox 004 step 4): the Inbox drafting path for the waiting email itself (drafts/support,
 *  the same pipeline as the cron and Draft a reply). An existing Inbox draft is just linked; drafting off, a mailbox not
 *  connected, or a screen skip (our own sender, already replied) links the message with no draft. */
async function inboxDraft(ctx: Ctx, f: FollowupDeps, row: any): Promise<'drafted' | 'exists'> {
  const { db, orgId, now } = ctx
  const id = row.detail?.message_id ? String(row.detail.message_id) : null
  if (!id) return 'exists'
  const { data: m } = await db.from('hub_mail_messages').select(MESSAGE_COLUMNS).eq('id', id).maybeSingle()
  if (!m) return 'exists'
  await linkInbox(db, row, id, now)
  const { data: had } = await db.from('hub_drafts').select('id').eq('source_table', 'hub_mail_messages').eq('source_id', id).limit(1)
  if (((had ?? []) as any[]).length) return 'exists'
  if ((await draftsMode(db, orgId)) !== 'on') return 'exists'
  const env = await orgEnv(db, orgId)
  if (!env.boxes.has((m as any).connection_id) || await screen(db, m, env)) return 'exists'
  const r = await draftMessage({ db, orgId, now, model: f.model, mailbox: f.mailbox }, m, env)
  return r.status === 'pending' ? 'drafted' : 'exists'
}

/** The kinds drafted here: the raising situations (text_no_reply is retired) and the text alert's waiting row. */
export const DRAFTED_KINDS = [...SITUATIONS.filter((k) => k !== 'text_no_reply'), TEXT_WAIT_KIND]

/** Drafts every open situation and waiting text that has no draft yet, texts first, then newest, within the budget. */
export async function draftFollowups(ctx: Ctx, f: FollowupDeps): Promise<FollowupRunOut> {
  const { db, orgId } = ctx
  const out: FollowupRunOut = { drafted: 0, needs_person: 0, failed: 0, waiting: 0 }
  const { data: open, error } = await db.from('hub_touchpoint_situations').select('id, contact_id, kind, waiting_since, detail, task_id, opened_at')
    .eq('org_id', orgId).in('kind', DRAFTED_KINDS).is('cleared_at', null)
  if (error) return { ...out, skipped: `situations ${error.code ?? 'unknown'}` }
  // a waiting text first (it is posted within the hour), then newest; never one a funnel campaign covers
  const rows = ((open ?? []) as any[]).filter((r) => !ctx.skip?.has(r.id))
    .sort((a, b) => Number(b.kind === TEXT_WAIT_KIND) - Number(a.kind === TEXT_WAIT_KIND) || t(b.opened_at) - t(a.opened_at))
  if (!rows.length) return out
  const { data: have } = await db.from('hub_drafts').select('source_id').eq('source_table', 'hub_touchpoint_situations').eq('kind', 'followup').in('source_id', rows.map((r) => r.id))
  const drafted = new Set(((have ?? []) as any[]).map((r) => r.source_id))
  const todo = rows.filter((r) => !drafted.has(r.id) && !r.detail?.inbox_message_id)
  const list = todo.slice(0, MAX_DRAFTS_PER_RUN)
  out.waiting = todo.length - list.length
  const deadline = Date.now() + (f.budgetMs ?? DRAFT_BUDGET_MS)
  let next = 0, stop = false
  const worker = async () => {
    while (!stop && next < list.length) {
      const row = list[next++]
      if (Date.now() > deadline) { out.waiting++; continue }
      try {
        const r = await draftOne(ctx, f, row)
        if (r === 'schema') { stop = true; out.skipped = 'hub_261_missing'; return }
        if (r === 'drafted') out.drafted++
        if (r === 'needs_person') out.needs_person++
      } catch (e: any) {
        out.failed++
        console.error(`[touchpoints/followup] draft failed for ${String(row.id).slice(0, 8)}: ${String(e?.code ?? e?.constructor?.name ?? 'error').slice(0, 40)}`)
      }
    }
  }
  await Promise.all(Array.from({ length: DRAFT_CONCURRENCY }, worker))
  return out
}

/** hub-ops inbox 004 step 3: what a person sent from Conversations, compared with the drafted text, as ONE lesson
 *  (learn.lessonFrom, the shared learning). A sent text follow-up whose text was changed carries the sent message's id
 *  (text-state.ts); the sent text is read from crm_messages in memory only. At most 5 per run. */
export async function learnSentTexts(ctx: Ctx, f: FollowupDeps): Promise<number> {
  const { db, orgId, now } = ctx
  const { data } = await db.from('hub_drafts').select('id, body, draft_shape, lesson').eq('org_id', orgId).eq('kind', 'followup').eq('channel', 'sms').eq('status', 'sent').is('lesson', null)
  const todo = ((data ?? []) as any[]).filter((r) => r.draft_shape?.edited && r.draft_shape?.sent_message_id && !r.draft_shape?.learned).slice(0, 5)
  let n = 0
  for (const r of todo) {
    const { data: m } = await db.from('crm_messages').select('body').eq('id', String(r.draft_shape.sent_message_id)).maybeSingle()
    const sent = String((m as any)?.body ?? '')
    const lesson = sent ? await lessonFrom(f.model, String(r.body ?? ''), r.draft_shape, sent).catch(() => null) : null
    await db.from('hub_drafts').update({ lesson, draft_shape: { ...r.draft_shape, learned: true }, updated_at: iso(now) }).eq('id', r.id)
    if (lesson) n++
  }
  return n
}
