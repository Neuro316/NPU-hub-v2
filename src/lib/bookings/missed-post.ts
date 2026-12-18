// src/lib/bookings/missed-post.ts
// A discovery call Zoom marked missed posts one line in #np-follow-ups (Shane, Dec 17 2026, about 3:47 PM CST). This
// replaces the old missed wiring: no booking_no_show event, no sequence, no task and no urgent alert.
//
//   reads   hub_booking_attendance (missed, not yet posted), nr_bookings, hub_booking_syncs (the contact), contacts
//   posts   ONE Slack message per run through the Hub's Slack app (touchpoints/slack-channel), one line per booking
//   when    nothing before 8 AM ET; overnight items are in the first post after 8
//   once    missed_posted_at (hub_269) is claimed before the post, so a re-run or a second run finds nothing to claim;
//           a post Slack refuses releases the claim and the next run tries again
//   skips   a booking the University no longer shows as confirmed: a person's mark (arrived, no_show) or a
//           cancellation wins, and a person's no_show still fires booking_no_show in the lifecycle scan
// Logs and job_runs carry counts and codes only. Until hub_269 is applied the read fails and nothing is posted.
import type { SupabaseClient } from '@supabase/supabase-js'
import { DIGEST_HOUR_ET, nyDayHour } from '@/lib/touchpoints/rules'

/** #np-follow-ups (private), the channel of the text alerts. */
export const MISSED_CHANNEL = 'C0CM32JD6BS'
const HUB = 'https://hub.neuroprogeny.com'
const MAX_POST = 20
const LOOKBACK_DAYS = 7

export interface MissedCounts { pending: number; posted: number; skipped: number; waiting_8am: number; failed: number }
export interface MissedLine { name: string; startsAt: string; contactId: string | null }

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const whenEt = (iso: string) => `${new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(iso))} ET`

/** Pure: one line per missed call. */
export function missedText(lines: MissedLine[]): string {
  return lines.map((l) => {
    const link = l.contactId ? ` · <${HUB}/crm/contacts?id=${encodeURIComponent(l.contactId)}|Open the contact>` : ''
    return `${escape(l.name)} did not show for their discovery call, ${whenEt(l.startsAt)}${link}`
  }).join('\n')
}

export async function runMissedPost(
  db: SupabaseClient,
  post: (orgId: string, channel: string, text: string) => Promise<{ ok: boolean; code: string | null }>,
  nowMs: number = Date.now(),
): Promise<MissedCounts> {
  const counts: MissedCounts = { pending: 0, posted: 0, skipped: 0, waiting_8am: 0, failed: 0 }
  const since = new Date(nowMs - LOOKBACK_DAYS * 86_400_000).toISOString()
  const { data, error } = await db.from('hub_booking_attendance').select('booking_id, org_id')
    .eq('outcome', 'missed').is('missed_posted_at', null).gte('decided_at', since).order('decided_at', { ascending: true }).limit(MAX_POST)
  if (error) throw new Error(`missed read ${error.code ?? 'unknown'}`)
  const rows = (data ?? []) as Array<{ booking_id: string; org_id: string }>
  counts.pending = rows.length
  if (!rows.length) return counts
  if (nyDayHour(nowMs).hour < DIGEST_HOUR_ET) { counts.waiting_8am = rows.length; return counts }

  const ids = rows.map((r) => r.booking_id)
  const read = async (table: string, cols: string, key: string, vals: string[]): Promise<any[]> => {
    if (!vals.length) return []
    const { data: d, error: e } = await db.from(table).select(cols).in(key, vals)
    if (e) throw new Error(`${table} ${e.code ?? 'unknown'}`)
    return (d ?? []) as any[]
  }
  const books = new Map((await read('nr_bookings', 'id, status, starts_at', 'id', ids)).map((b) => [b.id, b]))
  const contactOf = new Map((await read('hub_booking_syncs', 'booking_id, contact_id', 'booking_id', ids)).map((s) => [s.booking_id, s.contact_id as string | null]))
  const contacts = new Map((await read('contacts', 'id, first_name, last_name, merged_into_id', 'id', Array.from(contactOf.values()).filter(Boolean) as string[])).map((c) => [c.id, c]))

  for (const orgId of Array.from(new Set(rows.map((r) => r.org_id)))) {
    const claimed: string[] = []
    const lines: MissedLine[] = []
    for (const r of rows.filter((x) => x.org_id === orgId)) {
      const b = books.get(r.booking_id)
      // not confirmed any more: a person decided it; no contact yet: the booking sync has not placed it, try later
      const contactId = contactOf.get(r.booking_id) ?? null
      const c = contactId ? contacts.get(contactId) : null
      if (!b || b.status !== 'confirmed' || !c) { counts.skipped++; continue }
      const { data: got, error: cErr } = await db.from('hub_booking_attendance').update({ missed_posted_at: new Date(nowMs).toISOString() })
        .eq('booking_id', r.booking_id).is('missed_posted_at', null).select('booking_id')
      if (cErr) throw new Error(`missed claim ${cErr.code ?? 'unknown'}`)
      if (!got?.length) continue
      claimed.push(r.booking_id)
      const name = [c.first_name, c.last_name].filter(Boolean).join(' ').trim() || 'A guest'
      lines.push({ name, startsAt: b.starts_at, contactId: c.merged_into_id ?? c.id })
    }
    if (!claimed.length) continue
    const res = await post(orgId, MISSED_CHANNEL, missedText(lines)).catch(() => ({ ok: false, code: 'post_threw' }))
    if (res.ok) { counts.posted += claimed.length; continue }
    counts.failed += claimed.length
    console.error(`[missed-post] post failed: ${res.code ?? 'unknown'}`)
    const { error: uErr } = await db.from('hub_booking_attendance').update({ missed_posted_at: null }).in('booking_id', claimed)
    if (uErr) console.error(`[missed-post] claim release failed: ${uErr.code ?? 'unknown'}`)
  }
  return counts
}
