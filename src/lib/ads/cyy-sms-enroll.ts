// src/lib/ads/cyy-sms-enroll.ts
//
// Enroll at sign-up (hub-campaigns inbox 023, change B, Shane's go Dec 11 2026 11:13 AM ET). When a Choose Your Year
// sign-up's SMS marketing grant from the page's text box (or a Choose Your Year Meta form's SMS box) has just been
// recorded, the contact is enrolled at once in the Choose Your Year text campaign, with THE call the scheduled G8 run
// makes: public.enroll(contact, campaign, 'manual:cyy_sms_2026_12', contact_id). The same source key and event id make a
// second call, and any G8 rerun, a duplicate that starts nothing.
//
// The campaign comes from one setting, org_settings hub_cyy.sms_campaign_id, never a constant: absent, nobody is enrolled.
// Nobody is enrolled unless that campaign is in this org, active and live_enabled; never a staff test (isStaffTest with
// hub_cyy.test_emails and the sign-up's utm_source) and never a quarantined record (tag quarantine:test-record).
//
// A failure is logged (codes only) and never thrown: an enroll problem never fails the webhook or the import that called.
// Nothing is sent here; the campaign engine sends C2 on its next run (every 5 minutes) through the gate.
import { activeSettingsKey, activeCampaignKey, FIRST_CAMPAIGN_KEY, UNASSIGNED_KEY } from '@/lib/campaigns/active'
import type { SupabaseClient } from '@supabase/supabase-js'
import { isStaffTest, readTestEmails } from '@/lib/ads/registrations'

/** The source key G8 uses; the event id is the contact id, so each person is enrolled once. */
export const CYY_SMS_SOURCE_KEY = 'manual:cyy_sms_2026_12'
/** Each later campaign has its own source key, so a Dec 15 enrolment never counts as this one's duplicate. */
export const smsSourceKey = () => { const k = activeCampaignKey(); return !k || k === FIRST_CAMPAIGN_KEY ? CYY_SMS_SOURCE_KEY : `manual:cyy_sms_${k}` }
/** The org_settings key and the key inside it that names the campaign. */
export const CYY_SETTINGS_KEY = 'hub_cyy'
export const CYY_SMS_CAMPAIGN_FIELD = 'sms_campaign_id'
/** The quarantine tag (src/lib/lead-alerts/sources.ts TEST_TAG). */
export const QUARANTINE_TAG = 'quarantine:test-record'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TAG = '[cyy-sms-enroll]'

export type EnrollOutcome = 'enrolled' | 'duplicate' | 'no_setting' | 'setting_malformed' | 'campaign_off' | 'staff_test'
  | 'quarantined' | 'not_enrolled' | 'error'

/** Pure: the campaign id named by hub_cyy.sms_campaign_id: null when absent, 'malformed' when it is not a uuid. */
export function readSmsCampaignId(hubCyy: Record<string, unknown> | null | undefined): string | null | 'malformed' {
  const v = hubCyy?.[CYY_SMS_CAMPAIGN_FIELD]
  if (v === undefined || v === null || v === '') return null
  return typeof v === 'string' && UUID.test(v.trim()) ? v.trim().toLowerCase() : 'malformed'
}

/** Pure: whether a just-recorded grant is the SMS marketing grant that enrolls. */
export const isSmsMarketingGrant = (g: { channel: string; kind: string }) => g.channel === 'sms' && g.kind === 'marketing'

type Ready = { campaignId: string; testEmails: string[] } | { skip: EnrollOutcome }

/**
 * One enroller per write run: the setting and the campaign are read once, on the first grant, and reused for the rest
 * of the run. Call it after each SMS marketing grant is recorded. Never throws.
 */
export function cyySmsEnroller(db: SupabaseClient, orgId: string) {
  let ready: Promise<Ready> | null = null
  const load = async (): Promise<Ready> => {
    // a sign-up nobody can place is enrolled in nothing (its settings read is Dec 15's)
    if (activeCampaignKey() === UNASSIGNED_KEY) return { skip: 'no_setting' }
    const { data: row, error } = await db.from('org_settings').select('setting_value').eq('org_id', orgId).eq('setting_key', activeSettingsKey()).maybeSingle()
    if (error) throw new Error(`org_settings ${error.code ?? 'unknown'}`)
    const hub = ((row as any)?.setting_value ?? null) as Record<string, unknown> | null
    const id = readSmsCampaignId(hub)
    if (id === null) return { skip: 'no_setting' }
    if (id === 'malformed') return { skip: 'setting_malformed' }
    const { data: camp, error: cErr } = await db.from('funnel_campaigns').select('id, org_id, status, live_enabled').eq('id', id).maybeSingle()
    if (cErr) throw new Error(`funnel_campaigns ${cErr.code ?? 'unknown'}`)
    if (!camp || (camp as any).org_id !== orgId || (camp as any).status !== 'active' || (camp as any).live_enabled !== true) return { skip: 'campaign_off' }
    return { campaignId: id, testEmails: readTestEmails(hub?.test_emails) }
  }
  return async function enrollAfterSmsGrant(contactId: string, signup: { utmSource?: string | null } = {}): Promise<EnrollOutcome> {
    try {
      ready = ready ?? load()
      const r = await ready
      if ('skip' in r) return r.skip
      const { data: c, error: kErr } = await db.from('contacts').select('id, email, tags').eq('id', contactId).maybeSingle()
      if (kErr) throw new Error(`contacts ${kErr.code ?? 'unknown'}`)
      if (!c) return 'not_enrolled'
      if (isStaffTest((c as any).email, { testEmails: r.testEmails, utmSource: signup.utmSource ?? null })) return 'staff_test'
      if (Array.isArray((c as any).tags) && (c as any).tags.includes(QUARANTINE_TAG)) return 'quarantined'
      const { data, error } = await db.rpc('enroll', { p_contact: contactId, p_campaign: r.campaignId, p_source_key: smsSourceKey(), p_event_id: contactId })
      if (error) throw new Error(`enroll ${error.code ?? 'unknown'}`)
      const res = (data ?? {}) as { enrolled?: boolean; reason?: string }
      const outcome: EnrollOutcome = res.enrolled ? 'enrolled' : res.reason === 'duplicate_event' || res.reason === 'duplicate_event_race' ? 'duplicate' : 'not_enrolled'
      console.info(`${TAG} outcome=${outcome}${outcome === 'not_enrolled' ? ` reason=${String(res.reason ?? 'none').slice(0, 40)}` : ''}`)
      return outcome
    } catch (e) {
      ready = null
      console.error(`${TAG} failed: ${String((e as Error)?.message ?? 'unknown').slice(0, 80)}`)
      return 'error'
    }
  }
}
