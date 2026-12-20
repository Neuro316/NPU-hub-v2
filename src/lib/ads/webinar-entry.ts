// src/lib/ads/webinar-entry.ts
// One webinar's scorecard entry (src/lib/ads/roi.ts scorecard), built from the database. Moved out of the Ads route
// (/api/analytics/ads) unchanged so the home KPIs (/api/metrics/home-kpis) read the same show rate through the same
// roi.ts functions instead of calling the Ads route. Reads the webinar's settings key, its pipeline cards, then only
// those contacts, their contact_attribution, ad_events and outbound call_logs, and NP Meta spend up to the start date.
// Writes nothing. Never calls hub_contact_facts or loadSamePerson.
import type { SupabaseClient } from '@supabase/supabase-js'
import { nyParts } from '@/lib/notify/rules'
import { NP_ORG } from '@/lib/ads/spend'
import { registrationTouches, readTestEmails } from '@/lib/ads/registrations'
import {
  webinarSpend, scorecard, scoreState, speedToFirstCall, SCORE_EVENTS,
  type HubAds, type Webinar, type Scorecard, type ScoreState, type WebinarSpend, type DatedSpend,
  type ScoreContact, type ScoreAttribution, type ScoreEvent, type CallRow, type Speed,
} from '@/lib/ads/roi'
import { eventsForCampaign } from '@/lib/campaigns/attribute'

const PAGE = 1000
const MAX_ROWS = 50_000
const CHUNK = 200
const chunked = <T,>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) => xs.slice(i * CHUNK, (i + 1) * CHUNK))

/** Every row of a paged read, up to MAX_ROWS (the same paging as the Ads route). */
async function readAll<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>): Promise<{ rows: T[]; truncated: boolean }> {
  const rows: T[] = []
  for (let from = 0; from < MAX_ROWS; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1)
    if (error) throw new Error(`read: ${error.code ?? 'unknown'}`)
    rows.push(...(data ?? []))
    if ((data?.length ?? 0) < PAGE) return { rows, truncated: false }
  }
  return { rows, truncated: true }
}

class Unavailable extends Error {}

export type ScorecardEntry = {
  key: string; label: string; show_rate_target: number; start_at: string | null
} & (
  | { state: 'unavailable'; reason: string }
  | ({ state: ScoreState; webinar_spend: WebinarSpend; speed: Speed } & Scorecard)
)

export async function webinarEntry(db: SupabaseClient, w: Webinar, ads: HubAds): Promise<ScorecardEntry> {
  const head = { key: w.key, label: w.label, show_rate_target: w.showRateTarget }
  let startAt: string | null = null
  try {
    const step = async <T,>(what: string, p: PromiseLike<{ data: T | null; error: any }>): Promise<T | null> => {
      const { data, error } = await p
      if (error) throw new Unavailable(`The ${what} could not be read.`)
      return data
    }
    const cfg = await step('settings', db.from('org_settings').select('setting_value').eq('org_id', NP_ORG).eq('setting_key', w.settingsKey).maybeSingle())
    const raw = (cfg as any)?.setting_value?.start_at
    if (typeof raw !== 'string' || !Number.isFinite(Date.parse(raw))) throw new Unavailable(`${w.settingsKey} or its start_at is missing.`)
    startAt = raw
    const lastDate = w.adEnd ?? nyParts(new Date(raw)).date

    const pipe = await step('pipeline', db.from('pipelines').select('id').eq('org_id', NP_ORG).eq('legacy_key', w.pipelineKey).is('archived_at', null).maybeSingle())
    const pipelineId = (pipe as any)?.id as string | undefined
    if (!pipelineId) throw new Unavailable(`The pipeline ${w.pipelineKey} is missing.`)

    const read = async <T,>(what: string, page: (a: number, b: number) => PromiseLike<{ data: T[] | null; error: any }>) => {
      try { return (await readAll<T>(page)).rows } catch { throw new Unavailable(`The ${what} could not be read.`) }
    }
    const spendRows = await read<DatedSpend>('spend', (a, b) => {
      let q = db.from('ad_spend_daily')
        .select('date, campaign_name, adset_name, ad_name, spend, impressions, link_clicks, leads_reported')
        .eq('org_id', NP_ORG).eq('platform', 'meta').lte('date', lastDate)
      if (w.adStart) q = q.gte('date', w.adStart)
      return q.order('id').range(a, b)
    })
    // a campaign that names its Meta campaign counts only that spend (two workshops can run in the same days)
    const only = String((cfg as any)?.setting_value?.meta_campaign_match ?? '').trim().toLowerCase()
    const spend = webinarSpend(only ? spendRows.filter((r) => String(r.campaign_name ?? '').toLowerCase().includes(only)) : spendRows, ads, lastDate, w.adStart ?? null)

    const cards = await read<{ contact_id: string }>('pipeline cards', (a, b) => db.from('contact_pipeline_positions')
      .select('contact_id').eq('org_id', NP_ORG).eq('pipeline_id', pipelineId).order('contact_id').range(a, b))
    const ids = Array.from(new Set(cards.map((c) => c.contact_id)))
    const contacts: ScoreContact[] = [], attribution: ScoreAttribution[] = [], events: ScoreEvent[] = [], calls: CallRow[] = []
    for (const ch of chunked(ids)) {
      const [c, a, e, k] = await Promise.all([
        read<ScoreContact>('contacts', (x, y) => db.from('contacts').select('id, email, phone, custom_fields, tags').in('id', ch).order('id').range(x, y)),
        read<ScoreAttribution>('attribution', (x, y) => db.from('contact_attribution')
          .select('contact_id, source, first_touch_at, ad_name, adset_name, utm_content, created_at, zoom_registrant_id, q2').in('contact_id', ch).order('contact_id').range(x, y)),
        read<ScoreEvent & { source: string }>('events', (x, y) => db.from('ad_events').select('contact_id, event, source, at, value, external_id, metadata, created_at')
          .in('contact_id', ch).in('event', ['lead', ...SCORE_EVENTS]).order('id').range(x, y)),
        read<CallRow>('calls', (x, y) => db.from('call_logs').select('contact_id, started_at')
          .eq('direction', 'outbound').in('contact_id', ch).order('id').range(x, y)),
      ])
      contacts.push(...c); attribution.push(...a); events.push(...e); calls.push(...k)
    }
    // registrants are contacts with a registration record, credited to the source of the earliest one
    const mine = eventsForCampaign(events as (ScoreEvent & { source: string })[], w.key, w.otherMeetings ?? [])
    const touches = registrationTouches(contacts, attribution, mine,
      { testEmails: readTestEmails((cfg as any)?.setting_value?.test_emails) })
    const card = scorecard(contacts, touches, mine, ads.attribution_window_days, spend, ads)
    const now = new Date()
    const speed = speedToFirstCall(contacts, touches, mine, calls, now)
    const state = scoreState(card.row.registrants, card.row.attendees, startAt, now)
    return { ...head, start_at: startAt, state, webinar_spend: spend, speed, ...card }
  } catch (e) {
    return { ...head, start_at: startAt, state: 'unavailable', reason: e instanceof Unavailable ? e.message : 'The scorecard could not be built.' }
  }
}
