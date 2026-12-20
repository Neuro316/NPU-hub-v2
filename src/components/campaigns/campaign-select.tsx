'use client'

// The campaign dropdown at the top of Home key numbers and the Ads page (hub-analytics inbox 016 item 5). Shown only
// when there is more than one campaign. The choice lives in the URL (?campaign=<key>), so a link can be shared; both
// pages read the same parameter. window.location is used rather than useSearchParams so the pages need no Suspense
// boundary and nothing about their static rendering changes.
import { useCallback, useEffect, useState } from 'react'

export interface CampaignOption { key: string; label: string; status: string }

/** The value of one URL parameter, read after mount, and a setter that rewrites the URL without a navigation. */
export function useUrlParam(name: string): [string, (v: string | null) => void] {
  const [value, setValue] = useState('')
  useEffect(() => { setValue(new URLSearchParams(window.location.search).get(name) ?? '') }, [name])
  const set = useCallback((v: string | null) => {
    const u = new URL(window.location.href)
    if (v) u.searchParams.set(name, v); else u.searchParams.delete(name)
    window.history.replaceState(null, '', u.toString())
    setValue(v ?? '')
  }, [name])
  return [value, set]
}

const STATUS_NOTE: Record<string, string> = { active: ' (active)', planned: ' (planned)', completed: ' (completed)' }

export function CampaignSelect({ campaigns, value, onChange, id = 'campaign-select' }: { campaigns: CampaignOption[]; value: string; onChange: (key: string) => void; id?: string }) {
  if (campaigns.length < 2) return null
  return (
    <label htmlFor={id} className="inline-flex items-center gap-2 text-xs text-gray-600">
      Campaign
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)}
        className="border border-gray-200 rounded-lg px-2 py-1.5 text-xs text-np-dark bg-white">
        <option value="all">All campaigns</option>
        {campaigns.map((c) => <option key={c.key} value={c.key}>{c.label}{STATUS_NOTE[c.status] ?? ''}</option>)}
      </select>
    </label>
  )
}
