'use client'

// All campaigns side by side (inbox 018 e, 019): one row per campaign from the same scorecard entries, then the
// Unassigned row (sign-ups nobody could place), which staff file on /analytics/ads/campaigns.
import Link from 'next/link'
import type { ScorecardEntry } from './scorecard'

export interface Unassigned { count: number; reasons: Record<string, number>; failed: boolean }

const TH = 'text-[10px] text-gray-500 font-medium uppercase tracking-wider text-right px-2 py-2 align-bottom'
const TD = 'text-xs text-np-dark text-right px-2 py-1.5 whitespace-nowrap'
const usd = (v: number | null | undefined) => (v == null ? '-' : `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
const HEAD = ['Sign-ups', 'Ad spend', 'Cost per sign-up', 'Show rate', 'Calls booked', 'Held', 'Enrolled', 'Revenue', 'Sign-ups by hook']

export function CampaignCompare({ entries, unassigned }: { entries: ScorecardEntry[]; unassigned?: Unassigned }) {
  const waiting = !!unassigned && (unassigned.count > 0 || unassigned.failed)
  if (entries.length < 2 && !waiting) return null
  return (
    <div className="bg-white border border-gray-100 rounded-xl p-4 overflow-x-auto">
      <p className="text-sm font-bold text-np-dark">Campaigns side by side</p>
      <table className="w-full">
        <thead><tr className="border-b border-gray-100"><th className={`${TH} text-left`}>Campaign</th>{HEAD.map((h) => <th key={h} className={TH}>{h}</th>)}</tr></thead>
        <tbody>
          {entries.map((w) => {
            if (w.state === 'unavailable') return <tr key={w.key} className="border-b border-gray-50"><td className={`${TD} text-left font-semibold`}>{w.label}</td><td colSpan={HEAD.length} className={`${TD} text-center`}>Unavailable: {w.reason}</td></tr>
            const r = w.row
            return (
              <tr key={w.key} className="border-b border-gray-50">
                <td className={`${TD} text-left font-semibold`}>{w.label}</td>
                <td className={TD}>{r.registrants}</td>
                <td className={TD}>{usd(w.webinar_spend.total)}</td>
                <td className={TD}>{r.registrants ? usd(w.webinar_spend.total / r.registrants) : '-'}</td>
                <td className={TD}>{w.state !== 'ready' || r.show_rate == null ? '-' : `${(r.show_rate * 100).toFixed(1)}%`} <span className="text-gray-400">of {Math.round(w.show_rate_target * 100)}%</span></td>
                <td className={TD}>{r.booked}</td>
                <td className={TD}>{r.held}</td>
                <td className={TD}>{r.buyers}</td>
                <td className={TD}>{usd(r.margin.revenue)}</td>
                <td className={`${TD} whitespace-normal`}>{w.hooks.filter((h) => h.registrants > 0).map((h) => `${h.hook} ${h.registrants}`).join(', ') || '-'}</td>
              </tr>
            )
          })}
          {waiting && (
            <tr>
              <td className={`${TD} text-left font-semibold`}>Unassigned</td>
              <td className={TD}>{unassigned!.failed ? '-' : unassigned!.count}</td>
              <td colSpan={HEAD.length - 1} className={`${TD} text-left whitespace-normal`}>
                {unassigned!.failed ? 'The unassigned sign-ups could not be read.' : <>Why: {Object.entries(unassigned!.reasons).map(([k, n]) => `${k.replace(/_/g, ' ')} ${n}`).join(', ')}. <Link href="/analytics/ads/campaigns" className="text-np-blue">Assign them</Link></>}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}
