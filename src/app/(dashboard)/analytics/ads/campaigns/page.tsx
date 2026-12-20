'use client'

// Campaigns (superadmin only), URL /analytics/ads/campaigns. The setup form for the next webinar, with no code change
// (hub-analytics inbox 016 item 6), and the list of campaigns with Complete (freezes the scorecard) and Reopen.
// Talks to /api/campaigns. The pipeline must already exist, with the eight Choose Your Year stages by name.
import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'

interface Camp {
  key: string; label: string; status: string; event_at: string | null; ad_start: string | null; ad_end: string | null; pipeline_key: string
  settings_key: string; show_rate_target: number; frozen_at: string | null; meeting_id: string | null; meta_form_ids: string[]; klaviyo_list_ids: string[]; workshop_date: string | null
}
interface Waiting { id: string; at: string; name: string; email: string; reason: string; workshop: string | null; utm_campaign: string | null }
interface Listing { source: 'table' | 'fallback'; reason: string; campaigns: Camp[]; pipelines: { key: string; name: string }[]; unassigned?: Waiting[]; unassigned_failed?: boolean }

const when = (iso: string | null) => (iso ? `${new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' })} ET` : 'not set')
const EMPTY = { label: '', key: '', event_date: '', event_time: '12:00', ad_start: '', ad_end: '', pipeline_key: '', meeting_id: '', show_rate_pct: '40', meta_form_ids: '', klaviyo_list_ids: '', workshop_date: '', meta_campaign_match: '', drawing_time: '', auto_pull: true }
const FIELD = 'border border-gray-200 rounded-lg px-2 py-1.5 text-xs w-full'

