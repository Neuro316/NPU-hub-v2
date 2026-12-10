// The two CSV exports on the Ads page, for the Friday report ("the numbers quoted from the dashboard and the file name
// of the export"). Built in the browser from the data already on the page; escaping is csvCell/toCsv in roi.ts.
// Each file opens with two metadata lines as ordinary cells (range and dates, export time in New York, newest import,
// include and exclude lists, the spend the exclude list left out of the range), then the column header, then the rows.
import { toCsv, type AdLine, type NoLeadFlag, type WorkbookDownloads, type WorkbookBucket } from '@/lib/ads/roi'
import { broadcastCsvLines, BROADCAST_CSV_HEAD, BROADCAST_WINDOW_DAYS, type BroadcastRow } from '@/lib/ads/broadcasts'
import { STATE_LABEL, type ScorecardEntry } from './scorecard'
import { SPEND_NOT_IMPORTED, WAITING_ON_IMPORT, type OutcomeCells, type GoogleCells } from '@/lib/ads/outcomes'

interface SpendLine {
  spend: number; impressions: number; link_ctr: number | null; hold_rate: number | null; frequency: number | null
  leads_reported: number; cost_per_lead: number | null
  /** ad-days where Meta reported more link clicks than clicks (roi.ts Line) */
  link_over_clicks: number
}
export interface ExportData {
  range: number; since: string; until: string
  settings: { campaign_name_include: string[]; campaign_name_exclude: string[] }
  left_out: { amount: number; campaigns: number }
  no_leads: NoLeadFlag[]
  workbook?: ({ state: 'ready' } & WorkbookDownloads) | { state: 'unavailable'; reason: string }
  outcomes?: OutcomesBlock
  status: { lastImportedAt: string | null }
  hooks: (SpendLine & { row: string })[]; totals: SpendLine
  ads: AdLine[]
  scorecard: ScorecardEntry[]
  broadcasts?: { state: 'ready'; rows: BroadcastRow[] } | { state: 'unavailable'; reason: string }
}
type Cell = string | number | null

/** /api/analytics/ads outcomes: calls, enrolments, costs and lead-to-call by first touch (src/lib/ads/outcomes.ts). */
export type OutcomesBlock = { state: 'unavailable'; reason: string } | {
  state: 'ready'
  hooks: Record<string, OutcomeCells>; organic: OutcomeCells; total: OutcomeCells
  ads: Record<string, OutcomeCells>
  google: GoogleCells[]
  google_spend?: { imported: boolean; np_spend: number; wnw_spend: number; other_spend: number; brands: Record<string, 'np' | 'wnw'> }
  wnw_left_out: number
  google_unrecognised?: number
}

export const OUTCOME_HEAD = ['Calls booked', 'Cost per call ($)', 'Enrolments', 'Cost per enrolment ($)', 'Lead-to-call rate (%)', 'Hub leads']
/** The outcome cells as words where words are meant: a dash is an empty cell, never 0. */
export function outcomeCsv(o: OutcomesBlock | undefined, c: OutcomeCells | null | undefined): Cell[] {
  if (!o || o.state !== 'ready') return ['unavailable', 'unavailable', 'unavailable', 'unavailable', 'unavailable', 'unavailable']
  if (!c) return [0, null, 0, null, null, 0]
  const cost = (v: OutcomeCells['cost_per_call']): Cell => (v === SPEND_NOT_IMPORTED ? SPEND_NOT_IMPORTED : money(v))
  return [c.calls, cost(c.cost_per_call), c.enrolments, cost(c.cost_per_enrolment),
    c.lead_to_call === WAITING_ON_IMPORT ? WAITING_ON_IMPORT : pct(c.lead_to_call), c.hub_leads]
}

const money = (v: number | null | undefined): Cell => (v == null ? null : Math.round(v * 100) / 100)
const pct = (v: number | null | undefined): Cell => (v == null ? null : Math.round(v * 10000) / 100)
const dec = (v: number | null | undefined): Cell => (v == null ? null : Math.round(v * 100) / 100)

