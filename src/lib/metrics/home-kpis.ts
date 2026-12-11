// src/lib/metrics/home-kpis.ts
// "Key numbers to watch" on the Hub home (hub-analytics inbox 012 Part C): eleven cards in four groups, their values,
// statuses and target lines. Pure: the loader (home-kpis-load.ts) reads the data, the route gates it, the page draws it.
//
// Rules:
//   - a card's status comes from statusOf() (targets.ts) against its hub_metric_targets row, as the Growth Dashboard
//     computes it; a card with no target row has no status and shows Cameron's number marked "proposed"
//   - a missing source, or a metric key the registry does not have, is null and reads "No data yet", never 0
//   - the call show rate is null until calls are marked held or missed (show_outcomes)
//   - NP and WNW: where Cameron gave split numbers (click-through rate, cost per new client) a WNW line is shown; it has
//     a value only where the source splits by brand, else it reads "No data yet"
import { METRIC as REGISTRY, targetKind, type MetricDef, type Unit } from './registry'
import { targetFor, type Status, type Target } from './targets'

export const NO_DATA = 'No data yet'
/** Neuro Progeny, the org these numbers belong to (the same id as NP_ORG in src/lib/ads/spend.ts); the admin check is in it. */
export const HOME_KPI_ORG = '00000000-0000-0000-0000-000000000001'
export const KPI_RANGES = ['7', '30', 'month'] as const
export type KpiRange = (typeof KPI_RANGES)[number]
export const RANGE_LABEL: Record<KpiRange, string> = { '7': 'Last 7 days', '30': 'Last 30 days', month: 'This month' }

export const KPI_GROUPS: { title: string; keys: string[] }[] = [
  { title: 'Getting attention', keys: ['ad_ctr', 'cost_per_lead'] },
  { title: 'Turning attention into conversations', keys: ['leads', 'speed_to_lead', 'lead_to_booked_rate', 'webinar_show_rate', 'show_rate'] },
  { title: 'Turning conversations into revenue', keys: ['close_rate', 'cost_per_client', 'revenue'] },
  { title: 'Capacity', keys: ['coaching_capacity_used'] },
]
/** The eleven card keys, in order. */
export const KPI_KEYS = KPI_GROUPS.flatMap((g) => g.keys)
/** Cards that are not Growth Dashboard registry metrics: they come from the Ads data (spend rows, webinar scorecard). */
export const ADS_KEYS = ['ad_ctr', 'webinar_show_rate']

/** Cameron's numbers (hub-analytics inbox 012), shown marked "proposed" on a card with no target row. */
export const PROPOSED_LINE: Record<string, string> = {
  ad_ctr: 'Ideal 5%+ (NP), 6%+ (WNW). Act under 3%.',
  cost_per_lead: 'Ideal $25 or less (Google NP), $5 to $11 (Meta sign-up). Act at 2x.',
  leads: 'At or above the pace set in Targets.',
  speed_to_lead: 'Ideal under 1 hour on workdays. Act over 10 hours.',
  lead_to_booked_rate: 'Ideal 20%+. Act under 10%.',
  webinar_show_rate: 'Ideal 40%+.',
  show_rate: 'Ideal 60%+. Act under 40%.',
  close_rate: 'Ideal 25%+. Act under 15%.',
  cost_per_client: 'Ideal under $500 (NP), under $400 (WNW).',
  revenue: 'Ideal 90%+ of pace.',
  coaching_capacity_used: 'Ideal under 90%. Act over 100%.',
}

export interface KpiLine { label: string; value: number | null }
export interface KpiCard {
  key: string
  value: number | null
  unit: Unit
  status: Status | null
  target_line: string
  proposed: boolean
  lines: KpiLine[]
  note?: string
}
/** The parts of a Growth Dashboard tile (summary.ts TileValue) a card reads. */
export interface TileLike { value: number | null; hidden?: boolean; target?: number; pace?: number; status?: Status }
export interface Counts2 { clicks: number; impressions: number }
export interface CtrIn { meta: Counts2 | null; google_np: Counts2 | null; google_wnw: Counts2 | null }
export interface WebinarIn { label: string; value: number | null; note?: string }

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
/** A percentage with one decimal, or null when there is nothing to divide by. */
export const ratePct = (c: Counts2 | null): number | null => (c && c.impressions > 0 ? Math.round((c.clicks / c.impressions) * 1000) / 10 : null)

