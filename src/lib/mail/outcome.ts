// src/lib/mail/outcome.ts
// Running List q49: what became of a message, kept on hub_mail_messages (hub_257) next to its status.
//   replied          a reply went out from the mailbox in the thread (the 5-minute check, review-check.ts)
//   dismissed        its Gmail draft was deleted and no reply was sent (the 5-minute check, or the learning loop)
//   no_reply_needed  a person said so, with a reason (the pane and the list card)
// An outcome always goes with status 'done', so it leaves Needs review and shows in All with its pill. Reopen clears it
// and records reopened_at (hub_258), so the check never closes the message again with a reply sent before
// the Reopen.
// No reply needed NEVER sends, never deletes or changes a Gmail draft and never calls Gmail: it writes the message row
// and one contact timeline entry, nothing else. Nothing here reads, stores or logs a subject or a body.
import type { SupabaseClient } from '@supabase/supabase-js'
import { toActivityRow, type ActivityInput } from '@/lib/activity-log'

export type Outcome = 'replied' | 'dismissed' | 'no_reply_needed'
export const OUTCOMES: Outcome[] = ['replied', 'dismissed', 'no_reply_needed']
export const NO_REPLY_REASONS = ['handled_elsewhere', 'not_needed', 'spam', 'fyi'] as const
export type NoReplyReason = (typeof NO_REPLY_REASONS)[number]
export const NO_REPLY_LABEL: Record<NoReplyReason, string> = {
  handled_elsewhere: 'Handled elsewhere', not_needed: 'Not needed', spam: 'Spam', fyi: 'FYI',
}
export const OUTCOME_LABEL: Record<Outcome, string> = { replied: 'Replied', dismissed: 'Dismissed', no_reply_needed: 'No reply needed' }
/** The fixed Dismissed note. Never text from an email. */
export const DISMISSED_NOTE = 'Draft deleted in Gmail, no reply sent'

/** The columns hub_257 adds, read when present. */
export const OUTCOME_COLUMNS = ', outcome, outcome_at, outcome_by, outcome_reason, outcome_note, replied_from, replied_gmail_message_id'
/** A read or write that failed because hub_257 is not applied yet. */
export const outcomeMissing = (e: { code?: string } | null | undefined) => !!e && ['42703', 'PGRST204', '42P01', 'PGRST205'].includes(String(e.code))

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const escLike = (s: string) => s.replace(/[\\%_]/g, (x) => '\\' + x)

/** The No reply needed reason from a request body, or null when it is not one of the four. */
export function parseNoReplyReason(v: unknown): NoReplyReason | null {
  return NO_REPLY_REASONS.find((r) => r === v) ?? null
}

/** The pill text for a listed message, or null when it has no outcome. */
export function outcomePill(m: { outcome?: string | null; outcome_reason?: string | null }): string | null {
  const o = OUTCOMES.find((x) => x === m.outcome)
  if (!o) return null
  if (o === 'no_reply_needed') {
    const r = NO_REPLY_REASONS.find((x) => x === m.outcome_reason)
    return r ? `No reply needed: ${NO_REPLY_LABEL[r]}` : OUTCOME_LABEL[o]
  }
  return OUTCOME_LABEL[o]
}

/** One contact timeline entry for an outcome: the message id and the outcome's codes only, never email text.
 *  No contact found (an unknown sender) means no entry. A failure here never fails the outcome. */
export async function logOutcome(db: SupabaseClient, e: {
  orgId: string; messageId: string; contactId: string | null; fromAddress: string | null; outcome: Outcome
  reason?: NoReplyReason | null; actorUserId?: string | null
}): Promise<boolean> {
  let contactId = e.contactId
  const addr = String(e.fromAddress ?? '').trim().toLowerCase()
  if (!contactId && addr.includes('@')) {
    const { data } = await db.from('contacts').select('id').eq('org_id', e.orgId).ilike('email', escLike(addr)).is('merged_into_id', null).limit(1)
    contactId = (data as any[] | null)?.[0]?.id ?? null
  }
  if (!contactId || !UUID.test(contactId)) return false
  const entry: ActivityInput = {
    contact_id: contactId, org_id: e.orgId, event_type: `email_${e.outcome}`,
    event_data: { outcome: e.outcome, ...(e.reason ? { reason: e.reason } : {}) },
    ref_table: 'hub_mail_messages', ref_id: e.messageId, actor_id: e.actorUserId ?? undefined,
  }
  const { error } = await db.from('activity_log').insert(toActivityRow(entry, null))
  if (error) console.error(`[mail/outcome] timeline not recorded: ${error.code ?? 'unknown'}`)
  return !error
}

