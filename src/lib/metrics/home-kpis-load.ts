// src/lib/metrics/home-kpis-load.ts
// Reads the data behind "Key numbers to watch" (home-kpis.ts) with the service role, for /api/metrics/home-kpis only.
//   - the Growth Dashboard values and targets for the range: summarize() (hub_metrics_daily, hub_metric_targets)
//   - the ad click-through rate: ad_spend_daily for Neuro Progeny. Meta: link clicks over impressions of the campaigns
//     the Ads page counts (hub_ads include and exclude lists). Google (platform 'google', once its import runs):
//     clicks over impressions, NP and WNW apart by the customer id at the head of ad_id (the two env ids)
//   - the webinar show rate: the latest webinar's scorecard (src/lib/ads/webinar-entry.ts, the roi.ts functions)
// Each source that fails to read is null, so its card reads "No data yet"; the rest still load. Writes nothing.
// Never calls hub_contact_facts or loadSamePerson.
import type { SupabaseClient } from '@supabase/supabase-js'
import { summarize } from './summary'
import { nyDay, addDays } from './dates'
import { buildCards, rangeOf, type KpiRange, type KpiCard, type CtrIn, type Counts2, type WebinarIn } from './home-kpis'
import type { Target } from './targets'
import { NP_ORG } from '@/lib/ads/spend'
import { parseHubAds, spendTables, type SpendLike } from '@/lib/ads/roi'
import { loadCampaigns, chooseCampaign, chooseView, dropdownOrder, ALL_CAMPAIGNS, type Campaign } from '@/lib/campaigns/campaigns'
import { campaignEntry } from '@/lib/campaigns/entry'

const PAGE = 1000
const MAX_ROWS = 50_000
async function readAll<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>): Promise<T[]> {
  const rows: T[] = []
  for (let from = 0; from < MAX_ROWS; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1)
    if (error) throw new Error(`read: ${error.code ?? 'unknown'}`)
    rows.push(...(data ?? []))
    if ((data?.length ?? 0) < PAGE) break
  }
  return rows
}
const n = (v: unknown) => { const x = Number(v ?? 0); return Number.isFinite(x) ? x : 0 }
const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '')

async function hubAds(db: SupabaseClient) {
  const { data, error } = await db.from('org_settings').select('setting_value').eq('org_id', NP_ORG).eq('setting_key', 'hub_ads').maybeSingle()
  if (error) throw new Error('settings')
  return parseHubAds((data as any)?.setting_value)
}

async function adCtr(db: SupabaseClient, from: string, to: string, ads: ReturnType<typeof parseHubAds>): Promise<CtrIn> {
  const meta = await readAll<SpendLike>((a, b) => db.from('ad_spend_daily')
    .select('campaign_name, adset_name, ad_name, spend, impressions, link_clicks, leads_reported')
    .eq('org_id', NP_ORG).eq('platform', 'meta').gte('date', from).lte('date', to).order('id').range(a, b))
  const t = spendTables(meta, ads)
  const m: Counts2 = { clicks: t.totals.link_clicks + t.baselineTotal.link_clicks, impressions: t.totals.impressions + t.baselineTotal.impressions }
  const google = await readAll<{ ad_id: string; clicks: number | string; impressions: number | string }>((a, b) => db.from('ad_spend_daily')
    .select('ad_id, clicks, impressions').eq('org_id', NP_ORG).eq('platform', 'google').gte('date', from).lte('date', to).order('id').range(a, b))
  const np = digits(process.env.GOOGLE_ADS_CUSTOMER_ID_NP), wnw = digits(process.env.GOOGLE_ADS_CUSTOMER_ID_WNW)
  const sum = (id: string): Counts2 | null => {
    if (!id) return null
    const rows = google.filter((r) => String(r.ad_id ?? '').split(':')[0] === id)
    return rows.length ? { clicks: rows.reduce((s, r) => s + n(r.clicks), 0), impressions: rows.reduce((s, r) => s + n(r.impressions), 0) } : null
  }
  return { meta: meta.length ? m : null, google_np: sum(np), google_wnw: sum(wnw) }
}

async function webinarShow(db: SupabaseClient, ads: ReturnType<typeof parseHubAds>, c: Campaign): Promise<WebinarIn | null> {
  const e = await campaignEntry(db, c, ads)
  const label = e.frozen_at ? `${c.label} (frozen)` : c.label
  if (e.state === 'unavailable') return { label, value: null, note: e.reason }
  if (e.state !== 'ready') return { label, value: null, note: 'fills in after the attendance import' }
  const r = e.row.show_rate
  return { label, value: r == null ? null : Math.round(r * 1000) / 10 }
}

/** All campaigns: no single show rate, so each campaign's own, against its own target, in the note. */
async function webinarShowAll(db: SupabaseClient, ads: ReturnType<typeof parseHubAds>, list: Campaign[]): Promise<WebinarIn> {
  const each = await Promise.all(list.map(async (c) => ({ c, w: await webinarShow(db, ads, c).catch(() => null) })))
  return { label: 'All campaigns', value: null, note: each.map(({ c, w }) => `${w?.label ?? c.label} ${w?.value == null ? 'no show rate yet' : `${w.value}%`} (target ${Math.round(c.showRateTarget * 100)}%)`).join('; ') }
}

export interface HomeCampaigns { campaign: string; campaigns: { key: string; label: string; status: string }[] }

/** campaignKey is ?campaign= (unknown or empty: the current campaign). The campaign list never fails the cards. */
export async function loadHomeKpis(db: SupabaseClient, range: KpiRange, now = new Date(), campaignKey: string | null = null): Promise<{ range: KpiRange; from: string; to: string; cards: KpiCard[] } & HomeCampaigns> {
  const today = nyDay(now)
  const { from, to } = rangeOf(range, today, addDays)
  const ads = await hubAds(db).catch(() => null)
  const camps = await loadCampaigns(db, NP_ORG)
  const view = chooseView(camps.campaigns, campaignKey, now)
  const chosen = chooseCampaign(camps.campaigns, view, now)
  const [sum, ctr, web] = await Promise.all([
    summarize(db, from, to, today).catch(() => null),
    ads ? adCtr(db, from, to, ads).catch(() => null) : Promise.resolve(null),
    ads ? (view === ALL_CAMPAIGNS ? webinarShowAll(db, ads, dropdownOrder(camps.campaigns)) : webinarShow(db, ads, chosen)).catch(() => null) : Promise.resolve(null),
  ])
  return {
    range, from, to, cards: buildCards(sum?.metrics ?? null, (sum?.targets ?? []) as Target[], to, ctr, web),
    campaign: view, campaigns: dropdownOrder(camps.campaigns).map((c) => ({ key: c.key, label: c.label, status: c.status })),
  }
}
