'use client'

// Ads dashboard (superadmin only), URL /analytics/ads. Choose Your Year, Dec 15 2026. Reads /api/analytics/ads: the
// Webinar scorecard (whole webinar, ignores the range), Meta spend by hook (H0 to H7, W1) with Meta-reported leads,
// the earlier and other campaigns, the import status, the Broadcasts section and email health per send.
import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { Megaphone, Loader2, RefreshCw, AlertTriangle, Download } from 'lucide-react'
import { SettingsPanel, type CampaignSpend } from './settings-panel'
import { WebinarScorecard, type ScorecardEntry, type Speed } from './scorecard'
import { CampaignCompare, type Unassigned } from './compare'
import { EARLY_READ_IMPRESSIONS, DECISION_LEADS, DECISION_SPEND, FATIGUE_FREQUENCY, STALE_IMPORT_HOURS, NOLEAD_VIEWS, NOLEAD_DAYS, NOLEAD_RECENT_DAYS, HOOK_ROWS, type HubAds, type AdLine, type NoLeadFlag, type WorkbookDownloads } from '@/lib/ads/roi'
import { byHookCsv, byAdCsv, byBroadcastCsv, download } from './export'
import { BroadcastsSection, type BroadcastsBlock } from './broadcasts'
import { CampaignSelect, useUrlParam } from '@/components/campaigns/campaign-select'
import { SPEND_NOT_IMPORTED, WAITING_ON_IMPORT, type OutcomeCells, type GoogleCells } from '@/lib/ads/outcomes'
import type { OutcomesBlock } from './export'

interface Line { spend: number; impressions: number; link_clicks: number; leads_reported: number; link_ctr: number | null; cpm: number | null; cost_per_lead: number | null; hold_rate: number | null; frequency: number | null; clicks: number; link_over_clicks: number }
interface Send {
  name: string; kind: string; source_id: string | null; step_id: string | null; first_sent_at: string; last_sent_at: string
  sent: number; delivered: number; open_rate: number | null; click_rate: number | null; complaints: number; complaint_rate: number | null
  unsubscribed_approx: number; unsubscribe_rate_approx: number | null; alert: boolean
}
interface Run { started_at: string; finished_at: string | null; ok: boolean | null; rows_touched: number | null; error: string | null; detail: any }
interface Data {
  orgId: string; range: number; since: string; until: string; settings: HubAds; scorecard: ScorecardEntry[]
  /** the campaign in view, the campaigns compared (empty: one campaign), and every campaign for the dropdown (hub_271) */
  campaign: string; unassigned?: Unassigned; compare: string[]; hub_campaigns: { key: string; label: string; status: string; event_at: string | null; frozen_at: string | null }[]
  hooks: (Line & { row: string })[]; totals: Line; baseline: (Line & { campaign_name: string })[]; baselineTotal: Line
  ads: AdLine[]; campaigns: CampaignSpend[]; left_out: { amount: number; campaigns: number }; no_leads: NoLeadFlag[]
  workbook?: ({ state: 'ready' } & WorkbookDownloads) | { state: 'unavailable'; reason: string }
  outcomes?: OutcomesBlock
  status: { lastImportedAt: string | null; oldestDate: string | null; newestDate: string | null; lastRun: Run | null; backfillReached: string | null; backfillComplete: boolean }
  email: Send[]; truncated: boolean
  broadcasts?: BroadcastsBlock; email_in_broadcasts?: number
}

