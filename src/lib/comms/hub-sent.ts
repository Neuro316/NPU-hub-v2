// src/lib/comms/hub-sent.ts
// Server only (service role). Emails the Hub itself sent to a contact, as touches for the contact card's Communications section
// and its Emails count: Compose Emails (email_sends, send_kind compose, status sent) and Send resources emails
// (hub_resource_sends). One touch per send. Reads ids, times, who and a one-line summary only: never a subject or a body.
import type { SupabaseClient } from '@supabase/supabase-js'
import { touch, type Touch } from './privacy'
import type { Subject } from './history'

const LIMIT = 200

export async function hubSentTouches(db: SupabaseClient, s: Subject): Promise<Touch[]> {
  if (!s.ids.length) return []
  const [c, r] = await Promise.all([
    db.from('email_sends').select('id, from_email, sent_by_name, sent_at')
      .in('contact_id', s.ids).eq('send_kind', 'compose')
      .eq('status', 'sent')
      .order('sent_at', { ascending: false }).limit(LIMIT),
    db.from('hub_resource_sends').select('id, from_address, sent_at')
      .in('contact_id', s.ids).order('sent_at', { ascending: false }).limit(LIMIT),
  ])
  const out: Touch[] = []
  if (!c.error) for (const x of (c.data ?? []) as any[]) {
    out.push(touch({ id: `hubsent:compose:${x.id}`, type: 'email', direction: 'out', at: x.sent_at, who: x.sent_by_name ?? null,
      summary: `Email sent from the Hub${x.from_email ? ` (${x.from_email})` : ''}` }))
  }
  if (!r.error) for (const x of (r.data ?? []) as any[]) {
    out.push(touch({ id: `hubsent:resources:${x.id}`, type: 'email', direction: 'out', at: x.sent_at, who: null,
      summary: `Resources email sent from ${x.from_address || 'the Hub'}` }))
  }
  return out
}
