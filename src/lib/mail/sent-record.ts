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
  /** compose: a Compose Email (body kept, hub_272). resources: a Send resources email (hub_resource_sends keeps no body, only what went with it). */
  kind: 'compose' | 'resources'
  /** resources only: the names of the files attached and links shared */
  resources: string[]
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

/** The names in a hub_resource_sends attached or linked column ([{id, name, ...}]); anything else is none. */
function namesOf(v: unknown): string[] {
  return Array.isArray(v) ? v.map((x) => String((x as { name?: unknown })?.name ?? '').trim()).filter(Boolean) : []
}

/** A contact's Hub-sent emails from BOTH tables, oldest first: Compose rows (email_sends, body kept) and Send resources rows
 *  (hub_resource_sends: from, to, subject, what was attached or linked, no body). Compose bodies are rebuilt through the sanitizer. */
export async function loadSentEmails(db: SupabaseClient, contactId: string): Promise<SentEmailView[]> {
  const { data, error } = await db.from('email_sends')
    .select('id, subject, to_email, from_email, sent_by_name, sent_at, body_html')
    .eq('contact_id', contactId).eq('send_kind', 'compose').eq('status', 'sent').not('body_html', 'is', null)
    .order('sent_at', { ascending: true }).limit(200)
  if (error) console.error(`[sent-record] read failed: ${error.code ?? 'unknown'}`)
  const compose: SentEmailView[] = error ? [] : ((data ?? []) as any[]).map((r) => ({
    id: r.id, subject: r.subject ?? '', to_email: r.to_email ?? '', from_email: r.from_email ?? '',
    sent_by_name: r.sent_by_name ?? null, sent_at: r.sent_at, html: sanitizeEmailHtml(String(r.body_html ?? '')).html,
    kind: 'compose' as const, resources: [],
  }))
  const { data: rs, error: rErr } = await db.from('hub_resource_sends')
    .select('id, sent_by, from_address, to_address, subject, attached, linked, sent_at')
    .eq('contact_id', contactId).order('sent_at', { ascending: true }).limit(200)
  if (rErr) console.error(`[sent-record] resource sends read failed: ${rErr.code ?? 'unknown'}`)
  const rrows = rErr ? [] : ((rs ?? []) as any[])
  const ids = Array.from(new Set(rrows.map((r) => r.sent_by).filter(Boolean)))
  const { data: people } = ids.length ? await db.from('profiles').select('id, full_name, email').in('id', ids) : { data: [] as any[] }
  const nameOf = (id: string) => { const p = ((people ?? []) as any[]).find((x) => x.id === id); return String(p?.full_name || p?.email || '').trim() || null }
  const resources: SentEmailView[] = rrows.map((r) => ({
    id: r.id, subject: r.subject ?? '', to_email: r.to_address ?? '', from_email: r.from_address ?? '',
    sent_by_name: nameOf(r.sent_by), sent_at: r.sent_at, html: '',
    kind: 'resources' as const, resources: [...namesOf(r.attached), ...namesOf(r.linked)],
  }))
  return [...compose, ...resources].sort((a, b) => (Date.parse(a.sent_at) || 0) - (Date.parse(b.sent_at) || 0))
}
