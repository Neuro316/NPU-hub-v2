// src/lib/mail/sent-record.ts
// Server only. What the Hub keeps of a Compose Email, and what it shows (hub-campaigns inbox 033).
//
// STORED on the send's email_sends row (hub_272): the full body as sent (signature included), the from address, who pressed
// Send (user id and the name at the time). Written only after a SUCCESSFUL send: a failed send keeps its failed row with
// the error and stores no body, so nothing is shown as sent that was not. Service role only: email_sends admits the browser
// to campaign rows only, so a body is read through GET /api/email/sent, which checks the caller's org.
// Needs hub_272. Until it is applied the update fails, is logged, and the send and its record are unaffected.
import type { SupabaseClient } from '@supabase/supabase-js'
import { sanitizeEmailHtml } from '@/lib/mail/email-html'

export interface SentInfo { from_email: string; body_html: string; sent_by: string | null; sent_by_name: string | null }
export interface SentEmailView {
  id: string; subject: string; to_email: string; from_email: string; sent_by_name: string | null; sent_at: string; html: string
}

/** After the send. Stores the body only when the send succeeded. Returns whether a body was stored. */
export async function recordSentBody(db: SupabaseClient, sendId: string | null, info: SentInfo, success: boolean): Promise<boolean> {
  if (!sendId || !success) return false
  const { error } = await db.from('email_sends').update({
    body_html: info.body_html, from_email: info.from_email, sent_by: info.sent_by, sent_by_name: info.sent_by_name,
  }).eq('id', sendId)
  if (error) { console.error(`[sent-record] body not stored: ${error.code ?? 'unknown'}`); return false }
  return true
}

/** The name shown for who pressed Send: the team profile's display name, else the address, else null. */
export async function senderName(db: SupabaseClient, orgId: string, userId: string): Promise<string | null> {
  const { data } = await db.from('team_profiles').select('display_name, email').eq('org_id', orgId).eq('user_id', userId).limit(1)
  const r = (data as { display_name?: string | null; email?: string | null }[] | null)?.[0]
  return String(r?.display_name ?? '').trim() || String(r?.email ?? '').trim() || null
}

/** A contact's sent Compose emails, newest last, each body rebuilt through the email sanitizer (the body holds merged contact text). */
export async function loadSentEmails(db: SupabaseClient, contactId: string): Promise<SentEmailView[]> {
  const { data, error } = await db.from('email_sends')
    .select('id, subject, to_email, from_email, sent_by_name, sent_at, body_html')
    .eq('contact_id', contactId).eq('send_kind', 'compose').eq('status', 'sent').not('body_html', 'is', null)
    .order('sent_at', { ascending: true }).limit(200)
  if (error) { console.error(`[sent-record] read failed: ${error.code ?? 'unknown'}`); return [] }
  return ((data ?? []) as any[]).map((r) => ({
    id: r.id, subject: r.subject ?? '', to_email: r.to_email ?? '', from_email: r.from_email ?? '',
    sent_by_name: r.sent_by_name ?? null, sent_at: r.sent_at, html: sanitizeEmailHtml(String(r.body_html ?? '')).html,
  }))
}
