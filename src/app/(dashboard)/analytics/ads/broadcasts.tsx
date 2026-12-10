'use client'

// The Broadcasts section of the Ads page (hub-analytics inbox 006): one row per Hub broadcast, newest first, below
// the webinar scorecard and What we kept. Read-only. Data: the broadcasts block of GET /api/analytics/ads, computed
// in src/lib/ads/broadcasts.ts from the send rows and message_sends, never from the counters on hub_broadcasts.
import { Download } from 'lucide-react'
import { hookTestRows, HOOK_TESTS, type BroadcastRow, type HookTest } from '@/lib/ads/broadcasts'

export type BroadcastsBlock = ({ state: 'ready'; rows: BroadcastRow[] } | { state: 'unavailable'; reason: string }) & { window_days: number }

const ERROR = '#dc2626'
const DASH = '-'
const TH = 'text-[10px] text-gray-500 font-medium uppercase tracking-wider text-right px-2 py-2 align-bottom'
const TD = 'text-xs text-np-dark text-right px-2 py-1.5 whitespace-nowrap'
const int = (v: number | null | undefined) => (v == null ? DASH : v.toLocaleString('en-US'))
const pct = (v: number | null | undefined, d = 1) => (v == null ? DASH : `${(v * 100).toFixed(d)}%`)
const ny = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }) : DASH)
const words = (v: string) => <span className="text-gray-400 italic">{v}</span>
/** A count with its rate, or words when the column is not tracked or waiting. */
function CountRate({ n, r, d = 1 }: { n: number | string | null; r: number | string | null; d?: number }) {
  if (typeof n === 'string') return words(n)
  return <>{int(n)}{n != null ? <span className="text-gray-400"> ({typeof r === 'string' ? r : pct(r, d)})</span> : null}</>
}

/**
 * Hook test summary (inbox 008): one row per hook in the test's fixed order, facts only. Never sorted by result, no
 * winner named, no row highlighted.
 */
function HookTestTable({ rows, test }: { rows: BroadcastRow[]; test: HookTest }) {
  const lines = hookTestRows(rows, test)
  if (!lines) return null
  const cell = (v: number | string | null, rate: number | string | null) =>
    typeof v === 'string' ? words(v) : v == null ? DASH : <>{int(v)}{rate != null && typeof rate === 'number' ? <span className="text-gray-400"> ({pct(rate)})</span> : null}</>
  return (
    <div className="pt-2 space-y-1">
      <p className="text-[11px] font-semibold text-np-dark">Hook test: {test.label}</p>
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b border-gray-100">
              <th className={`${TH} text-left`}>Hook</th>
              <th className={TH}>Sent (group size)</th>
              <th className={TH}>Delivered</th>
              <th className={TH}>Clicked (rate over delivered)</th>
              <th className={TH}>Choose Your Year sign-ups (rate over sent)</th>
              <th className={TH}>Discovery calls booked</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.hook} className="border-b border-gray-50">
                <td className={`${TD} text-left`}><span className="font-semibold">{l.hook_label}</span><span className="text-[10px] text-gray-400"> {l.hook}</span></td>
                <td className={TD}>{int(l.sent)}</td>
                <td className={TD}>{int(l.delivered)}</td>
                <td className={TD}>{cell(l.clicked, l.click_rate)}</td>
                <td className={TD}>{cell(l.signups, l.signup_rate)}</td>
                <td className={TD}>{int(l.booked)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-[10px] text-gray-500">Groups are random fifths of one list sent at the same time. Sign-ups reach the Hub with the Klaviyo import after Dec 15, so on Dec 10 compare clicks; compare sign-ups after the import.</p>
    </div>
  )
}

