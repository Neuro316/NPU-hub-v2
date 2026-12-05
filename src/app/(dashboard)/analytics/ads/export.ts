// The two CSV exports on the Ads page, for the Friday report ("the numbers quoted from the dashboard and the file name
// of the export"). Built in the browser from the data already on the page; escaping is csvCell/toCsv in roi.ts.
// Each file opens with two metadata lines as ordinary cells (range and dates, export time in New York, newest import,
// include and exclude lists, the spend the exclude list left out of the range), then the column header, then the rows.
import { toCsv, type AdLine, type NoLeadFlag, type WorkbookDownloads, type WorkbookBucket } from '@/lib/ads/roi'
import { broadcastCsvLines, BROADCAST_CSV_HEAD, BROADCAST_WINDOW_DAYS, type BroadcastRow } from '@/lib/ads/broadcasts'
import { STATE_LABEL, type ScorecardEntry } from './scorecard'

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
  status: { lastImportedAt: string | null }
  hooks: (SpendLine & { row: string })[]; totals: SpendLine
  ads: AdLine[]
  scorecard: ScorecardEntry[]
  broadcasts?: { state: 'ready'; rows: BroadcastRow[] } | { state: 'unavailable'; reason: string }
}
type Cell = string | number | null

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
const spendCells = (l: SpendLine | null): Cell[] => (l
  ? [money(l.spend), l.impressions, pct(l.link_ctr), l.link_over_clicks ?? 0, pct(l.hold_rate), dec(l.frequency), l.leads_reported, money(l.cost_per_lead)]
  : [null, null, null, null, null, null, null, null])

/**
 * Export by hook: H0 to H7, W1, organic, other (workbook downloads only) and Total. The last four columns come from the scorecard (whole webinar) and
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
  const lines: Cell[][] = [
    ...meta(d, now.stamp),
    ['Hook', ...SPEND_HEAD, `Registrants (${w?.label ?? 'webinar'}, whole webinar)`, 'Attend rate (%)', 'Booked rate (%)', 'Cost per booked call ($)', 'Workbook downloads (people, range)'],
    ...d.hooks.map((h) => [h.row, ...spendCells(h), ...scoreOf(h.row), wbOf(h.row as WorkbookBucket)]),
    ['organic', ...spendCells(null), ...scoreOf('organic'), wbOf('organic')],
    ['other', ...spendCells(null), null, null, null, null, wbOf('other')],
    ['Total', ...spendCells(d.totals), ...scoreOf(null), wbOf(null)],
  ]
  return { name: `ads-by-hook-${d.range}d-${now.file}.csv`, csv: toCsv(lines) }
}

/** Export by ad: the By ad table as shown, with the readiness marks. */
export function byAdCsv(d: ExportData, at = new Date()): { name: string; csv: string } {
  const now = nyNow(at)
  const lines: Cell[][] = [
    ...meta(d, now.stamp),
    ['Ad name', 'Row', 'Ad set', 'Campaign', ...SPEND_HEAD, 'First day with spend', 'Last day with spend', 'Live', 'Readiness', 'No leads recorded since'],
    ...d.ads.map((a) => [a.ad_name ?? a.ad_id, a.row, a.adset_name, a.campaign_name, ...spendCells(a), a.first_day, a.last_day, a.live, a.marks.join('; '),
      d.no_leads.find((f) => (f.campaign_name ?? '') === (a.campaign_name ?? ''))?.since ?? null]),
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
