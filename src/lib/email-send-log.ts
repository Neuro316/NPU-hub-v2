// src/lib/email-send-log.ts
// Server only. The send record for a Compose Email (inbox 028): exactly one email_sends row per send, a failed send
// included, with its error. Needs hub_268 (campaign_id nullable, send_kind, subject, to_email); until it is applied the
// insert fails, is logged, and the send itself is unaffected (that is how it behaved before).
// Service role only: email_sends has RLS that admits campaign rows to the browser, so a one-off row is never browser-visible.
import type { SupabaseClient } from '@supabase/supabase-js'

export interface ComposeSendInfo { contact_id: string; to: string; subject: string }
export interface ComposeSendResult { success: boolean; provider_message_id?: string; error?: string }

const finalRow = (r: ComposeSendResult) => ({
  status: r.success ? 'sent' : 'failed',
  external_message_id: r.provider_message_id || null,
  error_message: r.success ? null : (r.error || 'send failed'),
  sent_at: r.success ? new Date().toISOString() : null,
})

/** Before the send: the row, status queued (production's email_sends_status_check allows queued, sent, delivered, opened, clicked, bounced, complained, failed; not sending). Returns its id, or null when it could not be written (logged). */
export async function claimComposeSend(db: SupabaseClient, info: ComposeSendInfo): Promise<string | null> {
  const { data, error } = await db.from('email_sends')
    .insert({ contact_id: info.contact_id, status: 'queued', send_kind: 'compose', subject: info.subject, to_email: info.to })
    .select('id').single()
  if (error || !data) { console.error(`[email-send-log] claim failed: ${error?.code ?? 'unknown'}`); return null }
  return (data as any).id as string
}

/** After the send: the row ends sent or failed. With no claimed row it writes the whole record now, once. Returns the row id. */
export async function finishComposeSend(db: SupabaseClient, id: string | null, info: ComposeSendInfo, result: ComposeSendResult): Promise<string | null> {
  if (id) {
    const { error } = await db.from('email_sends').update(finalRow(result)).eq('id', id)
    if (error) console.error(`[email-send-log] finish failed: ${error.code ?? 'unknown'}`)
    return id
  }
  const { data, error } = await db.from('email_sends')
    .insert({ contact_id: info.contact_id, send_kind: 'compose', subject: info.subject, to_email: info.to, ...finalRow(result) })
    .select('id').single()
  if (error || !data) { console.error(`[email-send-log] record failed: ${error?.code ?? 'unknown'}`); return null }
  return (data as any).id as string
}
