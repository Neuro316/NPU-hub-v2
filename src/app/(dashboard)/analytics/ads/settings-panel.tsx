'use client'

// The hub_ads settings panel on the Ads page, collapsed by default. Saves the whole hub_ads object, merged over the
// current value so unknown keys survive, through the existing PUT /api/settings (org admins; credentials refused).
// No secret field exists here and none is ever added: the token and the ad account id are environment variables.
import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, Save, Loader2 } from 'lucide-react'
import { includeCampaign, perPerson, HUB_ADS_VALID, type HubAds } from '@/lib/ads/roi'

export interface CampaignSpend { campaign_name: string | null; spend: number; kept: boolean }

const ERROR = '#dc2626'
const GOOD = '#16a34a'
const LABEL = 'text-[10px] text-gray-500 font-medium uppercase tracking-wider'
const INPUT = 'w-full px-2 py-1 text-xs border border-gray-200 rounded-lg'

interface Form {
  dataset_id: string; attribution_window_days: string; phase1_cost: string; phase2_cohort_cost: string; phase3_cohort_cost: string
  cohort_size: string; phase1_price: string; series_price: string; complaint_pct: string; include: string
}
const toForm = (s: HubAds): Form => ({
  dataset_id: s.dataset_id, attribution_window_days: String(s.attribution_window_days),
  phase1_cost: String(s.phase1_cost), phase2_cohort_cost: String(s.phase2_cohort_cost), phase3_cohort_cost: String(s.phase3_cohort_cost),
  cohort_size: String(s.cohort_size), phase1_price: String(s.program_prices.phase1), series_price: String(s.program_prices.series),
  complaint_pct: String(Math.round(s.complaint_alert_rate * 100 * 10000) / 10000), include: s.campaign_name_include.join('\n'),
})
const n = (v: string) => (v.trim() === '' ? NaN : Number(v))
const usd = (v: number | null) => (v == null || !Number.isFinite(v) ? '-' : `$${v.toLocaleString('en-US', { maximumFractionDigits: 2 })}`)

