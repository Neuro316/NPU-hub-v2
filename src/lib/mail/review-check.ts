// src/lib/mail/review-check.ts
// Running List q49, the 5-minute check (run from /api/cron/mail-sync, before the sync). For every message in an active
// mailbox that has no outcome and is not done, received in the last LOOKBACK_DAYS:
//   replied    hub_mail_sent (hub_236, metadata only) has a message in the same thread from the same mailbox, sent
//              after the later of received_at and reopened_at. The message becomes Replied: who (the reply's From address,
//              read from Gmail's headers only), when (the reply's sent time) and the reply's Gmail id. Status done, so it
//              leaves Needs review. This covers a reply sent from Gmail with no Hub draft at all.
//              Its draft: a draft held in the Hub (pending) becomes rejected (nothing was ever in Gmail); a 'drafted' one
//              becomes sent; approved and edited are left to the learning loop, which writes the lesson.
//   dismissed  no such reply, the message's Gmail draft (drafted, approved or edited) is gone from Gmail, and it was
//              reviewed (or made) more than GONE_AFTER_MS ago: the draft was deleted. The message becomes Dismissed with
//              the fixed note, and the draft becomes rejected. Gmail is only asked; nothing in Gmail is changed.
// Each outcome writes one contact timeline entry (codes only). Nothing here reads a body: hub_mail_sent and Gmail's
// metadata headers are the only sources, and only codes and counts are returned or logged.
// Before hub_257 is applied the first read fails on the missing column and the check reports not_ready, writing nothing.
// reopened_at is hub_258 (applied 2026-12-03). Without it (a rollback) the read runs without it, and a reopened Replied message may close again.
import type { SupabaseClient } from '@supabase/supabase-js'
import { parseFrom, getMessageMeta } from '@/lib/mail/gmail'
import { accessTokenFor, refreshTokenFor } from '@/lib/mail/google'
import { DISMISSED_NOTE, logOutcome, outcomeMissing } from '@/lib/mail/outcome'
import { gmailCaller } from '@/lib/drafts/gmail-drafts'

export const LOOKBACK_DAYS = 14
/** A Gmail draft missing for less than this may still be on its way out as a sent message (the sent sync runs every 5). */
export const GONE_AFTER_MS = 30 * 60_000
/** Gmail calls per mailbox per run, at most. */
export const GMAIL_CALLS_PER_MAILBOX = 20
const OPEN_GMAIL_DRAFT = ['drafted', 'approved', 'edited']

/** Gmail, for one mailbox. Both only read. */
export interface CheckGmail {
  /** the reply's From address, lowercased, or null when it cannot be read */
  replyFrom: (gmailMessageId: string) => Promise<string | null>
  /** true: the draft is still in Gmail. false: gone. null: Gmail could not tell (try again next run). */
  draftExists: (gmailDraftId: string) => Promise<boolean | null>
}

export interface CheckResult { connection_id: string; replied: number; dismissed: number; error: string | null }

const t = (iso: string | null | undefined) => { const n = iso ? Date.parse(iso) : NaN; return Number.isNaN(n) ? 0 : n }

/** The live Gmail reads for one mailbox, with its own token. */
export async function liveCheckGmail(db: SupabaseClient, connectionId: string): Promise<CheckGmail> {
  const token = await accessTokenFor(await refreshTokenFor(db, connectionId))
  const gmail = gmailCaller(token)
  return {
    replyFrom: async (id) => {
      try { return parseFrom((await getMessageMeta(token, id)).from ?? undefined).address?.toLowerCase() ?? null } catch { return null }
    },
    // format=minimal: ids and labels only, never the draft's text
    draftExists: async (id) => {
      try {
        const { status } = await gmail('GET', `/drafts/${encodeURIComponent(id)}?format=minimal`)
        return status === 200 ? true : status === 404 ? false : null
      } catch { return null }
    },
  }
}

