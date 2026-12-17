// src/lib/mail/sync.ts
// One sync pass over every active mailbox (inbox agent phase 2,
// docs/plans/hub-mail-triage-rulings.md). Per mailbox:
//   1. cursor NULL  → store the current history id, import nothing (first run)
//   2. history.list → one row per new INBOX message, then advance the cursor
//      (history expired → reset to now, record last_error, never back-fill)
//   3. triage up to TRIAGE_PER_MAILBOX waiting rows, oldest first, before the deadline
//   4. SENT label, metadata only (hub_236): recipients and sent time of new sent mail into hub_mail_sent, for speed
//      to lead. Its own cursor; skipped quietly until hub_236 is applied. A failure here never affects 1-3.
// Mailboxes run independently: one failing never stops the others.
// The result carries connection ids, counts and short codes only.
//
// FAILURES (fix/mail-token-errors): only a PERMANENT code (invalid_grant, a truly missing token) sets the mailbox to
// 'error'. A TRANSIENT one (the vault could not be read, Google 5xx or 429, a timeout, the network) is retried once in
// the same run; if it still fails, last_error records it and the status is left as it is, so the next run tries
// again. last_error is always "<code>: <short description>" (lastErrorText), never a token.
import type { SupabaseClient } from '@supabase/supabase-js'
import { accessTokenFor, refreshTokenFor, MailError, isPermanent, isTransient, lastErrorText } from '@/lib/mail/google'
import { currentHistoryId, getMessageForTriage, inboxAddedSince, sentAddedSince, getSentMetadata } from '@/lib/mail/gmail'
import { classifyEmail, type Triage } from '@/lib/mail/triage'
import { columnMissing, fallbackKey, groupCopies, type CopyRow } from '@/lib/mail/email-group'
import { correctionLines, loadCorrections } from '@/lib/mail/priority'
import { hardStop } from '@/lib/drafts/rules'

export const TRIAGE_PER_MAILBOX = 10
const TRIAGE_CONCURRENCY = 3
const MAX_ATTEMPTS = 3
/** Wait before the one same-run retry of a transient token failure. */
export const TOKEN_RETRY_MS = 1500

export interface MailboxResult {
  connection_id: string
  first_run: boolean
  imported: number
  triaged: number
  triage_failed: number
  waiting: number
  error: string | null
  /** sent messages recorded (metadata only), and a short code when the sent sync did not run or failed */
  sent: number
  sent_error: string | null
}

interface Conn { id: string; gmail_history_id: string | null }

const code = (e: unknown) => (e instanceof MailError ? e.code : 'unknown')

async function recordError(db: SupabaseClient, id: string, e: unknown) {
  const c = code(e)
  const fallback = e instanceof MailError ? e.message : 'the mailbox sync failed'
  await db.from('hub_mail_connections')
    .update({ last_error: lastErrorText(c, fallback), ...(isPermanent(c) ? { status: 'error' } : {}) })
    .eq('id', id)
}

/** An access token for the mailbox. A transient failure is retried once, after TOKEN_RETRY_MS. */
async function tokenWithRetry(db: SupabaseClient, id: string, waitMs: number): Promise<string> {
  try {
    return await accessTokenFor(await refreshTokenFor(db, id))
  } catch (e) {
    if (!isTransient(code(e))) throw e
    await new Promise(r => setTimeout(r, waitMs))
    return accessTokenFor(await refreshTokenFor(db, id))
  }
}

/** The triage of the same email already stored for another mailbox, or null. A failed read just means triaging again. */
async function triagedCopy(db: SupabaseClient, self: CopyRow): Promise<Triage | null> {
  const at = Date.parse(self.received_at ?? '')
  if (!fallbackKey(self)) return null
  const s = Math.floor(at / 1000) * 1000
  const cols = 'id, connection_id, from_address, subject, received_at, category, priority, summary, suggested_action, triaged_at'
  const found: any[] = []
  if (self.rfc_message_id) {
    const { data } = await db.from('hub_mail_messages').select(`${cols}, rfc_message_id`).eq('rfc_message_id', self.rfc_message_id).limit(10)
    found.push(...((data ?? []) as any[]))
  }
  const { data } = await db.from('hub_mail_messages').select(cols).eq('from_address', self.from_address).gte('received_at', new Date(s).toISOString()).lte('received_at', new Date(s + 999).toISOString()).limit(50)
  for (const r of (data ?? []) as any[]) if (!found.some((f) => f.id === r.id)) found.push(r)
  const copies = groupCopies([self, ...found.filter((f) => f.id !== self.id)]).find((g) => g.some((c) => c.id === self.id)) ?? []
  const done = copies.find((c: any) => c.id !== self.id && c.triaged_at && c.category && c.priority && c.summary && c.suggested_action) as any
  return done ? { category: done.category, priority: done.priority, summary: done.summary, suggested_action: done.suggested_action } : null
}