const ERROR = '#dc2626'
const DASH = '-'
const usd = (v: number | null | undefined) => (v == null ? DASH : `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
const int = (v: number | null | undefined) => (v == null ? DASH : Math.round(v).toLocaleString('en-US'))
const pct = (v: number | null | undefined, d = 2) => (v == null ? DASH : `${(v * 100).toFixed(d)}%`)
const freq = (v: number | null | undefined) => (v == null ? DASH : v.toFixed(2))
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : DASH)
const day = (d: string | null) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : DASH)

/** Minutes under 2 hours, hours under 2 days, days after that. */
const duration = (m: number | null) => (m == null ? DASH : m < 120 ? `${Math.round(m)} min` : m < 2880 ? `${(m / 60).toFixed(1)} h` : `${(m / 1440).toFixed(1)} days`)

function SpeedTile({ entry }: { entry: ScorecardEntry | undefined }) {
  const ok = entry && entry.state !== 'unavailable'
  const sp: Speed | null = ok ? entry.speed : null
  const waiting = !entry || entry.state === 'waiting' || !sp || sp.persons + sp.left_out.total === 0
  return (
    <div className="bg-white border border-gray-100 rounded-xl p-4">
      <p className="text-[10px] text-gray-500 font-medium uppercase tracking-wider">Speed to first call{entry ? `, ${entry.label}` : ''}</p>
      {entry?.state === 'unavailable' ? <p className="text-xs mt-1" style={{ color: ERROR }}>Unavailable: {entry.reason}</p>
        : waiting || !sp ? <p className="text-sm text-gray-400 italic mt-1">waiting on import</p> : (
          <>
            <p className="text-xl font-bold text-np-dark mt-1">{duration(sp.from_signup.median_minutes)} <span className="text-[11px] font-normal text-gray-500">median from sign-up</span></p>
            <p className="text-[11px] text-np-dark">{pct(sp.from_signup.within_24h, 0)} called within 24 h</p>
            <p className="text-[10px] text-gray-500 mt-1">From arrival in the Hub: {duration(sp.from_arrival.median_minutes)} median, {pct(sp.from_arrival.within_24h, 0)} called within 24 h</p>
            <p className="text-[10px] text-gray-400 mt-1">{sp.persons} persons; a person not yet called counts the time waited so far. Left out: {sp.left_out.total} ({sp.left_out.do_not_call} do_not_call, {sp.left_out.existing_client} existing_client, {sp.left_out.no_phone} with no phone).</p>
          </>
        )}
    </div>
  )
}

/** "No leads recorded since <date>" beside a flagged campaign's line (fix 4); nothing for any other campaign. */
function NoLeadMark({ flags, campaign }: { flags: NoLeadFlag[]; campaign: string | null }) {
  const f = flags.find((x) => (x.campaign_name ?? '') === (campaign ?? ''))
  return f ? <span className="block text-[10px] font-semibold" style={{ color: ERROR }}>No leads recorded since {day(f.since)}</span> : null
}

/**
 * Workbook downloads (Shane, Dec 5 2026): people who requested the Choose Your Year workbook in the range, in total and
 * per hook. Beside Spend by hook, never added to registrants, the scorecard, Meta-reported leads or cost per lead.
 */
function WorkbookLine({ w }: { w: Data['workbook'] }) {
  if (!w) return null
  if (w.state === 'unavailable') return <p className="text-[11px] mt-2" style={{ color: ERROR }}>Workbook downloads unavailable: {w.reason}</p>
  const parts = [...HOOK_ROWS, 'organic', 'other'] as const
  return (
    <div className="mt-2 text-[11px] text-np-dark">
      <p><span className="font-semibold">Workbook downloads: {int(w.total)} {w.total === 1 ? 'person' : 'people'}</span>
        <span className="text-gray-500"> ({parts.map((h) => `${h} ${int(w.byHook[h])}`).join(', ')})</span></p>
      <p className="text-[10px] text-gray-400">People who requested the Choose Your Year workbook in this range, each counted once, whether or not they had registered or come from an ad before; repeat requests count once. Hook: the person&apos;s first touch (other: a first touch with an ad name or utm_content that is not a hook; organic: neither). Not webinar registrants, not in the scorecard, not Meta-reported leads and not in cost per lead. No cost per download, since the spend is shared.</p>
    </div>
  )
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="bg-white border border-gray-100 rounded-xl p-4">
      <p className="text-[10px] text-gray-500 font-medium uppercase tracking-wider">{label}</p>
      <p className="text-xl font-bold text-np-dark mt-1">{value}</p>
      {sub && <p className="text-[10px] text-gray-400 mt-1">{sub}</p>}
    </div>
  )
}

const TH = 'text-[10px] text-gray-500 font-medium uppercase tracking-wider text-right px-2 py-2 whitespace-nowrap'
// Meta's own words for the two fields (marketing-api/reference/ad-account/insights, read Dec 4 2026)
const LINK_OVER_CLICKS_HELP = 'Link clicks above clicks: Meta reported more link clicks than clicks on that many ad-days. Meta defines clicks as "The number of clicks on your ads." and inline link clicks (the link clicks here) as "The number of clicks on links to select destinations or experiences, on or off Facebook-owned properties. Inline link clicks use a fixed 1-day-click attribution window." The two are counted separately by Meta, so link CTR (link clicks over impressions) and the totals are shown as Meta reported them.'
/** Link CTR, with a mark when Meta reported more link clicks than clicks on any ad-day of the line. */
function LinkCtr({ l }: { l: Pick<Line, 'link_ctr' | 'link_over_clicks'> }) {
  return <>{pct(l.link_ctr)}{l.link_over_clicks > 0 && <span className="text-[9px] text-gray-500 align-super" title={LINK_OVER_CLICKS_HELP}> link clicks above clicks, {l.link_over_clicks} {l.link_over_clicks === 1 ? 'day' : 'days'}</span>}</>
}
const TD = 'text-xs text-np-dark text-right px-2 py-1.5 whitespace-nowrap'

function SpendCells({ l }: { l: Line }) {
  return (
    <>
      <td className={TD}>{usd(l.spend)}</td>
      <td className={TD}>{int(l.impressions)}</td>
      <td className={TD}><LinkCtr l={l} /></td>
      <td className={TD}>{usd(l.cpm)}</td>
      <td className={TD}>{pct(l.hold_rate)}</td>
      <td className={TD}>{freq(l.frequency)}</td>
      <td className={TD}>{int(l.leads_reported)}</td>
      <td className={TD}>{usd(l.cost_per_lead)}</td>
    </>
  )
}
function SpendHead({ first, outcomes }: { first: string; outcomes?: boolean }) {
  return (
    <tr className="border-b border-gray-100">
      <th className={`${TH} text-left`}>{first}</th>
      {outcomes && <th className={`${TH} text-left`}>Source</th>}
      <th className={TH}>Spend</th><th className={TH}>Impressions</th><th className={TH}>Link CTR</th><th className={TH}>CPM</th>
      <th className={TH}>Hold rate</th><th className={TH}>Frequency (at least)</th>
      <th className={TH}>Meta-reported leads</th><th className={TH}>Cost per lead (Meta-reported)</th>
      {outcomes && <OutcomeHead />}
    </tr>
  )
}

/**
 * The five outcome columns (src/lib/ads/outcomes.ts): by the person's first touch, 30-day window. Help text in
 * OUTCOME_HELP. A dash where the divisor is 0; words where the value is waiting on an import.
 */
function OutcomeHead() {
  return (<>
    <th className={TH} title={OUTCOME_HELP}>Calls booked</th><th className={TH}>Cost per call</th>
    <th className={TH}>Enrolments</th><th className={TH}>Cost per enrolment</th><th className={TH}>Lead-to-call rate</th>
  </>)
}
const OUTCOME_HELP = 'Calls booked, enrolments and lead-to-call are counted by the person\'s first touch, inside 30 days of it; a person counts once. Calls or enrolments in the range may come from people who first arrived before it, so a short range can show calls against little spend. Cost per call and per enrolment are the row\'s spend in the range over that count (a dash when it is 0). Hub leads are webinar registrants (email, Zoom, Meta form or live page sign-ups; never a workbook download or a staff test), each person once, counted when their earliest sign-up is in the range and placed on that sign-up\'s hook row. Leads follow the earliest sign-up; calls and enrolments follow the first touch, so the two can sit on different rows. Lead-to-call is calls booked over Hub leads; "waiting on import" when the row has spend and no Hub lead yet.'
const words = (v: string) => <span className="text-gray-400 italic">{v}</span>
function OutcomeTds({ o, c }: { o: OutcomesBlock | undefined; c: OutcomeCells | null | undefined }) {
  if (!o || o.state !== 'ready') return <><td className={TD}>{DASH}</td><td className={TD}>{DASH}</td><td className={TD}>{DASH}</td><td className={TD}>{DASH}</td><td className={TD}>{DASH}</td></>
  const z = c ?? { calls: 0, cost_per_call: null, enrolments: 0, cost_per_enrolment: null, lead_to_call: null, hub_leads: 0 }
  const cost = (v: OutcomeCells['cost_per_call']) => (v === SPEND_NOT_IMPORTED ? words(SPEND_NOT_IMPORTED) : usd(v))
  return (<>
    <td className={TD}>{int(z.calls)}</td>
    <td className={TD}>{cost(z.cost_per_call)}</td>
    <td className={TD}>{int(z.enrolments)}</td>
    <td className={TD}>{cost(z.cost_per_enrolment)}</td>
    <td className={TD} title={`${z.calls} of ${z.hub_leads} Hub leads`}>{z.lead_to_call === WAITING_ON_IMPORT ? words(WAITING_ON_IMPORT) : pct(z.lead_to_call)}</td>
  </>)
}
function GoogleRow({ o, g }: { o: OutcomesBlock; g: GoogleCells }) {
  const cell = (v: number | null | string, f: (x: number | null) => string) => <td className={TD}>{v === SPEND_NOT_IMPORTED ? words(SPEND_NOT_IMPORTED) : f(v as number | null)}</td>
  return (
    <tr className="border-b border-gray-50">
      <td className={`${TD} text-left`}>{g.keyword}</td><td className={`${TD} text-left`}>Google</td>
      {cell(g.spend, usd)}{cell(g.impressions, int)}<td className={TD} title="Clicks over impressions: Google has no separate link clicks">{g.ctr === SPEND_NOT_IMPORTED ? words(SPEND_NOT_IMPORTED) : pct(g.ctr as number | null)}</td>
      {cell(g.spend === SPEND_NOT_IMPORTED ? SPEND_NOT_IMPORTED : null, usd)}
      <td className={TD}>{DASH}</td><td className={TD}>{DASH}</td><td className={TD}>{DASH}</td>
      <td className={TD} title="Google spend over Hub leads">{g.cost_per_lead === SPEND_NOT_IMPORTED ? words(SPEND_NOT_IMPORTED) : usd(g.cost_per_lead as number | null)}</td>
      <OutcomeTds o={o} c={g} />
    </tr>
  )
}

/**
 * Google Ads keyword rows (one per utm_term of the person's first touch, and one per keyword with NP Google spend and
 * no Hub row), under the Meta hook rows and never in their Total. Spend joins by keyword text, case ignored; spend,
 * impressions, clicks and costs read spend not imported only while no NP Google spend row exists for the range.
 */
function GoogleRows({ o }: { o: OutcomesBlock | undefined }) {
  if (!o || o.state !== 'ready') return null
  return (<>
    <tr><td colSpan={15} className="text-[10px] text-gray-500 font-medium uppercase tracking-wider px-2 pt-3 pb-1">Google Ads (not in the Total)</td></tr>
    {o.google.length === 0
      ? <tr><td colSpan={15} className="text-xs text-gray-400 px-2 py-1.5">No Google Ads visitor or Google spend in this range.</td></tr>
      : o.google.map((g) => <GoogleRow key={g.keyword} o={o} g={g} />)}
  </>)
}

function OutcomeNotes({ o }: { o: OutcomesBlock | undefined }) {
  if (!o) return null
  if (o.state === 'unavailable') return <p className="text-[11px] mt-2" style={{ color: ERROR }}>Calls and enrolments unavailable: {o.reason}</p>
  return (<>
    <p className="text-[10px] text-gray-400 mt-2">{OUTCOME_HELP} Organic shows counts only. The Total sums the hook rows H0 to W1, never organic or Google. The webinar scorecard is not changed by these columns.</p>
    <p className="text-[10px] text-gray-400 mt-1">Google Ads: a person whose first touch has utm_source google or adwords, one row per keyword (utm_term), sorted by leads. They never count in a Meta hook row, even when their utm_content looks like a hook. Google spend joins its keyword row by the keyword text, case ignored; NP Google spend with no Hub keyword row is a row of its own with zero leads. The Link CTR column on a Google row is clicks over impressions (Google has no separate link clicks), and its cost per lead is spend over Hub leads.</p>
    {(o.google_unrecognised ?? 0) > 0 && <p className="text-[10px] text-gray-400 mt-1">Google visitors with an unrecognised campaign: {int(o.google_unrecognised)} (counted as Neuro Progeny; a new campaign or a changed URL suffix shows here).</p>}
    {o.google_spend && <p className="text-[10px] text-gray-400 mt-1">WNW Google spend in this range: {usd(o.google_spend.wnw_spend)} (not in these tables).{o.google_spend.other_spend > 0 ? ` Google spend on a customer id with no brand: ${usd(o.google_spend.other_spend)} (not in these tables).` : ''}</p>}
    <p className="text-[10px] text-gray-400 mt-1">Waynesville Neuro Wellness: {int(o.wnw_left_out)} {o.wnw_left_out === 1 ? 'person' : 'persons'} with a lead, call or enrolment in this range left out as WNW (a card in the Waynesville Neuro Wellness pipeline, or a Google visit from a WNW campaign: utm_campaign wnw-search-local or a WNW campaign id). WNW needs its own view.</p>
  </>)
}

function StatusLine({ d }: { d: Data }) {
  const s = d.status, run = s.lastRun, det = run?.detail ?? {}
  return (
    <div className="text-[11px] text-gray-500 space-y-0.5">
      <p>
        Last import {when(s.lastImportedAt)}. Spend on file from {day(s.oldestDate)} to {day(s.newestDate)}.{' '}
        {s.backfillComplete
          ? 'The 90-day backfill is complete.'
          : `The 90-day backfill is not complete yet${s.backfillReached ? ` (imported back to ${day(s.backfillReached)})` : ''}: run the import again to continue it.`}
      </p>
      {run && run.ok === false && <p style={{ color: ERROR }}>The last import failed: {run.error ?? 'no reason recorded'}.</p>}
      {det.meta_error && <p style={{ color: ERROR }}>Meta refused the last import (code {det.meta_error.code ?? det.meta_error.http ?? 'unknown'}, {det.meta_error.type ?? 'no type'}): {det.meta_error.message}</p>}
      {det.skipped && <p style={{ color: ERROR }}>The last import was skipped: {det.skipped}.</p>}
      {run && run.ok && det.stopped_early && <p>The last run stopped at its time limit; the next run continues.</p>}
    </div>
  )
}

export default function AdsDashboardPage() {
  const [range, setRange] = useState<7 | 30 | 90>(30)
  const [data, setData] = useState<Data | null>(null)
  const [allowed, setAllowed] = useState<boolean | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [campaign, setCampaign] = useUrlParam('campaign')
  const [compare, setCompare] = useUrlParam('compare')
  const [importDays, setImportDays] = useState<'7' | '30' | '90' | 'plan'>('7')
  const [running, setRunning] = useState(false)
  const [runMsg, setRunMsg] = useState<string | null>(null)
  const [lastFile, setLastFile] = useState<string | null>(null)
  const outReady = data?.outcomes && data.outcomes.state === 'ready' ? data.outcomes : null
  const exportCsv = (which: 'hook' | 'ad' | 'broadcasts') => {
    if (!data) return
    const f = which === 'hook' ? byHookCsv(data) : which === 'ad' ? byAdCsv(data) : byBroadcastCsv(data)
    download(f.name, f.csv); setLastFile(f.name)
  }

  useEffect(() => {
    let live = true
    setErr(null)
    fetch(`/api/analytics/ads?range=${range}${campaign ? `&campaign=${encodeURIComponent(campaign)}` : ''}${compare ? `&compare=${encodeURIComponent(compare)}` : ''}`, { cache: 'no-store' }).then(async (r) => {
      if (!live) return
      if (r.status === 403) { setAllowed(false); return }
      const d = await r.json().catch(() => ({}))
      setAllowed(true)
      if (r.ok) setData(d); else setErr(d.error || 'The Ads dashboard could not be loaded.')
    }).catch(() => live && setErr('The Ads dashboard could not be loaded.'))
    return () => { live = false }
  }, [range, reload, campaign, compare])

  const runImport = useCallback(async () => {
    setRunning(true); setRunMsg(null)
    try {
      const body = importDays === 'plan' ? { action: 'import' } : { action: 'import', days: Number(importDays) }
      const r = await fetch('/api/analytics/ads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) setRunMsg(d.error || 'The import failed.')
      else if (d.skipped) setRunMsg(`Skipped: ${d.skipped}.`)
      else if (d.meta_error) setRunMsg(`Meta refused the import: ${d.meta_error.message}`)
      else setRunMsg(`Imported ${int(d.rows)} rows covering ${int(d.days)} days.`)
    } catch {
      setRunMsg('The import failed.')
    } finally {
      setRunning(false); setReload((n) => n + 1)
    }
  }, [importDays])

  // the Google Ads spend import (job ads-spend-google): skipped until its env names are set, and outside Vercel
  const runGoogle = async () => {
    setRunning(true); setRunMsg(null)
    try {
      const r = await fetch('/api/analytics/ads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'import_google' }) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) setRunMsg(d.error || 'The Google import failed.')
      else if (d.skipped) setRunMsg(`Google import skipped: ${d.skipped}.`)
      else if (d.refused) setRunMsg(`Google import refused: ${d.refused}.`)
      else if (d.google_error) setRunMsg(`Google refused the import (${d.google_error.status ?? d.google_error.http ?? 'unknown'}): ${d.google_error.message}`)
      else setRunMsg(`Google import: ${int(d.rows)} rows.${d.unbalanced ? ` ${d.unbalanced.length} day(s) did not add up to the account's cost and were not written.` : ''}`)
    } catch {
      setRunMsg('The Google import failed.')
    } finally {
      setRunning(false); setReload((n) => n + 1)
    }
  }

  if (allowed === false) return <div className="p-6 text-sm text-gray-500">The Ads dashboard is for superadmins.</div>

  const noLeadBanner = (data?.no_leads ?? []).filter((f) => f.banner)
  const alerts = [
    ...(data?.email.filter((s) => s.alert).map((s) => `${s.name} (above ${pct(data!.settings.complaint_alert_rate, 1)})`) ?? []),
    ...(data?.broadcasts?.state === 'ready' ? data.broadcasts.rows.filter((r) => r.complaint_alert).map((r) => `broadcast ${r.name} (above ${pct(r.complaint_threshold, 2)})`) : []),
  ]
  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="space-y-1">
          <h1 className="text-lg font-bold text-np-dark flex items-center gap-2"><Megaphone size={18} /> Ads</h1>
          {data && <StatusLine d={data} />}
        </div>
        <div className="flex items-center gap-1.5 flex-wrap">
          <Link href="/analytics/ads/campaigns" className="px-2.5 py-1 text-[11px] rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50">Campaigns</Link>
          <Link href="/analytics" className="px-2.5 py-1 text-[11px] rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50">Growth Dashboard</Link>
          {([7, 30, 90] as const).map((r) => (
            <button key={r} onClick={() => setRange(r)} className={`px-2.5 py-1 text-[11px] rounded-lg border ${range === r ? 'bg-np-blue text-white border-np-blue' : 'border-gray-200 text-gray-600 hover:bg-gray-50'}`}>{r} days</button>
          ))}
          <select value={importDays} onChange={(e) => setImportDays(e.target.value as any)} className="px-2 py-1 text-[11px] border border-gray-200 rounded-lg" aria-label="Days to import">
            <option value="7">Import 7 days</option>
            <option value="30">Import 30 days</option>
            <option value="90">Import 90 days</option>
            <option value="plan">Continue backfill</option>
          </select>
          <button onClick={runImport} disabled={running} className="px-2.5 py-1 text-[11px] rounded-lg bg-np-blue text-white inline-flex items-center gap-1 disabled:opacity-50">
            {running ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />} Run import now
          </button>
          <button onClick={runGoogle} disabled={running} className="px-2.5 py-1 text-[11px] rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 inline-flex items-center gap-1 disabled:opacity-50">
            <RefreshCw size={11} /> Run Google import
          </button>
        </div>
      </div>
      {runMsg && <p className="text-[11px] text-gray-600">{runMsg}</p>}

      {(alerts.length > 0 || noLeadBanner.length > 0) && (
        <div className="rounded-xl p-3 text-xs flex items-start gap-2 border" style={{ color: ERROR, borderColor: ERROR }}>
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          <div className="space-y-0.5">
            {alerts.length > 0 && <p>Complaint rate alert on: {alerts.join(', ')}.</p>}
            {noLeadBanner.map((f) => <p key={f.campaign_name ?? ''}>{f.campaign_name ?? '(no campaign name)'}: landing page views but no leads recorded since {day(f.since)}. Check the pixel&apos;s Lead event.</p>)}
          </div>
        </div>
      )}
      {err && <p className="text-xs" style={{ color: ERROR }}>{err}</p>}
      {allowed === null && !err && <p className="text-xs text-gray-400">Loading...</p>}

      {data && (
        <>
          {(data.hub_campaigns?.length ?? 0) > 1 && (
            <div className="flex flex-wrap items-center gap-4">
              <CampaignSelect campaigns={data.hub_campaigns} value={data.campaign} onChange={(k) => { setCompare(null); setCampaign(k) }} />
              <fieldset className="flex flex-wrap items-center gap-3 text-xs text-gray-600">
                <legend className="sr-only">Compare campaigns</legend>
                <span>Compare:</span>
                {data.hub_campaigns.map((c) => {
                  const picked = (data.compare ?? []).includes(c.key)
                  return (
                    <label key={c.key} className="inline-flex items-center gap-1">
                      <input type="checkbox" checked={picked} onChange={() => {
                        const next = picked ? data.compare.filter((k) => k !== c.key) : [...data.compare, c.key]
                        setCompare(next.length ? next.join(',') : null)
                      }} />
                      {c.label}
                    </label>
                  )
                })}
              </fieldset>
            </div>
          )}
          <CampaignCompare entries={data.scorecard ?? []} unassigned={data.unassigned} />
          <WebinarScorecard entries={data.scorecard ?? []} windowDays={data.settings.attribution_window_days} />

          <BroadcastsSection block={data.broadcasts} onExport={() => exportCsv('broadcasts')} lastFile={lastFile} />

          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <SpeedTile entry={data.scorecard?.[0]} />
            <Tile label="Spend" value={usd(data.totals.spend)} sub={`Hook ads, ${day(data.since)} to ${day(data.until)}`} />
            <Tile label="Meta-reported leads" value={int(data.totals.leads_reported)} />
            <Tile label="Cost per lead (Meta-reported)" value={usd(data.totals.cost_per_lead)} />
            <Tile label="Link CTR" value={pct(data.totals.link_ctr)} />
          </div>

          <div className="bg-white border border-gray-100 rounded-xl p-4 overflow-x-auto">
            <p className="text-[10px] text-gray-500 font-medium uppercase tracking-wider mb-2">Spend by hook</p>
            <table className="w-full">
              <thead><SpendHead first="Hook" outcomes /></thead>
              <tbody>
                {data.hooks.map((h) => (
                  <tr key={h.row} className="border-b border-gray-50"><td className={`${TD} text-left font-semibold`}>{h.row}</td><td className={`${TD} text-left`}>Meta</td><SpendCells l={h} /><OutcomeTds o={data.outcomes} c={outReady?.hooks[h.row]} /></tr>
                ))}
                <tr className="border-b border-gray-50"><td className={`${TD} text-left font-semibold`}>organic</td><td className={`${TD} text-left`}>{DASH}</td>{Array.from({ length: 8 }, (_, i) => <td key={i} className={TD}>{DASH}</td>)}<OutcomeTds o={data.outcomes} c={outReady?.organic} /></tr>
                <tr className="bg-np-blue/5"><td className={`${TD} text-left font-bold`}>Total</td><td className={`${TD} text-left`}>Meta</td><SpendCells l={data.totals} /><OutcomeTds o={data.outcomes} c={outReady?.total} /></tr>
                <GoogleRows o={data.outcomes} />
              </tbody>
            </table>
            <OutcomeNotes o={data.outcomes} />
            <WorkbookLine w={data.workbook} />
            <p className="text-[11px] text-gray-500 mt-2">Left out: {usd(data.left_out.amount)} in {int(data.left_out.campaigns)} {data.left_out.campaigns === 1 ? 'campaign' : 'campaigns'} matching the exclude list ({data.settings.campaign_name_exclude.length ? data.settings.campaign_name_exclude.join(', ') : 'empty'}), {day(data.since)} to {day(data.until)}. They are in no table, total or export on this page.</p>
            <p className="text-[10px] text-gray-400 mt-1">Hold rate is 3 second video plays over impressions, for the ads that recorded plays (a dash when none did). Frequency (at least) is impressions over the sum of daily reach: a person reached on two days counts twice in that sum, so the true frequency is this or higher.</p>
            <p className="text-[10px] text-gray-400 mt-1">{LINK_OVER_CLICKS_HELP}</p>
          </div>

          <div className="bg-white border border-gray-100 rounded-xl p-4 overflow-x-auto">
            <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
              <p className="text-[10px] text-gray-500 font-medium uppercase tracking-wider">By ad</p>
              <div className="flex items-center gap-1.5 flex-wrap">
                <button onClick={() => exportCsv('hook')} className="px-2.5 py-1 text-[11px] rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 inline-flex items-center gap-1"><Download size={11} /> Export by hook</button>
                <button onClick={() => exportCsv('ad')} className="px-2.5 py-1 text-[11px] rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 inline-flex items-center gap-1"><Download size={11} /> Export by ad</button>
              </div>
            </div>
            {lastFile && <p className="text-[11px] text-gray-600 mb-2">Last export: {lastFile}</p>}
            {data.ads.length === 0 ? <p className="text-xs text-gray-400">No ad spend in this range.</p> : (
              <table className="w-full">
                <thead>
                  <tr className="border-b border-gray-100">
                    <th className={`${TH} text-left`}>Ad</th><th className={`${TH} text-left`}>Row</th><th className={`${TH} text-left`}>Ad set</th><th className={`${TH} text-left`}>Campaign</th>
                    <th className={TH}>Spend</th><th className={TH}>Impressions</th><th className={TH}>Link CTR</th><th className={TH}>Hold rate</th><th className={TH}>Frequency (at least)</th>
                    <th className={TH}>Meta-reported leads</th><th className={TH}>Cost per lead (Meta-reported)</th><th className={TH}>Days with spend</th><th className={TH}>Live</th><th className={`${TH} text-left`}>Readiness</th>
                    <OutcomeHead />
                  </tr>
                </thead>
                <tbody>
                  {data.ads.map((a) => (
                    <tr key={a.ad_id} className="border-b border-gray-50">
                      <td className={`${TD} text-left`}>{a.ad_name ?? a.ad_id}</td>
                      <td className={`${TD} text-left`}>{a.row}</td>
                      <td className={`${TD} text-left`}>{a.adset_name ?? DASH}</td>
                      <td className={`${TD} text-left`}>{a.campaign_name ?? DASH}<NoLeadMark flags={data.no_leads} campaign={a.campaign_name} /></td>
                      <td className={TD}>{usd(a.spend)}</td>
                      <td className={TD}>{int(a.impressions)}</td>
                      <td className={TD}><LinkCtr l={a} /></td>
                      <td className={TD}>{pct(a.hold_rate)}</td>
                      <td className={TD}>{freq(a.frequency)}</td>
                      <td className={TD}>{int(a.leads_reported)}</td>
                      <td className={TD}>{usd(a.cost_per_lead)}</td>
                      <td className={TD}>{day(a.first_day)} to {day(a.last_day)}</td>
                      <td className={TD}>{a.live === 'no recent import' ? <span className="text-gray-400 italic">no recent import</span> : a.live}</td>
                      <td className={`${TD} text-left`}>{a.marks.length ? a.marks.join(', ') : DASH}</td>
                      <OutcomeTds o={data.outcomes} c={outReady?.ads[a.ad_id]} />
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="text-[10px] text-gray-400 mt-2">Readiness says a read is possible, never what to do: Early read at {int(EARLY_READ_IMPRESSIONS)} impressions or more; Decision ready at {DECISION_LEADS} Meta-reported leads or ${DECISION_SPEND} spent; Fatigue watch at a frequency (at least) above {FATIGUE_FREQUENCY}. Live means spend today or yesterday, New York time; when the newest import is more than {STALE_IMPORT_HOURS} hours old the column reads no recent import instead. Calls booked, enrolments and lead-to-call are credited to the ad of the person&apos;s first touch (its ad_id), 30-day window.</p>
          </div>

          <div className="bg-white border border-gray-100 rounded-xl p-4 overflow-x-auto">
            <p className="text-[10px] text-gray-500 font-medium uppercase tracking-wider mb-2">Earlier and other campaigns</p>
            {data.baseline.length === 0 ? <p className="text-xs text-gray-400">No other campaign spend in this range.</p> : (
              <table className="w-full">
                <thead><SpendHead first="Campaign" /></thead>
                <tbody>
                  {data.baseline.map((b) => (
                    <tr key={b.campaign_name} className="border-b border-gray-50"><td className={`${TD} text-left`}>{b.campaign_name}<NoLeadMark flags={data.no_leads} campaign={b.campaign_name === '(no campaign name)' ? null : b.campaign_name} /></td><SpendCells l={b} /></tr>
                  ))}
                  <tr className="bg-np-blue/5"><td className={`${TD} text-left font-bold`}>Total (not in the hook total)</td><SpendCells l={data.baselineTotal} /></tr>
                </tbody>
              </table>
            )}
            <p className="text-[10px] text-gray-400 mt-2">No leads recorded since: a campaign whose last {NOLEAD_DAYS} days with spend hold {NOLEAD_VIEWS} or more landing page views and no Meta-reported lead, read over the last 90 days. The date is the day after its last day with a lead, or its first day with spend if it never had one. The banner names only those that spent in the last {NOLEAD_RECENT_DAYS} days.</p>
          </div>

          <div className="bg-white border border-gray-100 rounded-xl p-4 overflow-x-auto">
            <p className="text-[10px] text-gray-500 font-medium uppercase tracking-wider mb-2">Email health (Hub sends)</p>
            {data.email.length === 0 ? <p className="text-xs text-gray-400">No live email sends in this range.</p> : (
              <table className="w-full">
                <thead>
                  <tr className="border-b border-gray-100">
                    <th className={`${TH} text-left`}>Send</th><th className={TH}>Last sent</th><th className={TH}>Sent</th><th className={TH}>Delivered</th>
                    <th className={TH}>Open rate</th><th className={TH}>Click rate</th><th className={TH}>Unsubscribed (approx.)</th>
                    <th className={TH}>Complaints</th><th className={TH}>Complaint rate</th><th className={TH}></th>
                  </tr>
                </thead>
                <tbody>
                  {data.email.map((s) => (
                    <tr key={`${s.kind}|${s.source_id}|${s.step_id}`} className="border-b border-gray-50" style={s.alert ? { color: ERROR } : undefined}>
                      <td className={`${TD} text-left`} style={s.alert ? { color: ERROR } : undefined}>{s.name}{s.step_id ? <span className="text-gray-400"> (step {s.step_id.slice(0, 8)})</span> : null}</td>
                      <td className={TD}>{when(s.last_sent_at)}</td>
                      <td className={TD}>{int(s.sent)}</td>
                      <td className={TD}>{int(s.delivered)}</td>
                      <td className={TD}>{pct(s.open_rate, 1)}</td>
                      <td className={TD}>{pct(s.click_rate, 1)}</td>
                      <td className={TD}>{int(s.unsubscribed_approx)} ({pct(s.unsubscribe_rate_approx, 1)})</td>
                      <td className={TD}>{int(s.complaints)}</td>
                      <td className={TD} style={s.alert ? { color: ERROR } : undefined}>{pct(s.complaint_rate, 2)}</td>
                      <td className={TD}>{s.alert ? <span className="font-bold" style={{ color: ERROR }}>Alert</span> : null}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="text-[10px] text-gray-400 mt-2">Unsubscribes are not stamped on a send, so a contact counts against the last send before they unsubscribed. Choose Your Year emails go from Klaviyo and are not here. Messages of the broadcasts listed under Broadcasts are counted there, not here{data.email_in_broadcasts ? ` (${int(data.email_in_broadcasts)} in this range)` : ''}.</p>
          </div>
          {data.truncated && <p className="text-[10px] text-gray-400">Some rows were left out of this view because the range is very large.</p>}

          <SettingsPanel orgId={data.orgId} settings={data.settings} campaigns={data.campaigns} googleBrands={outReady?.google_spend?.brands} onSaved={() => setReload((n) => n + 1)} />
        </>
      )}
    </div>
  )
}
