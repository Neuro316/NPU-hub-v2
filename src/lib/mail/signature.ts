// src/lib/mail/signature.ts
// Server only. A connected mailbox's own Gmail signature (hub-campaigns inbox 033, shared with Hub Ops inbox 019).
//
// WHAT: Gmail's sendAs entry for the address itself (users.settings.sendAs.get) carries `signature`, the HTML the person
// set in Gmail settings. The Hub reads it through the mailbox's own connection (hub_mail_connections, refresh token in the
// vault) so a Hub-composed email carries the signature Gmail would add. Scopes: the connection holds gmail.modify and
// gmail.send; Gmail documents sendAs.get as accepting gmail.modify, so no new scope is expected. If Google answers 403 the
// result says scope_missing and the composer sends without a signature and says so.
//
// Never throws, never logs a token or the signature text. A signature that cannot be read is { html: null, reason }.
import type { SupabaseClient } from '@supabase/supabase-js'
import { accessTokenFor, refreshTokenFor } from '@/lib/mail/google'

export { withSignature } from '@/lib/mail/signature-html'

export type SignatureReason = 'ok' | 'empty' | 'no_connection' | 'scope_missing' | 'unavailable'
export interface SignatureResult { html: string | null; reason: SignatureReason }

/** Pure: the signature HTML inside a sendAs.get answer, or null when it holds none. */
export function pickSignature(sendAs: unknown): string | null {
  const s = (sendAs as { signature?: unknown } | null)?.signature
  if (typeof s !== 'string') return null
  const visible = s.replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').trim()
  return visible || /<img\b/i.test(s) ? s.trim() : null
}

/** The address's own Gmail signature, read through its active connection in this org. */
export async function readSignature(db: SupabaseClient, orgId: string, address: string): Promise<SignatureResult> {
  const addr = String(address ?? '').trim().toLowerCase()
  if (!addr) return { html: null, reason: 'no_connection' }
  try {
    const { data } = await db.from('hub_mail_connections').select('id').eq('org_id', orgId).eq('status', 'active').ilike('email_address', addr).limit(1)
    const id = (data as { id: string }[] | null)?.[0]?.id
    if (!id) return { html: null, reason: 'no_connection' }
    const access = await accessTokenFor(await refreshTokenFor(db, id))
    const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs/${encodeURIComponent(addr)}`, {
      headers: { Authorization: `Bearer ${access}` }, cache: 'no-store',
    })
    if (res.status === 403) return { html: null, reason: 'scope_missing' }
    if (res.status !== 200) return { html: null, reason: 'unavailable' }
    const sig = pickSignature(await res.json().catch(() => null))
    return sig ? { html: sig, reason: 'ok' } : { html: null, reason: 'empty' }
  } catch {
    return { html: null, reason: 'unavailable' }
  }
}
