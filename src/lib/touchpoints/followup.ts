// src/lib/touchpoints/followup.ts
// q35 Part 2 (hub-ops inbox 001, Shane 2026-12-04): every Follow-ups to review card arrives with its follow-up already
// drafted, through the ONE drafting core (src/lib/drafts/compose.ts, kind 'followup', DRAFT_MODEL, Cameron's voice and
// every lesson). Server only (service role). Runs inside the touchpoint run, right after the cards are raised, so a
// card is drafted when it is made; a card the run could not reach in its time budget is drafted on the next run.
//
// One hub_drafts row per situation (hub_261): kind 'followup', source_table 'hub_touchpoint_situations', the channel
// (channel.ts), and the text held in the Hub with status 'pending'. NOTHING IS SENT HERE: no send function is reachable
// from this file. A person sends with Approve and send on the card (followup-send.ts).
// A model failure leaves no row, so the next run tries again; a reply the core will not keep is 'needs_person'.
// Text stays in memory and in hub_drafts.body only: nothing from a message or a draft is logged.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ModelClient } from '@/lib/agent/model'
import { compose, loadVoice } from '@/lib/drafts/compose'
import { shapeOf } from '@/lib/drafts/rules'
import { signerFor, type Mailbox } from '@/lib/drafts/support'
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
export interface DraftCtx { db: SupabaseClient; orgId: string; now: number; owner: string; hubUrl: string }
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
export async function draftOne(ctx: Ctx, f: FollowupDeps, row: any): Promise<'drafted' | 'needs_person' | 'exists' | 'schema'> {
  const { db, orgId, now } = ctx
  const { data: c } = await db.from('contacts').select('id, first_name, last_name, email').eq('id', row.contact_id).maybeSingle()
  const contact = (c ?? {}) as any
  const { channel } = await channelFor(db, orgId, row)
  const box = channel === 'email' ? await mailboxFor(db, ctx, row) : null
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

/** Drafts the open cards that have no follow-up draft yet, newest first, within the run's budget. */
export async function draftFollowups(ctx: Ctx, f: FollowupDeps): Promise<FollowupRunOut> {
  const { db, orgId } = ctx
  const out: FollowupRunOut = { drafted: 0, needs_person: 0, failed: 0, waiting: 0 }
  const { data: open, error } = await db.from('hub_touchpoint_situations').select('id, contact_id, kind, waiting_since, detail, task_id, opened_at')
    .eq('org_id', orgId).in('kind', SITUATIONS as unknown as string[]).is('cleared_at', null).not('task_id', 'is', null)
  if (error) return { ...out, skipped: `situations ${error.code ?? 'unknown'}` }
  const rows = ((open ?? []) as any[]).sort((a, b) => t(b.opened_at) - t(a.opened_at))
  if (!rows.length) return out
  const { data: have } = await db.from('hub_drafts').select('source_id').eq('source_table', 'hub_touchpoint_situations').eq('kind', 'followup').in('source_id', rows.map((r) => r.id))
  const drafted = new Set(((have ?? []) as any[]).map((r) => r.source_id))
  const todo = rows.filter((r) => !drafted.has(r.id))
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