/** Now in New York: the stamp for the metadata line and the YYYYMMDD-HHmm for the file name. */
export function nyNow(at = new Date()): { stamp: string; file: string } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(at).map((x) => [x.type, x.value]))
  return { stamp: `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} New York`, file: `${p.year}${p.month}${p.day}-${p.hour}${p.minute}` }
}

function meta(d: ExportData, stamp: string): Cell[][] {
  const w = d.scorecard[0]
  return [
    ['Range', `${d.range} days`, 'First date', d.since, 'Last date', d.until, 'Exported', stamp],
    ['Newest import', d.status.lastImportedAt ?? 'none', 'Include list', d.settings.campaign_name_include.join(' | ') || 'every campaign (empty list)',
      'Scorecard state', w ? `${w.label}: ${w.state === 'unavailable' ? 'unavailable' : STATE_LABEL[w.state]}` : 'none',
      'Events as of', w && w.state !== 'unavailable' ? w.events_as_of ?? 'none' : 'none',
      'Exclude list', d.settings.campaign_name_exclude.join(' | ') || 'nothing excluded (empty list)',
      'Left out', `$${d.left_out.amount.toFixed(2)} in ${d.left_out.campaigns} campaigns matching the exclude list`],
  ]
}

const SPEND_HEAD = ['Spend ($)', 'Impressions', 'Link CTR (%)', 'Link clicks above clicks (ad-days)', 'Hold rate (%)', 'Frequency (at least)', 'Meta-reported leads', 'Cost per lead, Meta-reported ($)']
/**
 * A Google row's spend columns in SPEND_HEAD order: spend, impressions, CTR (clicks over impressions; Google has no
 * separate link clicks), then empty for the Meta-only ones, then cost per lead over Hub leads. Spend not imported as words.
 */
const googleSpendCells = (g: GoogleCells): Cell[] => {
  const w = (v: number | null | string, f: (x: number | null) => Cell): Cell => (v === SPEND_NOT_IMPORTED ? SPEND_NOT_IMPORTED : f(v as number | null))
  return [w(g.spend, money), w(g.impressions, (x) => x), w(g.ctr, pct), null, null, null, null, w(g.cost_per_lead, money)]
}
const spendCells = (l: SpendLine | null): Cell[] => (l
  ? [money(l.spend), l.impressions, pct(l.link_ctr), l.link_over_clicks ?? 0, pct(l.hold_rate), dec(l.frequency), l.leads_reported, money(l.cost_per_lead)]
  : [null, null, null, null, null, null, null, null])

/**
 * Export by hook: H0 to H7, W1, organic, other (workbook downloads only), Total (hook rows only), then the Google Ads
 * keyword rows (source Google). The outcome columns close each line. The last four columns come from the scorecard (whole webinar) and
 * follow its state: empty while waiting on import; attend rate empty until the state is ready.
 */