/** One message. The model reads the SAME mailbox's past corrections (priority.ts) and its answer is stored as is, as
 *  priority/category and, once, as agent_priority/agent_category. Only a row not yet triaged is ever written, so old
 *  mail is never re-triaged and a person's choice is never overwritten. */
export async function triageOne(db: SupabaseClient, accessToken: string, row: { id: string; connection_id: string; gmail_message_id: string; triage_attempts: number },
  shared: Map<string, Promise<Triage>> = new Map()): Promise<boolean> {
  let meta: Record<string, unknown> = {}
  try {
    const msg = await getMessageForTriage(accessToken, row.gmail_message_id)
    meta = { from_address: msg.fromAddress, from_name: msg.fromName, subject: msg.subject, received_at: msg.receivedAt }
    // one triage per email (inbox 015): another mailbox's copy, triaged earlier or in this run, is used as it is
    const self = { id: row.id, connection_id: row.connection_id, from_address: msg.fromAddress, subject: msg.subject, received_at: msg.receivedAt, rfc_message_id: msg.rfcMessageId ?? null }
    const key = self.rfc_message_id ?? fallbackKey(self)
    const running = key ? shared.get(key) : undefined
    let work = running ?? (await triagedCopy(db, self))
    if (!work) {
      // re-read after the await: the other mailbox may have started meanwhile
      work = (key ? shared.get(key) : undefined) ?? (async () => {
        const corrections = await loadCorrections(db, row.connection_id, msg.fromAddress).catch(() => [])
        return classifyEmail(msg, correctionLines(corrections))
      })()
      if (key) shared.set(key, Promise.resolve(work))
    }
    const g = await work
    // a crisis email is always urgent (inbox learning ruling 12): a deterministic triage rule, so it is triage's value
    const priority = hardStop(msg.subject, msg.body) === 'crisis' ? 'urgent' : g.priority
    const t = { category: g.category, priority, summary: g.summary, suggested_action: g.suggested_action }
    const patch = {
      ...meta, ...t, agent_priority: priority, agent_category: g.category, priority_source: 'agent', priority_reason: null,
      triaged_at: new Date().toISOString(), triage_attempts: row.triage_attempts + 1, triage_error: null,
    }
    const write = (p: Record<string, unknown>) => db.from('hub_mail_messages').update(p).eq('id', row.id).is('triaged_at', null)
    let { error } = await write({ ...patch, rfc_message_id: self.rfc_message_id })
    if (columnMissing(error)) ({ error } = await write(patch))   // before hub_265
    return !error
  } catch (e) {
    const c = code(e)
    console.error('[mail/sync] triage failed:', c)
    await db.from('hub_mail_messages').update({
      ...meta,
      triage_attempts: c === 'message_gone' ? MAX_ATTEMPTS : row.triage_attempts + 1,
      triage_error: (e instanceof MailError ? e.message : 'Triage failed.').slice(0, 300),
    }).eq('id', row.id)
    return false
  }
}

const SENT_CONCURRENCY = 5

/** Step 4: new SENT mail → hub_mail_sent (recipient address and time only). The cursor moves only when every
 *  message read was stored, so a run cut short repeats harmlessly (rows are unique per message and recipient). */
async function syncSent(db: SupabaseClient, accessToken: string, connId: string, deadline: number): Promise<{ sent: number; error: string | null }> {
  const { data: cur, error: curErr } = await db.from('hub_mail_connections').select('gmail_sent_history_id').eq('id', connId).maybeSingle()
  if (curErr) return { sent: 0, error: 'not_ready' }  // column absent before hub_236
  try {
    const start = (cur as any)?.gmail_sent_history_id as string | null
    if (!start) {
      await db.from('hub_mail_connections').update({ gmail_sent_history_id: await currentHistoryId(accessToken) }).eq('id', connId)
      return { sent: 0, error: null }
    }
    const { added, historyId } = await sentAddedSince(accessToken, start)
    let stored = 0, complete = true
    for (let i = 0; i < added.length; i += SENT_CONCURRENCY) {
      if (Date.now() > deadline) { complete = false; break }
      const metas = await Promise.all(added.slice(i, i + SENT_CONCURRENCY).map(m => getSentMetadata(accessToken, m.id)
        .then(x => ({ m, x }), e => (code(e) === 'message_gone' ? null : Promise.reject(e)))))
      const rows = metas.flatMap(r => (r && r.x.sentAt ? r.x.recipients.map(to => ({
        connection_id: connId, gmail_message_id: r.m.id, gmail_thread_id: r.m.threadId, to_address: to, sent_at: r.x.sentAt,
      })) : []))
      if (rows.length) {
        const { error } = await db.from('hub_mail_sent').upsert(rows, { onConflict: 'connection_id,gmail_message_id,to_address', ignoreDuplicates: true })
        if (error) return { sent: stored, error: 'store_failed' }
        stored += rows.length
      }
    }
    if (complete) await db.from('hub_mail_connections').update({ gmail_sent_history_id: historyId }).eq('id', connId)
    return { sent: stored, error: null }
  } catch (e) {
    const c = code(e)
    if (c === 'history_expired') {
      const hid = await currentHistoryId(accessToken).catch(() => null)
      if (hid) await db.from('hub_mail_connections').update({ gmail_sent_history_id: hid }).eq('id', connId)
    }
    console.error('[mail/sync] sent sync failed:', c)
    return { sent: 0, error: c }
  }
}

