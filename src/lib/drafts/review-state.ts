// src/lib/drafts/review-state.ts
// The Inbox's Needs review rule, in ONE place (hub-ops inbox 009): a message needs review when it has a hub_drafts row
// (source hub_mail_messages) in REVIEW_STATUSES ('pending', 'drafted', 'needs_person') and the message itself is not
// marked done (Handled, Replied, Dismissed, No reply needed all set status 'done'). The Inbox page (inbox.reviewQueue,
// for the viewer's mailboxes) and the #np-follow-ups post (touchpoints/run.followupItems, for the waiting emails) both
// read it here, so they cannot drift apart. Reads only; no mail is read.
import type { SupabaseClient } from '@supabase/supabase-js'
import { draftRank, emailDone, loadCopies, pickCopy } from '@/lib/mail/email-group'
import { REVIEW_STATUSES } from './rules'

export interface ReviewEmail { id: string; status: string; copyIds: string[] }

/**
 * The emails in Needs review, one entry per email however many mailboxes it reached (email-group.ts): its one draft is
 * in REVIEW_STATUSES and no copy of it is marked done. `id` is the copy that stands for it, `copyIds` all of them.
 */
export async function reviewEmails(db: SupabaseClient, scope: { connectionIds?: string[]; messageIds?: string[] }): Promise<ReviewEmail[]> {
  if ((scope.connectionIds && !scope.connectionIds.length) || (scope.messageIds && !scope.messageIds.length)) return []
  let q = db.from('hub_drafts').select('source_id, connection_id, status').eq('source_table', 'hub_mail_messages').in('status', REVIEW_STATUSES)
  if (scope.connectionIds) q = q.in('connection_id', scope.connectionIds)
  if (scope.messageIds) {
    // a copy's email may hold its draft on another copy
    const asked = await loadCopies(db, scope.messageIds, scope.connectionIds)
    const ids = new Set(scope.messageIds)
    for (const copies of Array.from(asked.values())) for (const c of copies) ids.add(c.id)
    q = q.in('source_id', Array.from(ids))
  }
  const { data, error } = await q.limit(500)
  if (error) throw new Error(`hub_drafts read: ${error.code ?? 'unknown'}`)
  const rows = ((data ?? []) as any[]).filter((r) => !scope.connectionIds || scope.connectionIds.includes(r.connection_id))
  const drafted = Array.from(new Set(rows.map((r) => r.source_id as string)))
  if (!drafted.length) return []
  const copiesOf = await loadCopies(db, drafted, scope.connectionIds)
  const allIds = Array.from(new Set(Array.from(copiesOf.values()).flatMap((g) => g.map((c) => c.id))))
  const { data: every, error: eErr } = await db.from('hub_drafts').select('source_id, status').eq('source_table', 'hub_mail_messages').in('source_id', allIds)
  if (eErr) throw new Error(`hub_drafts read: ${eErr.code ?? 'unknown'}`)
  const statusOf = new Map<string, string>()
  for (const r of (every ?? []) as any[]) if (draftRank(r.status) > draftRank(statusOf.get(r.source_id))) statusOf.set(r.source_id, r.status)

  const out: ReviewEmail[] = []
  const seen = new Set<string>()
  for (const id of drafted) {
    const copies = copiesOf.get(id)
    // a message marked Handled leaves Needs review; its draft row is not touched here
    if (!copies || copies.some((c) => seen.has(c.id))) continue
    for (const c of copies) seen.add(c.id)
    if (emailDone(copies)) continue
    const rep = pickCopy(copies, (x) => statusOf.get(x), null, () => undefined)
    const status = statusOf.get(rep.id)
    if (status && (REVIEW_STATUSES as string[]).includes(status)) out.push({ id: rep.id, status, copyIds: copies.map((c) => c.id) })
  }
  return out
}

/** message id -> its review draft's status, for the emails in Needs review. Asked by message id, every asked copy of
 *  such an email is answered; otherwise there is one entry per email. */
export async function needsReviewOf(db: SupabaseClient, scope: { connectionIds?: string[]; messageIds?: string[] }): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const e of await reviewEmails(db, scope)) {
    if (scope.messageIds) { for (const id of e.copyIds) if (scope.messageIds.includes(id)) out.set(id, e.status) }
    else out.set(e.id, e.status)
  }
  return out
}