export function byHookCsv(d: ExportData, at = new Date()): { name: string; csv: string } {
  const now = nyNow(at)
  const w = d.scorecard[0]
  const live = w && w.state !== 'unavailable' && w.state !== 'waiting' ? w : null
  const scoreOf = (hook: string | null) => {
    if (!live) return [null, null, null, null]
    const c = hook === null ? live.row : live.hooks.find((h) => h.hook === hook)
    if (!c) return [null, null, null, null]
    return [c.registrants, live.state === 'ready' ? pct(c.show_rate) : null, pct(c.registrants ? c.booked / c.registrants : null), money(c.cost_per_booked_call)]
  }
  // workbook downloads in the range, per hook: their own column, never added to registrants or leads
  const wb = d.workbook && d.workbook.state === 'ready' ? d.workbook : null
  const wbOf = (h: WorkbookBucket | null): Cell => (wb ? (h === null ? wb.total : wb.byHook[h] ?? 0) : 'unavailable')
  const o = d.outcomes, ready = o && o.state === 'ready' ? o : null
  const lines: Cell[][] = [
    ...meta(d, now.stamp),
    ['Hook', 'Source', ...SPEND_HEAD, `Registrants (${w?.label ?? 'webinar'}, whole webinar)`, 'Attend rate (%)', 'Booked rate (%)', 'Cost per booked call ($)', 'Workbook downloads (people, range)', ...OUTCOME_HEAD],
    ...d.hooks.map((h) => [h.row, 'Meta', ...spendCells(h), ...scoreOf(h.row), wbOf(h.row as WorkbookBucket), ...outcomeCsv(o, ready?.hooks[h.row])]),
    ['organic', 'Meta', ...spendCells(null), ...scoreOf('organic'), wbOf('organic'), ...outcomeCsv(o, ready?.organic)],
    ['other', 'Meta', ...spendCells(null), null, null, null, null, wbOf('other'), null, null, null, null, null, null],
    ['Total', 'Meta', ...spendCells(d.totals), ...scoreOf(null), wbOf(null), ...outcomeCsv(o, ready?.total)],
    // Google Ads keyword rows: never in the hook Total; spend reads spend not imported until a Google import exists
    ...(ready?.google ?? []).map((g) => [`Google Ads: ${g.keyword}`, 'Google', ...googleSpendCells(g), null, null, null, null, null, ...outcomeCsv(o, g)]),
    ...(ready?.google_spend ? [['Google Ads WNW spend (not in these tables)', 'Google', money(ready.google_spend.wnw_spend)]] : []),
  ]
  return { name: `ads-by-hook-${d.range}d-${now.file}.csv`, csv: toCsv(lines) }
}

/** Export by ad: the By ad table as shown, with the readiness marks and the outcome columns by first-touch ad_id. */
export function byAdCsv(d: ExportData, at = new Date()): { name: string; csv: string } {
  const now = nyNow(at)
  const lines: Cell[][] = [
    ...meta(d, now.stamp),
    ['Ad name', 'Row', 'Ad set', 'Campaign', ...SPEND_HEAD, 'First day with spend', 'Last day with spend', 'Live', 'Readiness', 'No leads recorded since', ...OUTCOME_HEAD],
    ...d.ads.map((a) => [a.ad_name ?? a.ad_id, a.row, a.adset_name, a.campaign_name, ...spendCells(a), a.first_day, a.last_day, a.live, a.marks.join('; '),
      d.no_leads.find((f) => (f.campaign_name ?? '') === (a.campaign_name ?? ''))?.since ?? null,
      ...outcomeCsv(d.outcomes, d.outcomes?.state === 'ready' ? d.outcomes.ads[a.ad_id] : null)]),
  ]
  return { name: `ads-by-ad-${d.range}d-${now.file}.csv`, csv: toCsv(lines) }
}

/**
 * Export broadcasts: the Broadcasts section's rows. Its numbers do not follow the range switch; the first metadata
 * line says so in place of the range.
 */
export function byBroadcastCsv(d: ExportData, at = new Date()): { name: string; csv: string } {
  const now = nyNow(at)
  const b = d.broadcasts
  const w = d.scorecard[0]
  const lines: Cell[][] = [
    ['Broadcasts', 'every broadcast, newest first; not the range switch', 'Window', `${BROADCAST_WINDOW_DAYS} days after each send`, 'Exported', now.stamp],
    ['Scorecard state', w ? (w.state === 'unavailable' ? 'unavailable' : STATE_LABEL[w.state]) : 'none', 'Broadcasts', b ? (b.state === 'ready' ? `${b.rows.length} rows` : `unavailable: ${b.reason}`) : 'none'],
    [...BROADCAST_CSV_HEAD],
    ...(b && b.state === 'ready' ? broadcastCsvLines(b.rows) : []),
  ]
  return { name: `broadcasts-${now.file}.csv`, csv: toCsv(lines) }
}

/** Download, as src/app/(dashboard)/ehr/accounting/page.tsx does: Blob, a link, revoke the URL. */
export function download(name: string, csv: string) {
  const b = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const u = URL.createObjectURL(b)
  const a = document.createElement('a'); a.href = u; a.download = name; a.click(); URL.revokeObjectURL(u)
}
