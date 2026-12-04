// src/lib/ads/capi.ts
// Meta Conversions API: booked discovery calls (Schedule) and purchases (Purchase, with value and USD) from ad_events,
// so Meta's delivery learns toward people who book (Build Plan section 6). SHIPS SWITCHED OFF: nothing is read for
// sending and nothing is sent unless hub_ads.capi_enabled is true, hub_ads.dataset_id is set and
// META_SYSTEM_USER_TOKEN is set. Turning it on is a separate go from Cameron, because it sends a hashed email and
// phone for each event.
//
// Confirmed against Meta's Conversions API docs (Dec 3 2026):
//   https://developers.facebook.com/docs/marketing-api/conversions-api/using-the-api
//     POST https://graph.facebook.com/{API_VERSION}/{PIXEL_ID}/events; up to 1,000 events in data; test_event_code
//     is a top-level field beside data; the token may go in the body (sent there, so it is never in a URL).
//   https://developers.facebook.com/docs/marketing-api/conversions-api/parameters/server-event
//     required: event_name, event_time (unix seconds), action_source, user_data. event_time may be at most 7 days
//     old, or Meta rejects the WHOLE request. action_source 'website' requires client_user_agent and
//     event_source_url, which the Hub does not hold for a booking or a purchase, so both are sent as 'other'
//     ("Conversion happened in a way that is not listed").
//   https://developers.facebook.com/docs/marketing-api/conversions-api/parameters/customer-information-parameters
//     em: trim, lowercase, SHA-256. ph: digits only, no leading zeros, with country code, SHA-256.
//   https://developers.facebook.com/docs/marketing-api/conversions-api/parameters/custom-data
//     Purchase requires value and currency.
//   https://developers.facebook.com/docs/marketing-api/conversions-api/deduplicate-pixel-and-server-events
//     event_id deduplicates against a browser event with the same id and name: the ad_events row id.
//
// PRIVACY: user_data holds ONLY the hashed email and the hashed phone. Never a name, tags, q1, q2, qualifiers,
// booking answers or metadata. custom_data holds value and currency for Purchase and nothing for Schedule.
// WRITES: only ad_events.sent_to_meta_at (ruling, hub-analytics-chat-inbox 002), set only after Meta accepts the batch
// the row was in, and never for a test send.
import { createHash } from 'crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { GRAPH_VERSION, NP_ORG, MetaError, scrub, type MetaErrorInfo } from '@/lib/ads/spend'
import type { HubAds } from '@/lib/ads/roi'

export const CAPI_JOB = 'ads-capi'
export const CAPI_EVENT_NAME = { booked: 'Schedule', enrolled: 'Purchase' } as const
export type CapiEvent = keyof typeof CAPI_EVENT_NAME
export const CAPI_ACTION_SOURCE = 'other'
/** Meta rejects a request holding any event older than 7 days; an hour of margin keeps a batch off that edge. */
export const CAPI_MAX_AGE_MS = 7 * 86_400_000 - 3_600_000
export const CAPI_BATCH = 100
const QUEUE_LIMIT = 1000
const TRIES = 3, BACKOFF_MS = [1_000, 3_000], REQUEST_TIMEOUT_MS = 20_000

// ── pure: normalising, hashing, the payload ───────────────────────────────────────────────────────────────────────

export const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex')

/** Email per Meta: trim and lowercase. null when it is not an address. */
export function normEmail(email: unknown): string | null {
  const e = String(email ?? '').trim().toLowerCase()
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null
}

/** Phone per Meta: digits only, leading zeros removed, with country code (a bare 10-digit number is US, so 1 is added). */
export function normPhone(phone: unknown): string | null {
  const d = String(phone ?? '').replace(/\D/g, '').replace(/^0+/, '')
  if (d.length === 10) return `1${d}`
  return d.length >= 11 && d.length <= 15 ? d : null
}

export interface CapiRow { id: string; contact_id: string; event: string; at: string; value?: number | string | null }
export interface CapiContact { id: string; email?: string | null; phone?: string | null }

/** Why a row cannot become an event (it stays in the queue). */
export type Unsendable = 'no_contact_details' | 'no_value' | 'not_sent_event'

/** One server event, or the reason there is none. Reads only the row and the contact's email and phone. */
export function buildEvent(row: CapiRow, contact: CapiContact | undefined): Record<string, unknown> | Unsendable {
  if (row.event !== 'booked' && row.event !== 'enrolled') return 'not_sent_event'
  const em = normEmail(contact?.email), ph = normPhone(contact?.phone)
  if (!em && !ph) return 'no_contact_details'
  const user_data: Record<string, string[]> = {}
  if (em) user_data.em = [sha256(em)]
  if (ph) user_data.ph = [sha256(ph)]
  const event: Record<string, unknown> = {
    event_name: CAPI_EVENT_NAME[row.event as CapiEvent],
    event_time: Math.floor(Date.parse(row.at) / 1000),
    event_id: row.id,
    action_source: CAPI_ACTION_SOURCE,
    user_data,
  }
  if (row.event === 'enrolled') {
    const value = row.value == null || row.value === '' ? NaN : Number(row.value)
    if (!Number.isFinite(value)) return 'no_value'
    event.custom_data = { value, currency: 'USD' }
  }
  return event
}

// ── sending ───────────────────────────────────────────────────────────────────────────────────────────────────────

type Fetch = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number; json(): Promise<any> }>
type Sleep = (ms: number) => Promise<void>