export function fmtKpi(v: number | null, unit: Unit): string {
  if (v == null || !Number.isFinite(v)) return NO_DATA
  if (unit === 'usd') return `$${Math.round(v).toLocaleString('en-US')}`
  if (unit === 'pct') return `${Math.round(v * 10) / 10}%`
  if (unit === 'minutes') return v >= 60 ? `${Math.round((v / 60) * 10) / 10} h` : `${Math.round(v)} min`
  return Math.round(v).toLocaleString('en-US')
}

/** One card. A card with no target row has no status and its target line is Cameron's number, marked proposed. */
export function kpiCard(key: string, unit: Unit, value: number | null, target: { line: string; status?: Status } | null, lines: KpiLine[] = [], note?: string): KpiCard {
  const v = finite(value)
  if (!target) return { key, value: v, unit, status: null, target_line: `${PROPOSED_LINE[key] ?? ''} (proposed)`.trim(), proposed: true, lines, note }
  return { key, value: v, unit, status: v == null ? null : target.status ?? null, target_line: target.line, proposed: false, lines, note }
}

/** The range's first and last New York day. */
export function rangeOf(range: KpiRange, today: string, addDays: (d: string, n: number) => string): { from: string; to: string } {
  if (range === 'month') return { from: `${today.slice(0, 8)}01`, to: today }
  return { from: addDays(today, -(Number(range) - 1)), to: today }
}
export const parseRange = (v: unknown): KpiRange => (KPI_RANGES as readonly string[]).includes(String(v)) ? (String(v) as KpiRange) : '30'

/** The target line of a registry metric with a target row: a level is compared directly, a total against its pace. */
function targetLine(def: MetricDef, row: Target, tile: TileLike | undefined): string {
  const t = Number(row.target_value)
  if (targetKind(def) === 'total') {
    const pace = finite(tile?.pace)
    return `Target ${fmtKpi(t, def.unit)} a month${pace != null ? `, pace for this range ${fmtKpi(pace, def.unit)}` : ''}.`
  }
  return `Target ${fmtKpi(t, def.unit)}.`
}

/**
 * The eleven cards in order. tiles: the Growth Dashboard values for the range (null when they could not be read);
 * targets: every hub_metric_targets row; to: the range's last day (the month whose target row is in force).
 */
export function buildCards(tiles: Record<string, TileLike> | null, targets: Target[], to: string, ctr: CtrIn | null, web: WebinarIn | null, metric: Record<string, MetricDef> = REGISTRY): KpiCard[] {
  const missing = (key: string) => kpiCard(key, 'count', null, null, [], 'This metric is not in the Growth Dashboard registry yet.')
  return KPI_KEYS.map((key) => {
    if (key === 'ad_ctr') {
      return kpiCard(key, 'pct', ratePct(ctr?.meta ?? null), null,
        [{ label: 'Google (NP)', value: ratePct(ctr?.google_np ?? null) }, { label: 'WNW (Google)', value: ratePct(ctr?.google_wnw ?? null) }],
        'Meta link click-through rate; Google on its own line.')
    }
    if (key === 'webinar_show_rate') return kpiCard(key, 'pct', web?.value ?? null, null, [], web ? `${web.label}${web.note ? `: ${web.note}` : ''}` : undefined)
    const def = metric[key]
    if (!def) return missing(key)
    const tile = tiles?.[key]
    let value = tile && !tile.hidden ? finite(tile.value) : null
    // the call show rate stays empty until calls are marked held or missed
    if (key === 'show_rate' && !(finite(tiles?.show_outcomes?.value) ?? 0)) value = null
    const row = targetFor(targets, key, to)
    const target = row ? { line: targetLine(def, row, tile), status: tile?.status } : null
    const lines: KpiLine[] = key === 'cost_per_client' ? [{ label: 'WNW', value: null }] : []
    return kpiCard(key, def.unit, value, target, lines, key === 'cost_per_client' ? 'Marketing spend over new paid clients; the Hub does not split it by brand yet.' : undefined)
  })
}