export default function CampaignsPage() {
  const [data, setData] = useState<Listing | null>(null)
  const [allowed, setAllowed] = useState<boolean | null>(null)
  const [form, setForm] = useState(EMPTY)
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    const r = await fetch('/api/campaigns', { cache: 'no-store' })
    if (r.status === 403) { setAllowed(false); return }
    setAllowed(true)
    if (r.ok) setData(await r.json())
  }, [])
  useEffect(() => { load().catch(() => setMsg('The campaigns could not be loaded.')) }, [load])

  const send = async (method: 'POST' | 'PATCH', body: unknown) => {
    setBusy(true); setMsg(null)
    try {
      const r = await fetch('/api/campaigns', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const d = await r.json().catch(() => ({}))
      setMsg(r.ok ? 'Saved.' : (d.error || 'That did not work.'))
      if (r.ok) { if (method === 'POST') setForm(EMPTY); await load() }
    } catch { setMsg('That did not work.') } finally { setBusy(false) }
  }
  const set = (k: keyof typeof EMPTY) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm((f) => ({ ...f, [k]: e.target.type === 'checkbox' ? (e.target as HTMLInputElement).checked : e.target.value }))

  if (allowed === false) return <p className="p-6 text-sm text-gray-600">Campaigns are set up by superadmins.</p>
  return (
    <div className="p-6 max-w-4xl space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-bold text-np-dark">Campaigns</h1>
        <Link href="/analytics/ads" className="text-xs text-np-blue">Back to Ads</Link>
      </div>
      {msg && <p className="text-xs text-gray-700" role="status">{msg}</p>}
      {data?.source === 'fallback' && (
        <p className="text-xs rounded-lg border border-yellow-300 bg-yellow-50 p-3 text-yellow-900">
          Campaign records are not in use ({data.reason === 'table_missing' ? 'the campaigns table has not been applied yet (hub_271)' : data.reason === 'kill_switch' ? 'switched off in settings' : data.reason.replace(/_/g, ' ')}). Every sign-up and dashboard uses Choose Your Year, Dec 15, as before.
        </p>
      )}

      <section className="bg-white border border-gray-100 rounded-xl p-4">
        <h2 className="text-sm font-bold text-np-dark mb-3">Campaigns</h2>
        {!data?.campaigns.length && <p className="text-xs text-gray-500">None yet.</p>}
        <ul className="space-y-3">
          {data?.campaigns.map((c) => (
            <li key={c.key} className="text-xs text-gray-700 border-t border-gray-100 pt-3 first:border-0 first:pt-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-np-dark">{c.label} <span className="font-normal text-gray-500">({c.status}{c.frozen_at ? `, frozen ${when(c.frozen_at)}` : ''})</span></span>
                <span className="flex gap-2">
                  {c.status === 'planned' && <button disabled={busy} onClick={() => send('PATCH', { key: c.key, action: 'activate' })} className="px-2 py-1 border rounded-lg">Make active</button>}
                  {c.status !== 'completed' && <button disabled={busy} onClick={() => { if (confirm(`Mark ${c.label} completed and freeze its scorecard? Its numbers stop moving.`)) send('PATCH', { key: c.key, action: 'complete' }) }} className="px-2 py-1 border rounded-lg">Complete and freeze</button>}
                  {c.status === 'completed' && <button disabled={busy} onClick={() => send('PATCH', { key: c.key, action: 'reopen' })} className="px-2 py-1 border rounded-lg">Reopen</button>}
                </span>
              </div>
              <p className="text-gray-500">Event {when(c.event_at)}. Ads {c.ad_start ?? 'from the start'} to {c.ad_end ?? 'the event date'}. Pipeline {c.pipeline_key}. Settings {c.settings_key}. Zoom {c.meeting_id ?? 'not set'}. Workshop date {c.workshop_date ?? (c.event_at ? new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(c.event_at)) : 'not set')}. Show-rate target {Math.round(c.show_rate_target * 100)}%.</p>
            </li>
          ))}
        </ul>
      </section>

      {(data?.unassigned?.length || data?.unassigned_failed) ? (
        <section className="bg-white border border-yellow-300 rounded-xl p-4">
          <h2 className="text-sm font-bold text-np-dark mb-1">Unassigned sign-ups ({data.unassigned?.length ?? 0})</h2>
          {data.unassigned_failed && <p className="text-xs text-gray-700">They could not be read. Reload to try again.</p>}
          <p className="text-xs text-gray-500 mb-2">Nobody could place these. Assigning adds the campaign tag and places the card at Registered. Nothing is sent and nobody is enrolled.</p>
          <ul className="space-y-2">
            {data.unassigned?.map((u) => (
              <li key={u.id} className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-700 border-t border-gray-100 pt-2">
                <span>{u.name || u.email || 'No name'} {u.name && u.email ? `(${u.email})` : ''}, {when(u.at)}. Why: {u.reason.replace(/_/g, ' ')}{u.workshop ? `, workshop ${u.workshop}` : ''}{u.utm_campaign ? `, utm ${u.utm_campaign}` : ''}.</span>
                <select aria-label="Assign to campaign" className="border border-gray-200 rounded-lg px-2 py-1 text-xs" disabled={busy} value=""
                  onChange={(e) => { if (e.target.value) send('PATCH', { key: e.target.value, action: 'assign', event_id: u.id }) }}>
                  <option value="">Assign to...</option>
                  {data.campaigns.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                </select>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="bg-white border border-gray-100 rounded-xl p-4">
        <h2 className="text-sm font-bold text-np-dark mb-1">Set up a new campaign</h2>
        <p className="text-xs text-gray-500 mb-3">It starts as planned, with its own settings, so the earlier campaign&apos;s numbers do not change. The ads start date is required: it keeps this campaign from counting an earlier campaign&apos;s spend. Times are New York time.</p>
        <form className="grid grid-cols-1 md:grid-cols-2 gap-3" onSubmit={(e) => { e.preventDefault(); send('POST', form) }}>
          <label className="text-xs">Name<input className={FIELD} value={form.label} onChange={set('label')} placeholder="Choose Your Year, Dec 29" required /></label>
          <label className="text-xs">Key (optional)<input className={FIELD} value={form.key} onChange={set('key')} placeholder="made from the name" /></label>
          <label className="text-xs">Event date<input type="date" className={FIELD} value={form.event_date} onChange={set('event_date')} required /></label>
          <label className="text-xs">Event start time<input type="time" className={FIELD} value={form.event_time} onChange={set('event_time')} required /></label>
          <label className="text-xs">Ads start date<input type="date" className={FIELD} value={form.ad_start} onChange={set('ad_start')} required /></label>
          <label className="text-xs">Ads end date (empty: the event date)<input type="date" className={FIELD} value={form.ad_end} onChange={set('ad_end')} /></label>
          <label className="text-xs">Pipeline
            <select className={FIELD} value={form.pipeline_key} onChange={set('pipeline_key')} required>
              <option value="">Pick one</option>
              {data?.pipelines.map((p) => <option key={p.key} value={p.key}>{p.name} ({p.key})</option>)}
            </select>
          </label>
          <label className="text-xs">Zoom meeting id<input className={FIELD} value={form.meeting_id} onChange={set('meeting_id')} inputMode="numeric" /></label>
          <label className="text-xs">Workshop date the sign-up page sends (empty: the event date)<input type="date" className={FIELD} value={form.workshop_date} onChange={set('workshop_date')} /></label>
          <label className="text-xs">Meta campaign name contains (empty: all hook ad spend)<input className={FIELD} value={form.meta_campaign_match} onChange={set('meta_campaign_match')} placeholder="Choose Your Year Dec 30" /></label>
          <label className="text-xs">Drawing time (New York, empty: none)<input type="time" className={FIELD} value={form.drawing_time} onChange={set('drawing_time')} /></label>
          <label className="text-xs flex items-center gap-2"><input type="checkbox" checked={form.auto_pull} onChange={set('auto_pull')} />Pull Zoom registrants automatically</label>
          <label className="text-xs">Show-rate target (%)<input type="number" min={0} max={100} className={FIELD} value={form.show_rate_pct} onChange={set('show_rate_pct')} /></label>
          <label className="text-xs">Meta form ids (comma separated)<input className={FIELD} value={form.meta_form_ids} onChange={set('meta_form_ids')} /></label>
          <label className="text-xs md:col-span-2">Klaviyo list ids (comma separated)<input className={FIELD} value={form.klaviyo_list_ids} onChange={set('klaviyo_list_ids')} /></label>
          <div className="md:col-span-2"><button type="submit" disabled={busy || data?.source === 'fallback'} className="px-3 py-1.5 text-xs rounded-lg bg-np-blue text-white disabled:opacity-50">Create campaign</button></div>
        </form>
      </section>
    </div>
  )
}
