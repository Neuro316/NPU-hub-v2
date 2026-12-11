// src/lib/marketing/live-show.ts
// The step columns hub_253 added to sequence_steps (is_active, timing, anchor_setting, anchor_offset_minutes,
// step_rules), read by the campaign engine (engine.ts) and the held-step Send (approval.ts). Until this module the
// engine read none of them, so a switched-off step was sent like any other (hub-campaigns inbox 021, report 031).
//
// What it decides, per step, before anything is gated, claimed or sent:
//   - is_active false: never sent, at any timing. The enrollment moves past it.
//   - step_rules: only the rules below are understood. A step carrying any other rule (an audience other than every
//     registrant, attendance, wait_for, exclude, ...) is skipped, never sent to everyone, until a runner for that
//     rule exists. The gate already enforces SMS marketing consent, so requires_sms_consent needs nothing more here.
//   - timing 'anchor_offset': due at <org_settings anchor_setting>.start_at plus anchor_offset_minutes. Before that the
//     enrollment waits for it; more than ANCHOR_GRACE_MINUTES after it the step is skipped (late join: a passed step
//     is never sent late). That includes a step the gate deferred (quiet hours) past the grace.
//   - timing 'repeat_after': not run (no runner yet), skipped.
//   - 'delay' and 'at_registration': run when due, as before.
// A test drive (exits.ts isTestDrive) runs an anchored step at once, never waiting and never skipping it as passed,
// the way it already skips every delay; the active, rule and repeat checks still apply.
//
// And three link tokens, per person, from the campaign's live show settings (goal.live_show.anchor_setting, the
// org_settings key, e.g. hub_cyy). A token that cannot be resolved skips the step (engine.ts linkProblem), live or dry
// run, so a text never goes out with a blank where its link should be:
//   {{join_url}}     the contact's contact_attribution.zoom_join_url, else <setting>.join_url (one shared link);
//                    https on a zoom.us host only
//   {{replay_url}}   <setting>.replay_url, https only
//   {{booking_url}}  org_settings discovery_booking_url (the same link as {{discovery_booking_url}}), and only on the
//                    University host, never a third-party booking page
import type { SupabaseClient } from '@supabase/supabase-js'
import { parseBookingUrl } from './links'

export const ANCHOR_GRACE_MINUTES = 30
export const JOIN_TOKEN = '{{join_url}}'
export const REPLAY_TOKEN = '{{replay_url}}'
export const LIVE_BOOKING_TOKEN = '{{booking_url}}'
export const BOOKING_HOST = 'university.neuroprogeny.com'
const SETTING_KEY = /^hub_[a-z0-9_]{1,60}$/
/** step_rules keys this module understands; any other key means the step has a rule nobody runs yet */
const KNOWN_RULES = new Set(['audience', 'requires_sms_consent'])

export interface LiveStep {
  is_active?: boolean | null
  timing?: string | null
  anchor_setting?: string | null
  anchor_offset_minutes?: number | null
  step_rules?: unknown
}

export type StepPlan =
  | { action: 'run' }
  | { action: 'wait'; until: string }
  | { action: 'skip'; reason: 'inactive' | 'rules_unsupported' | 'repeat_unsupported' | 'anchor_passed' }

/** Pure: true when every rule on the step is one this module understands. */
export function rulesUnderstood(raw: unknown): boolean {
  if (raw == null) return true
  if (typeof raw !== 'object' || Array.isArray(raw)) return false
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!KNOWN_RULES.has(k)) return false
    if (k === 'audience' && v !== 'all_registrants') return false
    if (k === 'requires_sms_consent' && typeof v !== 'boolean') return false
  }
  return true
}

/** Pure: the anchor's start, or null when absent or not an ISO time with an offset. */
export function parseAnchor(raw: unknown): Date | null {
  const v = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).start_at : null
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) return null
  const t = Date.parse(v)
  return Number.isFinite(t) ? new Date(t) : null
}

/**
 * Pure: may this step run now? anchorStart is the anchor's start_at (only read for an anchor_offset step; null there
 * means the caller could not read it, and the caller throws before asking).
 */
