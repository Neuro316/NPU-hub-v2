// src/lib/drafts/review-state.ts
// The Inbox's Needs review rule, in ONE place (hub-ops inbox 009): a message needs review when it has a hub_drafts row
// (source hub_mail_messages) in REVIEW_STATUSES ('pending', 'drafted', 'needs_person') and the message itself is not
// marked done (Handled, Replied, Dismissed, No reply needed all set status 'done'). The Inbox page (inbox.reviewQueue,
// for the viewer's mailboxes) and the #np-follow-ups post (touchpoints/run.followupItems, for the waiting emails) both
// read it here, so they cannot drift apart. Reads only; no mail is read.
import type { SupabaseClient } from '@supabase/supabase-js'
import { REVIEW_STATUSES } from './rules'

/** message id -> its review draft's status, for the messages in Needs review, within the given mailboxes and/or ids. */
export async function needsReviewOf(db: SupabaseClient, scope: { connectionIds?: string[]; messageIds?: string[] }): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if ((scope.connectionIds && !scope.connectionIds.length) || (scope.messageIds && !scope.messageIds.length)) return out
  let q = db.from('hub_drafts').select('source_id, connection_id, status').eq('source_table', 'hub_mail_messages').in('status', REVIEW_STATUSES)
  if (scope.connectionIds) q = q.in('connection_id', scope.connectionIds)
  if (scope.messageIds) q = q.in('source_id', scope.messageIds)
  const { data, error } = await q.limit(500)
  if (error) throw new Error(`hub_drafts read: ${error.code ?? 'unknown'}`)
  const rows = ((data ?? []) as any[]).filter((r) => !scope.connectionIds || scope.connectionIds.includes(r.connection_id))
  const statusOf = new Map<string, string>()
  for (const r of rows) if (!statusOf.has(r.source_id)) statusOf.set(r.source_id, r.status)
  const drafted = Array.from(statusOf.keys())
  if (!drafted.length) return out
  // a message marked Handled leaves Needs review; its draft row is not touched here
  const { data: open, error: oErr } = await db.from('hub_mail_messages').select('id').in('id', drafted).neq('status', 'done')
  if (oErr) throw new Error(`hub_mail_messages read: ${oErr.code ?? 'unknown'}`)
  for (const r of (open ?? []) as any[]) out.set(r.id, statusOf.get(r.id)!)
  return out
}
