'use client'

// "Key numbers to watch" on the Hub home (hub-analytics inbox 012 Part C; Cameron's canvas "Hub Home KPI Section
// (draft v1)"). For platform superadmins and Neuro Progeny org admins: anyone else gets nothing rendered and no request
// to /api/metrics/home-kpis. The route checks again (strictOrgAdmin); a refusal also renders nothing.
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Eye } from 'lucide-react'
import { useWorkspace } from '@/lib/workspace-context'
import { usePermissions } from '@/lib/hooks/use-permissions'
import { createClient } from '@/lib/supabase-browser'
import { KPI_GROUPS, KPI_RANGES, RANGE_LABEL, HOME_KPI_ORG, fmtKpi, type KpiCard, type KpiRange } from '@/lib/metrics/home-kpis'
import { KPI_COPY } from '@/lib/metrics/kpi-copy'
import { CampaignSelect, useUrlParam, type CampaignOption } from '@/components/campaigns/campaign-select'

const PILL: Record<string, [string, string]> = {
  green: ['bg-green-50 text-green-800', 'On target'],
  amber: ['bg-yellow-50 text-yellow-800', 'Watch'],
  red: ['bg-red-50 text-red-800', 'Act now'],
}

/** Whether this person may see the section, decided before any request to the KPI route. */
function useMaySee(): boolean {
  const { user, currentOrg } = useWorkspace()
  const { isAdmin, loading } = usePermissions()
  const [profileRole, setProfileRole] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    if (!user?.id) return
    let live = true
    createClient().from('profiles').select('role').eq('id', user.id).maybeSingle()
      .then(({ data }) => { if (live) setProfileRole((data as any)?.role ?? null) })
    return () => { live = false }
  }, [user?.id])
  if (loading || profileRole === undefined) return false
  if (profileRole === 'superadmin') return true
  return currentOrg?.id === HOME_KPI_ORG && (isAdmin || profileRole === 'admin')
}

export function HomeKpis() {
  const maySee = useMaySee()
  const [range, setRange] = useState<KpiRange>('30')
  const [cards, setCards] = useState<KpiCard[] | null>(null)
  const [state, setState] = useState<'idle' | 'loading' | 'ok' | 'forbidden' | 'error'>('idle')
  const [open, setOpen] = useState<string | null>(null)
  const [campaign, setCampaign] = useUrlParam('campaign')
  const [campaigns, setCampaigns] = useState<CampaignOption[]>([])
  const [shown, setShown] = useState('')

  useEffect(() => {
    if (!maySee) return
    let live = true
    setState('loading')
    fetch(`/api/metrics/home-kpis?range=${range}${campaign ? `&campaign=${encodeURIComponent(campaign)}` : ''}`, { cache: 'no-store' })
      .then(async (r) => {
        if (!live) return
        if (r.status === 401 || r.status === 403) return setState('forbidden')
        const d = await r.json().catch(() => ({}))
        if (!r.ok) return setState('error')
        setCards(d.cards ?? []); setCampaigns(d.campaigns ?? []); setShown(d.campaign ?? ''); setState('ok')
      })
      .catch(() => { if (live) setState('error') })
    return () => { live = false }
  }, [maySee, range, campaign])

  if (!maySee || state === 'forbidden' || state === 'idle') return null
  const byKey = new Map((cards ?? []).map((c) => [c.key, c]))

  return (
    <section aria-labelledby="kpi-title" className="bg-white border border-gray-100 rounded-2xl mb-8 px-6 py-5">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-1">
        <h2 id="kpi-title" className="text-sm font-bold text-np-dark">Key numbers to watch</h2>
        <div className="flex gap-1.5 flex-wrap" role="group" aria-label="Range">
          {KPI_RANGES.map((r) => (
            <button key={r} type="button" onClick={() => setRange(r)} aria-pressed={range === r}
              className={`text-xs px-3 py-1.5 rounded-lg border ${range === r ? 'bg-np-blue border-np-blue text-white' : 'bg-white border-gray-200 text-np-dark hover:bg-gray-50'}`}>
              {RANGE_LABEL[r]}
            </button>
          ))}
        </div>
      </div>
      <div className="mb-2"><CampaignSelect campaigns={campaigns} value={shown} onChange={setCampaign} id="home-campaign-select" /></div>
      <p className="text-xs text-gray-500 mb-4">Read left to right: attention, then conversations, then revenue. Tap the eye on any number to see why it matters, what good looks like, and the decision it drives.</p>
      {state === 'error' && <p className="text-xs text-red-700 mb-3">The key numbers could not be loaded. Try again later.</p>}

      {KPI_GROUPS.map((g, gi) => (
        <div key={g.title} className="mb-4">
          <h3 className="text-[11px] font-bold text-gray-500 uppercase tracking-wider mb-2.5">{gi + 1}. {g.title}</h3>
          <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))' }}>
            {g.keys.map((key) => {
              const c = byKey.get(key)
              const copy = KPI_COPY[key]
              const isOpen = open === key
              const pill = c?.status ? PILL[c.status] : null
              return (
                <div key={key} className="border border-gray-200 rounded-xl px-4 py-3.5 flex flex-col gap-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-[13px] font-semibold text-np-dark leading-snug">{copy?.name ?? key}</span>
                    <button type="button" onClick={() => setOpen(isOpen ? null : key)} aria-expanded={isOpen}
                      aria-label={`${isOpen ? 'Hide' : 'Show'} why ${copy?.name ?? key} matters`}
                      className={`flex-none w-10 h-10 rounded-full flex items-center justify-center border text-np-blue ${isOpen ? 'border-np-blue bg-blue-50' : 'border-gray-300 bg-white'}`}>
                      <Eye className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </div>
                  <div className="flex items-baseline gap-2 flex-wrap">
                    <span className={c && c.value != null ? 'text-2xl font-bold text-np-dark' : 'text-sm font-semibold text-gray-400'}>
                      {state === 'loading' ? '...' : fmtKpi(c?.value ?? null, c?.unit ?? 'count')}
                    </span>
                    {pill && c?.value != null && <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ${pill[0]}`}>{pill[1]}</span>}
                  </div>
                  {(c?.lines ?? []).map((l) => (
                    <span key={l.label} className="text-xs text-gray-600">{l.label}: {fmtKpi(l.value, c!.unit)}</span>
                  ))}
                  {c && <span className="text-xs text-gray-500">{c.target_line}</span>}
                  {c?.note && <span className="text-[11px] text-gray-400">{c.note}</span>}
                  {isOpen && copy && (
                    <div className="mt-1.5 border-t border-gray-100 pt-2.5 flex flex-col gap-2 text-[12.5px] leading-relaxed text-gray-700">
                      <div><strong className="text-np-dark">Why it matters.</strong> {copy.why}</div>
                      <div className="grid grid-cols-2 gap-2">
                        <div className="bg-green-50 rounded-lg p-2"><strong className="block text-[11px] text-green-800">IDEAL</strong>{copy.ideal}</div>
                        <div className="bg-red-50 rounded-lg p-2"><strong className="block text-[11px] text-red-800">NOT IDEAL</strong>{copy.bad}</div>
                      </div>
                      <div><strong className="text-np-dark">Decision it drives.</strong> {copy.decision}</div>
                      <div className="text-[11.5px] text-gray-500">Source: <Link href={`/analytics?tab=${copy.tab}`} className="text-np-blue hover:underline">{copy.source}</Link></div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      ))}
      <Link href="/analytics" className="text-xs font-medium text-np-blue hover:underline">Open the full Growth Dashboard</Link>
    </section>
  )
}