export function planStep(step: LiveStep, anchorStart: Date | null, now: Date, testDrive = false): StepPlan {
  if (step.is_active === false) return { action: 'skip', reason: 'inactive' }
  if (!rulesUnderstood(step.step_rules)) return { action: 'skip', reason: 'rules_unsupported' }
  if (step.timing === 'repeat_after') return { action: 'skip', reason: 'repeat_unsupported' }
  if (step.timing === 'anchor_offset' && !testDrive) {
    if (!anchorStart || typeof step.anchor_offset_minutes !== 'number') return { action: 'skip', reason: 'anchor_passed' }
    const due = anchorStart.getTime() + step.anchor_offset_minutes * 60_000
    if (now.getTime() < due) return { action: 'wait', until: new Date(due).toISOString() }
    if (now.getTime() > due + ANCHOR_GRACE_MINUTES * 60_000) return { action: 'skip', reason: 'anchor_passed' }
  }
  return { action: 'run' }
}

/** Reads <key>.start_at for an anchored step. A read error, a bad key or a malformed value throws: never sent. */
export async function readAnchor(db: SupabaseClient, orgId: string, key: string | null | undefined): Promise<Date> {
  if (typeof key !== 'string' || !SETTING_KEY.test(key)) throw new Error('anchor setting key is not valid')
  const { data, error } = await db.from('org_settings').select('setting_value').eq('org_id', orgId).eq('setting_key', key).maybeSingle()
  if (error) throw new Error(`anchor read: ${error.code ?? 'unknown'}`)
  const at = parseAnchor((data as any)?.setting_value)
  if (!at) throw new Error(`anchor ${key}.start_at is missing or malformed`)
  return at
}

/** Pure: an https URL, optionally only on the given host (or, with sub, any subdomain of it). */
export function safeUrl(v: unknown, host?: string, sub = false): string | null {
  if (typeof v !== 'string' || v.length > 500 || /["'<>\s]/.test(v)) return null
  try {
    const u = new URL(v)
    if (u.protocol !== 'https:') return null
    if (host && !(u.host === host || (sub && u.host.endsWith(`.${host}`)))) return null
    return v
  } catch { return null }
}

export const joinUrl = (v: unknown) => safeUrl(v, 'zoom.us', true)
export const bookingUrlForLiveShow = (v: string | null) => safeUrl(v, BOOKING_HOST)

/**
 * The live-show links a step's text names, resolved for one person. Returns the links to put in place and, when one
 * cannot be resolved, the problem (join_url_unset, replay_url_unset, booking_url_unset). A read error throws.
 */
export async function liveShowLinks(db: SupabaseClient, a: { orgId: string; contactId: string; goal: unknown; text: string; bookingUrl: () => Promise<string | null> }):
  Promise<{ links: Record<string, string>; problem: string | null }> {
  const links: Record<string, string> = {}
  const wants = (t: string) => a.text.includes(t)
  if (!wants(JOIN_TOKEN) && !wants(REPLAY_TOKEN) && !wants(LIVE_BOOKING_TOKEN)) return { links, problem: null }
  const key = (a.goal as any)?.live_show?.anchor_setting
  let settings: any = null
  if (typeof key === 'string' && SETTING_KEY.test(key)) {
    const { data, error } = await db.from('org_settings').select('setting_value').eq('org_id', a.orgId).eq('setting_key', key).maybeSingle()
    if (error) throw new Error(`live show settings read: ${error.code ?? 'unknown'}`)
    settings = (data as any)?.setting_value ?? null
  }
  let problem: string | null = null
  if (wants(JOIN_TOKEN)) {
    const { data, error } = await db.from('contact_attribution').select('zoom_join_url').eq('contact_id', a.contactId).maybeSingle()
    if (error) throw new Error(`join link read: ${error.code ?? 'unknown'}`)
    const url = joinUrl((data as any)?.zoom_join_url) ?? joinUrl(settings?.join_url)
    if (url) links[JOIN_TOKEN] = url
    else problem = problem ?? 'join_url_unset'
  }
  if (wants(REPLAY_TOKEN)) {
    const url = safeUrl(settings?.replay_url)
    if (url) links[REPLAY_TOKEN] = url
    else problem = problem ?? 'replay_url_unset'
  }
  if (wants(LIVE_BOOKING_TOKEN)) {
    const url = bookingUrlForLiveShow(parseBookingUrl({ url: await a.bookingUrl() }))
    if (url) links[LIVE_BOOKING_TOKEN] = url
    else problem = problem ?? 'booking_url_unset'
  }
  return { links, problem }
}