export interface NoReplyResult { status: number; body: Record<string, unknown> }

/**
 * No reply needed on one message the caller may see (the route has checked the mailbox). Writes the message row
 * (status done, outcome, reason, who, when) and one timeline entry. No Gmail call, no draft change, nothing sent: the
 * route itself quietly closes a draft still HELD in the Hub (never in Gmail), as Handled does.
 */
export async function recordNoReplyNeeded(db: SupabaseClient, msg: { id: string; from_address: string | null }, box: { org_id: string },
  reason: NoReplyReason, userId: string, now: Date, copyIds: string[] = []): Promise<NoReplyResult> {
  const at = now.toISOString()
  const { data, error } = await db.from('hub_mail_messages')
    .update({ status: 'done', outcome: 'no_reply_needed', outcome_reason: reason, outcome_by: userId, outcome_at: at, outcome_note: null,
      replied_from: null, replied_gmail_message_id: null })
    .in('id', Array.from(new Set([msg.id, ...copyIds]))).select('id')
  if (outcomeMissing(error)) return { status: 503, body: { error: 'No reply needed needs hub_257, which is not applied yet.' } }
  if (error || !((data ?? []) as any[]).length) return { status: 500, body: { error: 'No reply needed could not be saved.' } }
  const { data: d } = await db.from('hub_drafts').select('contact_id').eq('source_table', 'hub_mail_messages').eq('source_id', msg.id).limit(1)
  await logOutcome(db, { orgId: box.org_id, messageId: msg.id, contactId: (d as any[] | null)?.[0]?.contact_id ?? null, fromAddress: msg.from_address,
    outcome: 'no_reply_needed', reason, actorUserId: userId })
  return { status: 200, body: { id: msg.id, status: 'done', outcome: 'no_reply_needed', outcome_reason: reason } }
}

/** Reopen: a message with an outcome loses it and records when, BEFORE its status leaves 'done' (an outcome is always
 *  done). A message without one only gets reopened_at. Before hub_257 this writes nothing and says so quietly. */
export async function clearOutcome(db: SupabaseClient, messageId: string, now: Date): Promise<void> {
  const cleared = { outcome: null, outcome_at: null, outcome_by: null, outcome_reason: null, outcome_note: null, replied_from: null, replied_gmail_message_id: null }
  const write = (patch: Record<string, unknown>) => db.from('hub_mail_messages').update(patch).eq('id', messageId).eq('status', 'done')
  let { error } = await write({ ...cleared, reopened_at: now.toISOString() })
  // reopened_at is hub_258 (applied 2026-12-03). Without it (a rollback) the outcome is still cleared, so Reopen keeps working
  if (outcomeMissing(error)) ({ error } = await write(cleared))
  if (error && !outcomeMissing(error)) console.error(`[mail/outcome] reopen not recorded: ${error.code ?? 'unknown'}`)
}

/** Dismissed: the message's Gmail draft is gone and no reply was sent. Only a message with no outcome yet; one
 *  timeline entry when it is recorded. */
export async function markDismissed(db: SupabaseClient, messageId: string, contactId: string | null, now: Date): Promise<boolean> {
  const { data, error } = await db.from('hub_mail_messages')
    .update({ status: 'done', outcome: 'dismissed', outcome_note: DISMISSED_NOTE, outcome_at: now.toISOString(), outcome_by: null })
    .eq('id', messageId).is('outcome', null).select('id, connection_id, from_address')
  const row = ((data ?? []) as any[])[0]
  if (error || !row) return false
  const { data: c } = await db.from('hub_mail_connections').select('org_id').eq('id', row.connection_id).maybeSingle()
  if (c) await logOutcome(db, { orgId: (c as any).org_id, messageId, contactId, fromAddress: row.from_address ?? null, outcome: 'dismissed' })
  return true
}

/** The Learning tab's No reply needed count per mailbox, since `since`. Empty before hub_257. */
export async function noReplyCounts(db: SupabaseClient, connectionIds: string[], since: string): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!connectionIds.length) return out
  const { data, error } = await db.from('hub_mail_messages').select('connection_id')
    .in('connection_id', connectionIds).eq('outcome', 'no_reply_needed').gte('outcome_at', since).limit(5000)
  if (error) return out
  for (const r of (data ?? []) as any[]) out.set(r.connection_id, (out.get(r.connection_id) ?? 0) + 1)
  return out
}