/** POST one batch. Retries 429, 5xx and timeouts; any other refusal throws MetaError with the text scrubbed. */
async function postBatch(url: string, body: Record<string, unknown>, token: string, fetchImpl: Fetch, sleep: Sleep): Promise<any> {
  let last: MetaErrorInfo | null = null
  const payload = JSON.stringify({ ...body, access_token: token })
  for (let i = 0; i < TRIES; i++) {
    if (i) await sleep(BACKOFF_MS[i - 1] ?? 3_000)
    let res: { status: number; json(): Promise<any> }
    try {
      res = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    } catch (e: any) {
      last = { http: null, code: null, type: e?.name === 'TimeoutError' ? 'timeout' : 'network', subcode: null, message: scrub(String(e?.name ?? 'Error'), token) }
      continue
    }
    const json = await res.json().catch(() => null)
    if (res.status >= 200 && res.status < 300 && json && !json.error) return json
    const err = json?.error ?? {}
    last = {
      http: res.status, code: typeof err.code === 'number' ? err.code : null, type: typeof err.type === 'string' ? err.type : null,
      subcode: typeof err.error_subcode === 'number' ? err.error_subcode : null, message: scrub(String(err.message ?? `HTTP ${res.status}`), token),
    }
    if (res.status === 429 || res.status >= 500) continue
    throw new MetaError(last)
  }
  throw new MetaError(last ?? { http: null, code: null, type: null, subcode: null, message: 'no response' })
}

export interface CapiOpts { orgId?: string; now?: Date; fetchImpl?: Fetch; sleep?: Sleep }
export interface CapiResult { rows: number; detail: Record<string, unknown> }

/** Why nothing may be sent, or null when sending is allowed. Checked before any row is read. */
export function capiBlocked(ads: Pick<HubAds, 'capi_enabled' | 'dataset_id'>, token: string): string | null {
  if (!ads.capi_enabled) return 'capi_enabled is off'
  if (!String(ads.dataset_id ?? '').trim()) return 'dataset_id is empty'
  if (!token.trim()) return 'META_SYSTEM_USER_TOKEN is not set'
  return null
}

/**
 * Sends the queue: booked and enrolled rows of the org with sent_to_meta_at null and at within Meta's age limit,
 * oldest first, in batches. Older rows are left alone. With capi_test_event_code set, the batches go to Test Events
 * and no row is marked.
 */
export async function sendConversions(db: SupabaseClient, ads: HubAds, opts: CapiOpts = {}): Promise<CapiResult> {
  const token = process.env.META_SYSTEM_USER_TOKEN ?? ''
  const blocked = capiBlocked(ads, token)
  if (blocked) return { rows: 0, detail: { skipped: blocked } }

  const orgId = opts.orgId ?? NP_ORG
  const now = opts.now ?? new Date()
  const test = String(ads.capi_test_event_code ?? '').trim()
  const fetchImpl: Fetch = opts.fetchImpl ?? ((url, init) => fetch(url, { ...init, cache: 'no-store' }))
  const sleep: Sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))

  const since = new Date(now.getTime() - CAPI_MAX_AGE_MS).toISOString()
  const { data: queue, error } = await db.from('ad_events').select('id, contact_id, event, at, value')
    .eq('org_id', orgId).in('event', Object.keys(CAPI_EVENT_NAME)).is('sent_to_meta_at', null).gte('at', since)
    .order('at', { ascending: true }).limit(QUEUE_LIMIT)
  if (error) throw new Error(`ad_events read: ${error.code ?? 'unknown'}`)
  const rows = (queue ?? []) as CapiRow[]

  const ids = Array.from(new Set(rows.map((r) => r.contact_id)))
  const contacts = new Map<string, CapiContact>()
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error: cErr } = await db.from('contacts').select('id, email, phone').in('id', ids.slice(i, i + 200))
    if (cErr) throw new Error(`contacts read: ${cErr.code ?? 'unknown'}`)
    for (const c of (data ?? []) as CapiContact[]) contacts.set(c.id, c)
  }

  const unsendable: Record<string, number> = {}
  const ready: { id: string; event: Record<string, unknown> }[] = []
  for (const r of rows) {
    const e = buildEvent(r, contacts.get(r.contact_id))
    if (typeof e === 'string') unsendable[e] = (unsendable[e] ?? 0) + 1
    else ready.push({ id: r.id, event: e })
  }

  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(String(ads.dataset_id).trim())}/events`
  let sent = 0, marked = 0, batches = 0
  let metaError: MetaErrorInfo | null = null
  for (let i = 0; i < ready.length; i += CAPI_BATCH) {
    const batch = ready.slice(i, i + CAPI_BATCH)
    let ok = false
    try {
      await postBatch(url, { data: batch.map((b) => b.event), ...(test ? { test_event_code: test } : {}) }, token, fetchImpl, sleep)
      ok = true
    } catch (e) {
      if (e instanceof MetaError) metaError = e.info
      else throw e
    }
    if (ok && !test) {
      const { error: uErr } = await db.from('ad_events').update({ sent_to_meta_at: now.toISOString() })
        .in('id', batch.map((b) => b.id)).is('sent_to_meta_at', null)
      if (uErr) throw new Error(`ad_events mark: ${uErr.code ?? 'unknown'}`)
      marked += batch.length
    }
    if (!ok) break
    batches++; sent += batch.length
  }
  return {
    rows: sent,
    detail: { queued: rows.length, sent, marked, batches, test: !!test, unsendable, ...(metaError ? { meta_error: metaError } : {}) },
  }
}
