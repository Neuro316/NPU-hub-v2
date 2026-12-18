'use client'

// Team activity trail (inbox 018). Cameron and superadmins only: pick a team member and a date range, see their
// calls, texts, notes, pipeline moves and Hub pages, newest first, in Eastern time. Switch it off with the button
// (org_settings team_activity_trail), which also stops page logging.
import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { Phone, MessageCircle, FileText, ArrowRightLeft, Monitor, Eye, Power } from 'lucide-react'
import { useWorkspace } from '@/lib/workspace-context'
import type { TrailEntry, TrailKind } from '@/lib/team-activity'

const KIND: Record<TrailKind, { label: string; icon: any }> = {
  call: { label: 'Call', icon: Phone }, text: { label: 'Text', icon: MessageCircle }, note: { label: 'Note', icon: FileText },
  move: { label: 'Pipeline move', icon: ArrowRightLeft }, page: { label: 'Page', icon: Monitor },
}
const ET = 'America/New_York'
const etDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: ET }).format(d) // YYYY-MM-DD
const etTime = (iso: string) => new Intl.DateTimeFormat('en-US', { timeZone: ET, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(iso))
/** The instant a given ET calendar day starts (handles DST by probing the offset at that day's noon). */
function etStart(day: string, plusDays = 0): string {
  const [y, m, d] = day.split('-').map(Number)
  const noon = new Date(Date.UTC(y, m - 1, d + plusDays, 12))
  const off = Number(new Intl.DateTimeFormat('en-US', { timeZone: ET, timeZoneName: 'shortOffset' }).formatToParts(noon).find((p) => p.type === 'timeZoneName')?.value.replace('GMT', '') || '-5')
  return new Date(Date.UTC(y, m - 1, d + plusDays, -off)).toISOString()
}

export default function TeamActivityPage() {
  const { currentOrg } = useWorkspace()
  const orgId = currentOrg?.id
  const [members, setMembers] = useState<{ user_id: string; name: string }[]>([])
  const [userId, setUserId] = useState('')
  const [from, setFrom] = useState(() => etDay(new Date(Date.now() - 6 * 864e5)))
  const [to, setTo] = useState(() => etDay(new Date()))
  const [entries, setEntries] = useState<TrailEntry[]>([])
  const [truncated, setTruncated] = useState(false)
  const [enabled, setEnabled] = useState(true)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    if (!orgId) return
    setLoading(true); setError('')
    const q = new URLSearchParams({ org_id: orgId, from: etStart(from), to: etStart(to, 1) })
    if (userId) q.set('user_id', userId)
    try {
      const res = await fetch(`/api/team-activity?${q}`)
      const j = await res.json().catch(() => ({}))
      if (!res.ok) { setError(j.error || 'Could not load.'); setEntries([]); return }
      setEnabled(j.enabled !== false); setMembers(j.members ?? []); setEntries(j.entries ?? []); setTruncated(!!j.truncated)
    } catch { setError('Could not load. Try again.') } finally { setLoading(false) }
  }, [orgId, userId, from, to])
  useEffect(() => { load() }, [load])

  async function flip(next: boolean) {
    if (!orgId) return
    const res = await fetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ org_id: orgId, setting_key: 'team_activity_trail', setting_value: { enabled: next } }) })
    if (!res.ok) { setError('Could not change the switch.'); return }
    load()
  }

  return (
    <div className="max-w-4xl mx-auto p-6 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-np-dark flex items-center gap-2"><Eye size={20} /> Team activity</h1>
          <p className="text-xs text-gray-400 mt-1">Calls, texts, notes, pipeline moves and Hub pages by one team member, newest first, Eastern time. Pages show the path only.</p>
        </div>
        <button onClick={() => flip(!enabled)} className="flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg border border-gray-200 hover:bg-gray-50">
          <Power size={13} /> {enabled ? 'Switch off' : 'Switch on'}
        </button>
      </div>
      {error && <div className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}
      {!enabled ? (
        <div className="text-sm text-gray-500 bg-gray-50 rounded-lg px-4 py-6 text-center">The team activity trail is switched off. Page logging is stopped too.</div>
      ) : (
        <>
          <div className="flex flex-wrap gap-3 items-end">
            <label className="text-xs text-gray-500">Team member
              <select value={userId} onChange={(e) => setUserId(e.target.value)} className="block mt-1 border border-gray-200 rounded-lg px-2 py-1.5 text-sm min-w-[200px]">
                <option value="">Choose someone</option>
                {members.map((m) => <option key={m.user_id} value={m.user_id}>{m.name}</option>)}
              </select>
            </label>
            <label className="text-xs text-gray-500">From
              <input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} className="block mt-1 border border-gray-200 rounded-lg px-2 py-1.5 text-sm" />
            </label>
            <label className="text-xs text-gray-500">To
              <input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} className="block mt-1 border border-gray-200 rounded-lg px-2 py-1.5 text-sm" />
            </label>
          </div>
          {!userId ? <p className="text-sm text-gray-400">Choose a team member to see what they did.</p>
            : loading ? <p className="text-sm text-gray-400">Loading...</p>
            : entries.length === 0 ? <p className="text-sm text-gray-400">Nothing recorded for that person in that range. Calls and notes made before Dec 18 carry no name ("not recorded yet").</p>
            : (
              <ul className="divide-y divide-gray-100 border border-gray-100 rounded-lg">
                {entries.map((e, i) => {
                  const K = KIND[e.kind]
                  return (
                    <li key={`${e.at}-${i}`} className="flex items-center gap-3 px-3 py-2 text-sm">
                      <K.icon size={14} className="text-gray-400 flex-shrink-0" />
                      <span className="w-36 text-xs text-gray-400 flex-shrink-0">{etTime(e.at)}</span>
                      <span className="flex-1 min-w-0 truncate"><span className="text-gray-400 text-xs mr-1.5">{K.label}</span>{e.what}{e.contact_name ? ` with ${e.contact_name}` : ''}</span>
                      {e.href && <Link href={e.href} className="text-xs text-np-blue hover:underline flex-shrink-0">Open</Link>}
                    </li>
                  )
                })}
              </ul>
            )}
          {truncated && <p className="text-xs text-amber-600">Showing the newest 300 of at least one kind. Narrow the dates to see the rest.</p>}
        </>
      )}
    </div>
  )
}