export function BroadcastsSection({ block, onExport, lastFile }: { block: BroadcastsBlock | undefined; onExport: () => void; lastFile: string | null }) {
  const days = block?.window_days ?? 14
  return (
    <div className="bg-white border border-gray-100 rounded-xl p-4 space-y-2">
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div>
          <p className="text-sm font-bold text-np-dark">Broadcasts</p>
          <p className="text-[11px] text-gray-500">These numbers do not follow the range switch. Unsubscribes and discovery calls are counted for {days} days after each send.</p>
        </div>
        <div className="flex items-center gap-2">
          {lastFile && <span className="text-[10px] text-gray-500">Last export: {lastFile}</span>}
          <button onClick={onExport} disabled={!block} className="px-2.5 py-1 text-[11px] rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 inline-flex items-center gap-1 disabled:opacity-50"><Download size={11} /> Export broadcasts</button>
        </div>
      </div>
      {!block ? <p className="text-xs text-gray-400">Not loaded.</p>
        : block.state === 'unavailable' ? <p className="text-xs" style={{ color: ERROR }}>Unavailable: {block.reason}</p>
        : block.rows.length === 0 ? <p className="text-xs text-gray-400">No broadcast has a send yet.</p> : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-gray-100">
                  <th className={`${TH} text-left`}>Broadcast</th>
                  <th className={TH}>Sent</th>
                  <th className={TH}>Delivered</th>
                  <th className={TH}>Bounced</th>
                  <th className={TH}>Complained</th>
                  <th className={TH}>Opened</th>
                  <th className={TH}>Clicked</th>
                  <th className={TH}>Unsubscribed after the send</th>
                  <th className={TH}>Discovery calls booked</th>
                  <th className={TH}>Choose Your Year sign-ups</th>
                </tr>
              </thead>
              <tbody>
                {block.rows.map((r) => (
                  <tr key={r.id} className="border-b border-gray-50 align-top">
                    <td className={`${TD} text-left whitespace-normal`}>
                      <span className="font-semibold">{r.name}</span>
                      <span className="block text-[10px] text-gray-500">
                        {r.dry_run ? `dry run${r.hook ? `, hook ${r.hook}` : ''}` : `${r.kind.replace('_', '-')}, ${r.sending ? 'sending' : r.status}, ${ny(r.first_sent_at)} to ${ny(r.last_sent_at)} ET`}
                      </span>
                    </td>
                    {r.dry_run ? (
                      <>
                        <td className={TD}>would send {int(r.would_send)}</td>
                        {Array.from({ length: 8 }, (_, i) => <td key={i} className={TD}>{DASH}</td>)}
                      </>
                    ) : (
                      <>
                        <td className={TD}>{int(r.sent)}{r.audience != null ? <span className="text-gray-400"> of {int(r.audience)}</span> : null}</td>
                        <td className={TD}><CountRate n={r.delivered} r={r.delivered_rate} /></td>
                        <td className={TD}><CountRate n={r.bounced} r={r.bounce_rate} /></td>
                        <td className={TD} style={r.complaint_alert ? { color: ERROR } : undefined}>
                          <CountRate n={r.complained} r={r.complaint_rate} d={2} />
                          {r.complaint_alert && <span className="block font-bold">Alert, above {pct(r.complaint_threshold, 2)}</span>}
                        </td>
                        <td className={TD}><CountRate n={r.opened} r={r.open_rate} /></td>
                        <td className={TD}><CountRate n={r.clicked} r={r.click_rate} /></td>
                        <td className={TD}>{int(r.unsubscribed)}</td>
                        <td className={TD}>{int(r.booked)}</td>
                        <td className={TD}>{r.hook === null ? DASH : typeof r.signups === 'string' ? words(r.signups) : int(r.signups)}{r.hook ? <span className="block text-[10px] text-gray-400">hook {r.hook}</span> : null}</td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
            {HOOK_TESTS.map((t) => <HookTestTable key={t.label} rows={block.rows} test={t} />)}
          </div>
        )}
      <div className="text-[10px] text-gray-500 space-y-0.5">
        <p>Every number is counted from the broadcast&apos;s own send rows and their messages, not from the counters on the broadcast. Sent is a real (not dry run) message Resend accepted; delivered and bounce rates are over sent, complaint, open and click rates over delivered. A dry run shows its would-send count only.</p>
        <p>Complaint alert: above the broadcast&apos;s own complaint threshold; with nothing delivered there is never an alert.</p>
        <p>Opened and clicked read &quot;not tracked&quot; until a message of the broadcast carries an open or click stamp. Resend reports opens and clicks only when open and click tracking are on for the sending domain in Resend; the Hub does not switch them on.</p>
        <p>Unsubscribed after the send: an email marketing revoke within {days} days after the contact&apos;s send, credited to the most recent broadcast they got before it. Revokes from a complaint or a hard bounce are left out; they are in their own columns.</p>
        <p>Discovery calls booked: ad_events booked with external_id booking:&lt;id&gt; for contacts in the audience, at after the send, within {days} days, credited to the most recent broadcast sent to that contact before the booking; one contact counts once. It is counted by contact, not by person: a booking that lands on another card of the same person is not seen.</p>
        <p>Choose Your Year sign-ups: sign-ups credited to the broadcast&apos;s hook key (contact_attribution utm_content, case ignored). They sit in Klaviyo until the import after Dec 15, so the cell reads &quot;waiting on import&quot; while the webinar scorecard does. A broadcast with no known hook key shows a dash.</p>
        <p>A broadcast has no ad spend, so the value column is bookings and sign-ups only.</p>
        {block?.state === 'ready' && block.rows.filter((r) => r.counter_differences.length).map((r) => (
          <p key={r.id}>{r.name}: the broadcast&apos;s stored counters differ from this count ({r.counter_differences.map((c) => `${c.column} stored ${c.stored}, counted ${c.counted}`).join('; ')}). This page shows its own count.</p>
        ))}
      </div>
    </div>
  )
}
