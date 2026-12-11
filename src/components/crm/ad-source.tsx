'use client'

// Contact card > Ad source (inbox 013 item 3, inbox 014 section 3 item 3). Staff only: the data comes from
// GET /api/ads/attribution (withStaff), which never selects a click id value. This block shows only WHETHER a click id
// is present. Shows nothing when the contact has no attribution row.
import { useEffect, useState } from 'react'
import { Megaphone } from 'lucide-react'

interface AdSourceRow {
  source: string | null
  utm_source: string | null
  utm_medium: string | null
  utm_campaign: string | null
  utm_content: string | null
  utm_term: string | null
  landing_page: string | null
  has_click_id: boolean | null
  first_touch_at: string | null
  latest_source: string | null
  latest_medium: string | null
  latest_campaign: string | null
  latest_content: string | null
  latest_term: string | null
  latest_landing_page: string | null
  latest_has_click_id: boolean | null
  latest_booked_at: string | null
}

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '')

function Touch({ title, date, source, medium, campaign, ad, keyword, page, click }: {
  title: string; date: string | null; source: string | null; medium: string | null; campaign: string | null
  ad: string | null; keyword: string | null; page: string | null; click: boolean
}) {
  const rows: Array<[string, string | null]> = [
    ['Source', [source, medium].filter(Boolean).join(' / ') || null], ['Campaign', campaign], ['Ad', ad], ['Keyword', keyword], ['Landing page', page],
  ]
  return (
    <div className="p-2.5 rounded-lg border border-gray-100 space-y-1">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-semibold text-np-dark">{title}</p>
        <span className="text-[9px] text-gray-400">{fmt(date)}</span>
      </div>
      <dl className="space-y-0.5">
        {rows.map(([label, value]) => (
          <div key={label} className="flex gap-2">
            <dt className="text-[10px] text-gray-400 w-20 shrink-0">{label}</dt>
            <dd className="text-[11px] text-np-dark break-all">{value || <span className="text-gray-300">None</span>}</dd>
          </div>
        ))}
        <div className="flex gap-2">
          <dt className="text-[10px] text-gray-400 w-20 shrink-0">Click id</dt>
          <dd className="text-[11px] text-np-dark">{click ? 'Present' : 'None'}</dd>
        </div>
      </dl>
    </div>
  )
}

export function AdSource({ contactId }: { contactId: string }) {
  const [row, setRow] = useState<AdSourceRow | null>(null)

  useEffect(() => {
    let live = true
    setRow(null)
    fetch(`/api/ads/attribution?contact_id=${encodeURIComponent(contactId)}`, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : { attribution: null }))
      .then(d => { if (live) setRow(d.attribution ?? null) })
      .catch(() => {})
    return () => { live = false }
  }, [contactId])

  if (!row) return null
  const hasLatest = !!row.latest_booked_at
  return (
    <div className="space-y-2">
      <h4 className="text-[10px] font-bold text-gray-400 uppercase tracking-wider flex items-center gap-1">
        <Megaphone className="w-3 h-3" /> Ad source
      </h4>
      <Touch title="First touch" date={row.first_touch_at} source={row.utm_source} medium={row.utm_medium} campaign={row.utm_campaign}
        ad={row.utm_content} keyword={row.utm_term} page={row.landing_page} click={!!row.has_click_id} />
      {hasLatest && (
        <Touch title="Latest touch (booking)" date={row.latest_booked_at} source={row.latest_source} medium={row.latest_medium}
          campaign={row.latest_campaign} ad={row.latest_content} keyword={row.latest_term} page={row.latest_landing_page} click={!!row.latest_has_click_id} />
      )}
    </div>
  )
}
