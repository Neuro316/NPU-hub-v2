'use client'

// The Webinar scorecard at the top of the Ads page: one row per webinar (Cameron's scorecard, eight columns), the fixed
// Baseline row from the last webinar, and a By hook breakdown under each webinar row. Covers the whole webinar; the
// page's range switch does not change it. Data: the scorecard block of GET /api/analytics/ads.
// States (roi.ts scoreState): waiting on import, registered (before the webinar), waiting on attendance (after it, no
// attended event yet) and ready. A missing import never reads as 0 or 0%.
import { Fragment, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'

interface Cols {
  registrants: number; attendees: number; show_rate: number | null; qualified: number; booked: number; held: number
  close_rate: number | 'n/a'; buyers: number; spend: number | null; cost_per_booked_call: number | null
  outside: { booked: number; held: number; buyers: number }
  margin: Margin
  winners_left_out: number; stayed: number; zoom_registered: number
}
interface Margin { revenue: number; no_amount: number; delivery: number; ad_spend: number | null; giveaway_winners: number; giveaway_delivery: number; kept: number }
interface Spend { total: number; byHook: Record<string, number> }
interface Clock { median_minutes: number | null; within_24h: number | null; called: number }
export interface Speed {
  persons: number; left_out: { total: number; do_not_call: number; existing_client: number; no_phone: number }
  from_signup: Clock; from_arrival: Clock
}
export type ScorecardEntry = { key: string; label: string; show_rate_target: number; start_at: string | null; frozen_at?: string | null; not_frozen?: boolean } & (
  | { state: 'unavailable'; reason: string }
  | {
      state: State; webinar_spend: Spend; speed: Speed; row: Cols; hooks: (Cols & { hook: string })[]
      walk_ins: number; events_as_of: string | null
    }
)
export type State = 'waiting' | 'registered' | 'waiting_attendance' | 'ready'
/** The state as words, for the page and the export metadata. */
export const STATE_LABEL: Record<State, string> = {
  waiting: 'waiting on import', registered: 'registered (before the webinar)',
  waiting_attendance: 'waiting on attendance import', ready: 'ready',
}

const DASH = '-'
const ERROR = '#dc2626'
const TH = 'text-[10px] text-gray-500 font-medium uppercase tracking-wider text-right px-2 py-2 align-bottom'
const TD = 'text-xs text-np-dark text-right px-2 py-1.5 whitespace-nowrap'
const usd = (v: number | null | undefined) => (v == null ? DASH : `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
const int = (v: number) => v.toLocaleString('en-US')
const pct = (v: number | null) => (v == null ? DASH : `${(v * 100).toFixed(1)}%`)
const close = (v: number | 'n/a') => (v === 'n/a' ? 'n/a' : pct(v))
const asOf = (iso: string | null) => (iso ? `${new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' })} ET` : DASH)
const share = (n: number, of: number) => (of > 0 ? ` (${((n / of) * 100).toFixed(1)}%)` : '')
const startDay = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' }) : 'the webinar date')

/** Last webinar (before Dec 3), from inbox 003. A constant, never read from the database. */
const BASELINE = ['about 70', '10 to 15', 'about 14% to 21%', DASH, '0', DASH, '0', DASH]

/** The eight cells. Before the attendance import, live attendees, show rate and qualified leads say so instead of 0. */
function Cells({ c, state }: { c: Cols; state: State }) {
  const pending = state === 'registered' ? 'after the webinar' : state === 'waiting_attendance' ? 'waiting on attendance import' : null
  const att = (v: string) => (pending ? <td className={`${TD} text-gray-400 italic`}>{pending}</td> : <td className={TD}>{v}</td>)
  return (
    <>
      <td className={TD}>{int(c.registrants)}</td>
      {att(int(c.attendees))}
      {att(pct(c.show_rate))}
      {att(int(c.qualified))}
      <td className={TD}>{int(c.booked)}</td>
      <td className={TD}>{close(c.close_rate)}</td>
      <td className={TD}>{int(c.buyers)}</td>
      <td className={TD}>{usd(c.cost_per_booked_call)}</td>
    </>
  )
}

function Waiting({ note }: { note?: string }) {
  return <td colSpan={8} className={`${TD} text-center text-gray-400 italic`}>waiting on import{note ? <span className="not-italic"> ({note})</span> : null}</td>
}

function Outside({ o }: { o: Cols['outside'] }) {
  const parts = [o.booked && `${o.booked} booked`, o.held && `${o.held} held`, o.buyers && `${o.buyers} ${o.buyers === 1 ? 'buyer' : 'buyers'}`].filter(Boolean)
  return parts.length ? <> Outside the window, not counted: {parts.join(', ')}.</> : null
}

const kept = (v: number) => <span style={v < 0 ? { color: ERROR } : undefined}>{v < 0 ? `-${usd(-v)}` : usd(v)}</span>
const noAmount = (n: number) => (n ? ` ${n} ${n === 1 ? 'enrollment has' : 'enrollments have'} no amount.` : '')

/** "What we kept" for one webinar: revenue, delivery cost, giveaway delivery, ad spend, kept. Waiting shows ad spend only. */
function Kept({ w }: { w: ScorecardEntry }) {
  if (w.state === 'unavailable') return null
  return (
    <div className="border border-gray-100 rounded-lg p-3">
      <p className="text-[10px] text-gray-500 font-medium uppercase tracking-wider mb-1">What we kept, {w.label}</p>
      {w.state === 'waiting' ? (
        <p className="text-xs text-np-dark">Ad spend {usd(w.webinar_spend.total)}. <span className="text-gray-400 italic">waiting on import</span></p>
      ) : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-2 text-xs">
            <div><p className="text-[10px] text-gray-500">Revenue</p><p className="font-semibold text-np-dark">{usd(w.row.margin.revenue)}</p></div>
            <div><p className="text-[10px] text-gray-500">Delivery cost</p><p className="font-semibold text-np-dark">{usd(w.row.margin.delivery)}</p></div>
            <div><p className="text-[10px] text-gray-500">Giveaway delivery</p><p className="font-semibold text-np-dark">{usd(w.row.margin.giveaway_delivery)}</p></div>
            <div><p className="text-[10px] text-gray-500">Ad spend</p><p className="font-semibold text-np-dark">{usd(w.row.margin.ad_spend)}</p></div>
            <div><p className="text-[10px] text-gray-500">Kept</p><p className="font-bold">{kept(w.row.margin.kept)}</p></div>
          </div>
          <p className="text-[10px] text-gray-400 mt-1">Revenue is the enrolled amounts of buyers inside the window. Delivery: Phase 1 cost per buyer, plus the Phase 2 and Phase 3 cohort costs divided by cohort size for a series buyer (an amount at or above the midpoint of the two prices). Giveaway delivery: Phase 1 cost for each giveaway winner with no revenue ({w.row.margin.giveaway_winners}). When a buyer has a payment row derived from the platform, only those rows count as revenue.{noAmount(w.row.margin.no_amount)}</p>
        </>
      )}
    </div>
  )
}

export function WebinarScorecard({ entries, windowDays }: { entries: ScorecardEntry[]; windowDays: number }) {
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const targets = Array.from(new Set(entries.map((e) => e.show_rate_target)))
  const target = targets[0] ?? 0.4
  return (
    <div className="bg-white border border-gray-100 rounded-xl p-4 space-y-2">
      <div>
        <p className="text-sm font-bold text-np-dark">Webinar scorecard</p>
        <p className="text-[11px] text-gray-500">These numbers cover the whole webinar and do not follow the range switch.</p>
        {entries.map((w) => w.state === 'unavailable' ? null : (
          <p key={w.key} className="text-[11px] text-gray-500">{entries.length > 1 ? `${w.label}: ` : ''}Events as of {asOf(w.events_as_of)}. State: {STATE_LABEL[w.state]}.{w.frozen_at ? ` Frozen ${asOf(w.frozen_at)}: later data changes do not move these numbers.` : ''}{w.not_frozen ? ' Completed but not frozen: shown live.' : ''}</p>
        ))}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b border-gray-100">
              <th className={`${TH} text-left`}>Webinar</th>
              <th className={TH}>Registrants</th>
              <th className={TH}>Live attendees</th>
              <th className={TH}>Show rate<span className="block normal-case tracking-normal text-gray-400">{targets.length > 1 ? targets.map((t) => `${Math.round(t * 100)}%`).join(' or ') + ' by campaign' : `target ${Math.round(target * 100)}% or more`}</span></th>
              <th className={TH}>Qualified leads (proposed)</th>
              <th className={TH}>Calls booked</th>
              <th className={TH}>Close rate</th>
              <th className={TH}>Buyers</th>
              <th className={TH}>Cost per booked call</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((w) => (
              <Fragment key={w.key}>
                <tr className="border-b border-gray-50">
                  <td className={`${TD} text-left font-semibold`}>
                    {w.state === 'unavailable' ? w.label : (
                      <button onClick={() => setOpen({ ...open, [w.key]: !open[w.key] })} className="inline-flex items-center gap-1 font-semibold" aria-expanded={!!open[w.key]}>
                        {open[w.key] ? <ChevronDown size={12} /> : <ChevronRight size={12} />} {w.label}
                      </button>
                    )}
                  </td>
                  {w.state === 'unavailable'
                    ? <td colSpan={8} className={`${TD} text-center`} style={{ color: ERROR }}>Unavailable: {w.reason}</td>
                    : w.state === 'waiting' ? <Waiting /> : <Cells c={w.row} state={w.state} />}
                </tr>
                {w.state !== 'unavailable' && open[w.key] && (
                  <>
                    <tr><td colSpan={9} className="text-[10px] text-gray-500 font-medium uppercase tracking-wider px-2 pt-2 pb-1 bg-gray-50">By hook</td></tr>
                    {w.hooks.map((h) => (
                      <tr key={h.hook} className="border-b border-gray-50 bg-gray-50/50">
                        <td className={`${TD} text-left pl-6`}>{h.hook}</td>
                        {w.state === 'waiting' ? <Waiting note={h.spend == null ? 'no spend' : `spend ${usd(h.spend)}`} /> : <Cells c={h} state={w.state} />}
                      </tr>
                    ))}
                    {w.state === 'ready' && (
                      <tr className="bg-gray-50/50">
                        <td colSpan={9} className="px-2 py-1 text-[10px] text-gray-500">
                          Attendance by hook: {w.hooks.filter((h) => h.registrants > 0).map((h) => `${h.hook} stayed to end ${h.stayed} of ${h.attendees}, registered on Zoom ${h.zoom_registered} of ${h.registrants}`).join('; ') || 'no registrants'}.
                        </td>
                      </tr>
                    )}
                    {w.state !== 'waiting' && (
                      <tr className="bg-gray-50/50">
                        <td colSpan={9} className="px-2 py-2">
                          <p className="text-[10px] text-gray-500 font-medium uppercase tracking-wider mb-1">What we kept, by hook</p>
                          <table className="w-full">
                            <thead><tr>{['Hook', 'Revenue', 'Delivery cost', 'Giveaway delivery', 'Ad spend', 'Kept'].map((x, i) => <th key={x} className={`${TH} ${i ? '' : 'text-left'}`}>{x}</th>)}</tr></thead>
                            <tbody>
                              {w.hooks.map((h) => (
                                <tr key={h.hook} className="border-b border-gray-50">
                                  <td className={`${TD} text-left pl-4`}>{h.hook}</td>
                                  <td className={TD}>{usd(h.margin.revenue)}</td>
                                  <td className={TD}>{usd(h.margin.delivery)}</td>
                                  <td className={TD}>{usd(h.margin.giveaway_delivery)}</td>
                                  <td className={TD}>{usd(h.margin.ad_spend)}</td>
                                  <td className={TD}>{kept(h.margin.kept)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </td>
                      </tr>
                    )}
                  </>
                )}
              </Fragment>
            ))}
            <tr className="bg-np-blue/5">
              <td className={`${TD} text-left`}><span className="font-semibold">Baseline</span> <span className="text-gray-500">Last webinar (before Dec 3)</span></td>
              {BASELINE.map((v, i) => <td key={i} className={TD}>{v}</td>)}
            </tr>
          </tbody>
        </table>
      </div>
      {entries.map((w) => <Kept key={w.key} w={w} />)}
      <div className="text-[10px] text-gray-500 space-y-0.5">
        {entries.map((w) => w.state === 'unavailable' ? null : (
          <p key={w.key}>
            {w.label}: webinar spend {usd(w.webinar_spend.total)} (hook ads H0 to H7 and W1, through {startDay(w.start_at)}); cost per booked call is that spend over calls booked.
            {w.state !== 'waiting' && <Outside o={w.row.outside} />}
            {w.state !== 'waiting' && w.row.winners_left_out > 0 && <> Buyers leave out {w.row.winners_left_out} giveaway {w.row.winners_left_out === 1 ? 'winner' : 'winners'} with no amount (not in close rate either; see Giveaway delivery).</>}
          </p>
        ))}
        {entries.map((w) => w.state !== 'ready' ? null : (
          <p key={`${w.key}-att`}>
            {w.label} attendance: stayed to end {int(w.row.stayed)}{share(w.row.stayed, w.row.attendees)} of live attendees; registered on Zoom {int(w.row.zoom_registered)}{share(w.row.zoom_registered, w.row.registrants)} of registrants; attended without registering {int(w.walk_ins)}, not in the show rate.
          </p>
        ))}
        <p>Registrants: one person counts once, from the Klaviyo list, Zoom, the Meta lead form or the live page. Live attendees: Zoom attendance.</p>
        <p>Qualified leads (proposed): attended and answered Ready now or In the next few months. The definition is proposed and waits on Cameron.</p>
        <p>Calls booked, close rate and buyers count inside {windowDays} days of first touch. Close rate is buyers over calls held, n/a with no call held. A giveaway winner with no amount is not a buyer. A number outside the window is shown above when it is not 0.</p>
        <p>Live attendees, show rate and qualified leads read "after the webinar" before it starts and "waiting on attendance import" until the Zoom participant import has run; they never read 0 while an import is missing.</p>
        <p>2027 discovery calls per week at a 40% close rate: 5 in January, 17 to 21 April to June, 21 to 25 August to October.</p>
      </div>
    </div>
  )
}