/** One mailbox. */
export async function checkMailbox(db: SupabaseClient, box: { id: string; org_id: string }, gmail: CheckGmail, now: number, deadline: number): Promise<CheckResult> {
  const out: CheckResult = { connection_id: box.id, replied: 0, dismissed: 0, error: null }
  const since = new Date(now - LOOKBACK_DAYS * 86_400_000).toISOString()
  const read = (cols: string) => db.from('hub_mail_messages').select(cols)
    .eq('connection_id', box.id).is('outcome', null).neq('status', 'done').gte('created_at', since)
    .order('created_at', { ascending: true }).limit(200)
  const BASE = 'id, gmail_thread_id, from_address, received_at, created_at'
  let { data: msgs, error } = await read(`${BASE}, reopened_at`)
  if (outcomeMissing(error)) ({ data: msgs, error } = await read(BASE))
  if (error) { out.error = outcomeMissing(error) ? 'not_ready' : 'read_failed'; return out }
  const open = (msgs ?? []) as any[]
  if (!open.length) return out

  const threads = Array.from(new Set(open.map((m) => m.gmail_thread_id as string)))
  const { data: sent, error: sErr } = await db.from('hub_mail_sent').select('gmail_message_id, gmail_thread_id, sent_at')
    .eq('connection_id', box.id).in('gmail_thread_id', threads).gte('sent_at', since)
  if (sErr) { out.error = 'sent_read_failed'; return out }
  const { data: drafts } = await db.from('hub_drafts').select('id, source_id, status, gmail_draft_id, contact_id, reviewed_at, created_at')
    .eq('source_table', 'hub_mail_messages').in('source_id', open.map((m) => m.id))
  const draftOf = new Map(((drafts ?? []) as any[]).map((d) => [d.source_id as string, d]))

  let calls = 0
  const iso = new Date(now).toISOString()
  for (const m of open) {
    if (Date.now() > deadline) break
    const d = draftOf.get(m.id) ?? null
    const after = Math.max(t(m.received_at ?? m.created_at), t(m.reopened_at))
    const reply = ((sent ?? []) as any[]).filter((s) => s.gmail_thread_id === m.gmail_thread_id && t(s.sent_at) > after)
      .sort((a, b) => t(a.sent_at) - t(b.sent_at))[0]

    if (reply) {
      let from: string | null = null
      if (calls < GMAIL_CALLS_PER_MAILBOX) { calls++; from = await gmail.replyFrom(reply.gmail_message_id).catch(() => null) }
      const { data: upd, error: uErr } = await db.from('hub_mail_messages')
        .update({ status: 'done', outcome: 'replied', outcome_at: reply.sent_at, outcome_by: null, replied_from: from,
          replied_gmail_message_id: reply.gmail_message_id })
        .eq('id', m.id).is('outcome', null).select('id')
      if (uErr || !((upd ?? []) as any[]).length) continue
      out.replied++
      if (d?.status === 'pending') await db.from('hub_drafts').update({ status: 'rejected', reviewed_at: iso, updated_at: iso }).eq('id', d.id).eq('status', 'pending')
      else if (d?.status === 'drafted') await db.from('hub_drafts').update({ status: 'sent', sent_at: reply.sent_at, updated_at: iso }).eq('id', d.id).eq('status', 'drafted')
      await logOutcome(db, { orgId: box.org_id, messageId: m.id, contactId: d?.contact_id ?? null, fromAddress: m.from_address ?? null, outcome: 'replied' })
      continue
    }

    if (!d || !OPEN_GMAIL_DRAFT.includes(d.status) || !d.gmail_draft_id) continue
    if (now - t(d.reviewed_at ?? d.created_at) <= GONE_AFTER_MS) continue
    if (calls >= GMAIL_CALLS_PER_MAILBOX) continue
    calls++
    if ((await gmail.draftExists(d.gmail_draft_id).catch(() => null)) !== false) continue
    const { data: upd, error: uErr } = await db.from('hub_mail_messages')
      .update({ status: 'done', outcome: 'dismissed', outcome_note: DISMISSED_NOTE, outcome_at: iso, outcome_by: null })
      .eq('id', m.id).is('outcome', null).select('id')
    if (uErr || !((upd ?? []) as any[]).length) continue
    out.dismissed++
    await db.from('hub_drafts').update({ status: 'rejected', updated_at: iso }).eq('id', d.id).in('status', OPEN_GMAIL_DRAFT)
    await logOutcome(db, { orgId: box.org_id, messageId: m.id, contactId: d.contact_id ?? null, fromAddress: m.from_address ?? null, outcome: 'dismissed' })
  }
  return out
}

/** Every active mailbox, each on its own (one failing never stops the others). */
export async function runReviewCheck(db: SupabaseClient, now: number, deadline: number,
  gmailFor: (db: SupabaseClient, connectionId: string) => Promise<CheckGmail> = liveCheckGmail): Promise<CheckResult[]> {
  const { data, error } = await db.from('hub_mail_connections').select('id, org_id').eq('status', 'active')
  if (error) throw new Error(`hub_mail_connections read failed: ${error.code ?? 'unknown'}`)
  const out: CheckResult[] = []
  for (const box of (data ?? []) as any[]) {
    if (Date.now() > deadline) break
    // the token is fetched only when a message needs Gmail
    let live: Promise<CheckGmail> | null = null
    const g = () => (live ??= gmailFor(db, box.id))
    const lazy: CheckGmail = { replyFrom: async (id) => (await g()).replyFrom(id), draftExists: async (id) => (await g()).draftExists(id) }
    try {
      out.push(await checkMailbox(db, box, lazy, now, deadline))
    } catch (e: any) {
      out.push({ connection_id: box.id, replied: 0, dismissed: 0, error: String(e?.code ?? 'failed').slice(0, 40) })
    }
  }
  return out
}