export function SettingsPanel({ orgId, settings, campaigns, onSaved }: { orgId: string; settings: HubAds; campaigns: CampaignSpend[]; onSaved: () => void }) {
  const [open, setOpen] = useState(false)
  const [f, setF] = useState<Form>(() => toForm(settings))
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  useEffect(() => { setF(toForm(settings)) }, [settings])

  const set = (k: keyof Form) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value })
  const include = f.include.split('\n').map((x) => x.trim()).filter(Boolean)
  const size = n(f.cohort_size)

  function validate(): string | null {
    const money: [string, string][] = [['Phase 1 cost', f.phase1_cost], ['Phase 2 cost', f.phase2_cohort_cost], ['Phase 3 cost', f.phase3_cohort_cost], ['Phase 1 price', f.phase1_price], ['Series price', f.series_price]]
    for (const [label, v] of money) if (!Number.isFinite(n(v)) || !HUB_ADS_VALID.money(n(v))) return `${label} must be a number, not negative.`
    if (!Number.isFinite(size) || !HUB_ADS_VALID.cohort_size(size)) return 'Cohort size must be a whole number, at least 1.'
    const w = n(f.attribution_window_days)
    if (!Number.isFinite(w) || !HUB_ADS_VALID.attribution_window_days(w)) return 'The attribution window must be a whole number of days from 1 to 365.'
    const rate = n(f.complaint_pct) / 100
    if (!Number.isFinite(rate) || !HUB_ADS_VALID.complaint_alert_rate(rate)) return 'The complaint alert rate must be between 0% and 100%.'
    return null
  }

  async function save() {
    const problem = validate()
    if (problem) { setMsg({ ok: false, text: problem }); return }
    setSaving(true); setMsg(null)
    const value: HubAds = {
      ...settings,
      dataset_id: f.dataset_id.trim(),
      attribution_window_days: n(f.attribution_window_days),
      phase1_cost: n(f.phase1_cost), phase2_cohort_cost: n(f.phase2_cohort_cost), phase3_cohort_cost: n(f.phase3_cohort_cost),
      cohort_size: size,
      program_prices: { ...settings.program_prices, phase1: n(f.phase1_price), series: n(f.series_price) },
      complaint_alert_rate: n(f.complaint_pct) / 100,
      campaign_name_include: include,
    }
    try {
      const r = await fetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ org_id: orgId, setting_key: 'hub_ads', setting_value: value }) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) setMsg({ ok: false, text: d.error || `The save was refused (${r.status}).` })
      else { setMsg({ ok: true, text: 'Saved.' }); onSaved() }
    } catch {
      setMsg({ ok: false, text: 'The save failed. Try again.' })
    } finally {
      setSaving(false)
    }
  }

  const field = (label: string, k: keyof Form, type = 'number') => (
    <label className="block space-y-1"><span className={LABEL}>{label}</span><input type={type} value={f[k]} onChange={set(k)} className={INPUT} /></label>
  )

  return (
    <div className="bg-white border border-gray-100 rounded-xl p-4">
      <button onClick={() => setOpen(!open)} className="flex items-center gap-1 text-xs font-semibold text-np-dark">
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />} Ads settings
      </button>
      {open && (
        <div className="mt-3 grid md:grid-cols-2 gap-4">
          <div className="space-y-3">
            {field('Dataset id (pixel)', 'dataset_id', 'text')}
            {field('Attribution window (days)', 'attribution_window_days')}
            <div className="grid grid-cols-2 gap-2">
              {field('Phase 1 cost per enrollment ($)', 'phase1_cost')}
              {field('Cohort size', 'cohort_size')}
              {field('Phase 2 cost per cohort ($)', 'phase2_cohort_cost')}
              {field('Phase 3 cost per cohort ($)', 'phase3_cohort_cost')}
            </div>
            <p className="text-[11px] text-gray-500">
              Per person: Phase 2 {usd(perPerson(n(f.phase2_cohort_cost), size))}, Phase 3 {usd(perPerson(n(f.phase3_cohort_cost), size))} (cohort cost divided by cohort size).
            </p>
            <div className="grid grid-cols-2 gap-2">
              {field('Phase 1 price ($)', 'phase1_price')}
              {field('Series price ($)', 'series_price')}
            </div>
            {field('Complaint alert rate (%)', 'complaint_pct')}
            <div className="flex items-center gap-2">
              <button onClick={save} disabled={saving} className="px-3 py-1.5 text-xs rounded-lg bg-np-blue text-white inline-flex items-center gap-1 disabled:opacity-50">
                {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />} Save
              </button>
              {msg && <span className="text-[11px]" style={{ color: msg.ok ? GOOD : ERROR }}>{msg.text}</span>}
            </div>
          </div>
          <div className="space-y-2">
            <label className="block space-y-1">
              <span className={LABEL}>Campaign include list (one per line; empty keeps every campaign)</span>
              <textarea value={f.include} onChange={set('include')} rows={4} className={INPUT} />
            </label>
            <p className={LABEL}>Campaigns, last 90 days</p>
            {campaigns.length === 0 ? <p className="text-xs text-gray-400">No spend imported yet.</p> : (
              <ul className="space-y-0.5 max-h-64 overflow-y-auto">
                {campaigns.map((c) => {
                  const kept = includeCampaign(c.campaign_name, include)
                  return (
                    <li key={c.campaign_name ?? '(none)'} className="flex justify-between gap-2 text-xs">
                      <span className={kept ? 'text-np-dark' : 'text-gray-400 line-through'}>{c.campaign_name ?? '(no campaign name)'}</span>
                      <span className="whitespace-nowrap" style={{ color: kept ? GOOD : undefined }}>{usd(c.spend)} {kept ? 'kept' : 'left out'}</span>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
