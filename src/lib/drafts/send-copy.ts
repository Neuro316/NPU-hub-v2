// src/lib/drafts/send-copy.ts   (hub-ops inbox 015)
// Which mailbox a HELD draft is sent from, for one reviewer, and its text signed for that mailbox. The pane shows it and
// Approve, Edit and Redraft move the draft there first, so what the reviewer reads is what is saved in Gmail.
//   draft_shape.send_box   a mailbox id: the one the email was addressed to. 'any': two of ours were, so the reviewer's
//                          own mailbox. Absent: the draft stays where it is.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { CopyRow } from '@/lib/mail/email-group'
import { signerFor } from './support'
import { signOff } from './rules'

export interface SendBox { id: string; email_address: string; owner_user_id?: string | null; status?: string }
export interface Send {
  /** the mailbox it is sent from, when it can be told */
  box: SendBox | null
  /** set when the draft has to move to another copy of the email */
  move: CopyRow | null
  body: string | null
}

export async function sendCopy(db: SupabaseClient, draft: { connection_id?: string; body?: string | null; draft_shape?: any },
  copies: CopyRow[], boxes: SendBox[], viewerId: string, orgId: string): Promise<Send> {
  const byId = new Map(boxes.map((b) => [b.id, b]))
  const here = byId.get(draft.connection_id ?? '') ?? null
  const stay: Send = { box: here, move: null, body: draft.body ?? null }
  const want = draft.draft_shape?.send_box
  if (!want || !here) return stay
  const target = copies.find((c) => {
    const b = byId.get(c.connection_id)
    return !!b && b.status !== 'error' && b.status !== 'revoked' && (want === 'any' ? b.owner_user_id === viewerId : c.connection_id === want)
  })
  if (!target || target.connection_id === here.id) return stay
  // another copy that already has its own draft (an older duplicate) is never written over
  const { data } = await db.from('hub_drafts').select('source_id').eq('source_table', 'hub_mail_messages').in('source_id', [target.id])
  if (((data ?? []) as any[]).some((r) => r.source_id === target.id)) return stay
  const box = byId.get(target.connection_id)!
  const [from, to] = await Promise.all([signerFor(db, orgId, here.owner_user_id), signerFor(db, orgId, box.owner_user_id)])
  const body = String(draft.body ?? '')
  const tail = signOff(from)
  return { box, move: target, body: body.trimEnd().endsWith(tail) ? body.trimEnd().slice(0, -tail.length) + signOff(to) : body }
}