async function syncMailbox(db: SupabaseClient, conn: Conn, deadline: number, sentDeadline: number, retryMs: number, shared: Map<string, Promise<Triage>>): Promise<MailboxResult> {
  const out: MailboxResult = { connection_id: conn.id, first_run: false, imported: 0, triaged: 0, triage_failed: 0, waiting: 0, error: null, sent: 0, sent_error: null }
  let accessToken: string
  try {
    accessToken = await tokenWithRetry(db, conn.id, retryMs)
  } catch (e) {
    out.error = code(e)
    await recordError(db, conn.id, e)
    return out
  }

  // 1 + 2: advance the cursor
  try {
    const now = new Date().toISOString()
    if (!conn.gmail_history_id) {
      out.first_run = true
      const hid = await currentHistoryId(accessToken)
      await db.from('hub_mail_connections').update({ gmail_history_id: hid, last_synced_at: now }).eq('id', conn.id)
    } else {
      const { added, historyId } = await inboxAddedSince(accessToken, conn.gmail_history_id)
      if (added.length) {
        const { data, error } = await db.from('hub_mail_messages')
          .upsert(added.map(m => ({ connection_id: conn.id, gmail_message_id: m.id, gmail_thread_id: m.threadId })),
            { onConflict: 'connection_id,gmail_message_id', ignoreDuplicates: true })
          .select('id')
        // Not storing the rows means not moving the cursor, so the next run retries them.
        if (error) throw new MailError('New messages could not be saved.', 'store_failed')
        out.imported = data?.length ?? 0
      }
      await db.from('hub_mail_connections').update({ gmail_history_id: historyId, last_synced_at: now }).eq('id', conn.id)
    }
  } catch (e) {
    out.error = code(e)
    if (out.error === 'history_expired') {
      // Never back-fill: restart from now and say so on the connection.
      const hid = await currentHistoryId(accessToken).catch(() => null)
      if (hid) await db.from('hub_mail_connections').update({ gmail_history_id: hid, last_synced_at: new Date().toISOString() }).eq('id', conn.id)
    }
    console.error('[mail/sync] sync failed:', out.error)
    await recordError(db, conn.id, e)
    if (out.error !== 'history_expired') return out
  }

  // 3: triage what is waiting (including rows left over from earlier runs)
  const { data: queue } = await db.from('hub_mail_messages')
    .select('id, connection_id, gmail_message_id, triage_attempts')
    .eq('connection_id', conn.id).is('triaged_at', null).lt('triage_attempts', MAX_ATTEMPTS)
    .order('created_at').limit(TRIAGE_PER_MAILBOX)
  const rows = queue ?? []
  for (let i = 0; i < rows.length && Date.now() < deadline; i += TRIAGE_CONCURRENCY) {
    const done = await Promise.all(rows.slice(i, i + TRIAGE_CONCURRENCY).map(r => triageOne(db, accessToken, r, shared)))
    for (const ok of done) ok ? out.triaged++ : out.triage_failed++
  }
  const { count } = await db.from('hub_mail_messages').select('id', { count: 'exact', head: true })
    .eq('connection_id', conn.id).is('triaged_at', null).lt('triage_attempts', MAX_ATTEMPTS)
  out.waiting = count ?? 0

  // 4: sent mail, metadata only (independent of 1-3)
  const s4 = await syncSent(db, accessToken, conn.id, sentDeadline)
  out.sent = s4.sent
  out.sent_error = s4.error
  return out
}

/** Sent-mail work may run this long past the triage deadline (the route's maxDuration is 60 s). */
const SENT_EXTRA_MS = 12_000

export async function runMailSync(db: SupabaseClient, deadline: number, retryMs: number = TOKEN_RETRY_MS): Promise<MailboxResult[]> {
  const { data, error } = await db.from('hub_mail_connections').select('id, gmail_history_id').eq('status', 'active')
  if (error) throw new Error(`hub_mail_connections read failed: ${error.code ?? 'unknown'}`)
  const shared = new Map<string, Promise<Triage>>()
  const settled = await Promise.allSettled(((data ?? []) as Conn[]).map(c => syncMailbox(db, c, deadline, deadline + SENT_EXTRA_MS, retryMs, shared)))
  return settled.map((s, i) => s.status === 'fulfilled' ? s.value : {
    connection_id: (data as Conn[])[i].id, first_run: false, imported: 0, triaged: 0, triage_failed: 0, waiting: 0, error: 'unknown', sent: 0, sent_error: null,
  })
}
