// src/lib/ads/klaviyo-webhook.ts
//
// The Klaviyo live feed for Choose Your Year (hub-ingest inbox 015, option (a) in outbox 025): a Klaviyo flow triggered
// by "Added to list Ry8nWX" with one Webhook action posts the new member's profile to POST /api/webhooks/klaviyo-cyy.
// The body is turned into a ONE-ROW Klaviyo CSV and goes through the SAME mapper and writer as the staff CSV import on
// /ads/import (readRows, planImport, writeImport in klaviyo-import.ts). No second mapper.
//
// CONSENT TEXT NEVER COMES FROM THE BODY. The page's form writes cyy_email_notice and cyy_sms_text onto the Klaviyo
// profile from the browser, so a webhook carrying them would be text posted by the browser. They are dropped here,
// with email_state (a member of the list is subscribed, as in the real export, which has no such column), so every grant
// is recorded with the words of its page version (hub_cyy.page_versions, else CYY_PAGE_VERSIONS), picked by
// cyy_registered_at or the cyy_consent_version the page set.
//
// PURE. No database, no network, no logging.
import { HEADER_ALIASES, parseCsv, normHeader, type Field } from '@/lib/ads/klaviyo-import'

/** Fields of the body that are never read: consent text posted by the browser, and the subscription state. */
export const WEBHOOK_DROPPED_FIELDS: readonly Field[] = ['cyy_email_notice', 'cyy_sms_text', 'email_state']

/** The consent-text fields the browser wrote onto the profile; the backfill's CSV loses these columns too. */
export const BROWSER_TEXT_FIELDS: readonly Field[] = ['cyy_email_notice', 'cyy_sms_text']

/** The largest body accepted, in characters. */
export const WEBHOOK_MAX_CHARS = 20_000

const csvCell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)

/** Pure: a body value as text: a string as is, a number or a boolean as text (True, False), anything else empty. */
function asText(v: unknown): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  if (typeof v === 'boolean') return v ? 'True' : 'False'
  return ''
}

/**
 * Pure: the webhook body as a one-row Klaviyo CSV. Keys are matched like the CSV headers (case, spaces and underscores
 * ignored, the same aliases). Unknown keys and the dropped fields are left out. A body that is not an object, or has no
 * email key, is refused with the reason (never a value).
 */
export function webhookCsv(body: unknown): { ok: true; csv: string } | { ok: false; reason: 'not_an_object' | 'no_email' } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, reason: 'not_an_object' }
  const norm = (h: string) => String(h ?? '').toLowerCase().replace(/[\s_]+/g, '')
  const lookup = new Map<string, Field>()
  ;(Object.keys(HEADER_ALIASES) as Field[]).forEach((f) => HEADER_ALIASES[f].forEach((a) => lookup.set(norm(a), f)))
  const got = new Map<Field, string>()
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    const f = lookup.get(norm(k))
    if (!f || WEBHOOK_DROPPED_FIELDS.includes(f) || got.has(f)) continue
    got.set(f, asText(v))
  }
  if (!String(got.get('email') ?? '').trim()) return { ok: false, reason: 'no_email' }
  const fields = Array.from(got.keys())
  return { ok: true, csv: `${fields.join(',')}\n${fields.map((f) => csvCell(got.get(f)!)).join(',')}\n` }
}

/**
 * Pure: a Klaviyo CSV export without its browser-written consent text columns (cyy_email_notice, cyy_sms_text), for the
 * backfill, so the staff import records every grant with its page version's words, exactly as the live webhook does.
 * Every other column, and every row, is kept as it was. Matched like the import's headers.
 */
export function csvWithoutBrowserText(csv: string): string {
  const grid = parseCsv(csv)
  if (!grid.length) return csv
  const drop = new Set<string>(BROWSER_TEXT_FIELDS.flatMap((f) => HEADER_ALIASES[f].map(normHeader)))
  const keep = (grid[0] ?? []).map((h, i) => (drop.has(normHeader(h)) ? -1 : i)).filter((i) => i >= 0)
  return grid.map((r) => keep.map((i) => csvCell(String(r[i] ?? ''))).join(',')).join('\n') + '\n'
}
