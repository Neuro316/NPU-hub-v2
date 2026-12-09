'use client'

// Contact card › Signed up more than once (inbox 016). STAFF ONLY: reads GET /api/ads/registrations (withStaff).
// Every registration's date, source and hook, earliest first, and which one gets the credit. Shows nothing when the
// contact signed up once. Read only: it changes no credit, first touch, stage or count.
import { useEffect, useState } from 'react'
import { Repeat } from 'lucide-react'

interface Signup { at: string; source: string; label: string; hook: string; credited: boolean }

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

export function OtherSignups({ contactId }: { contactId: string }) {
  const [signups, setSignups] = useState<Signup[]>([])

  useEffect(() => {
    let live = true
    setSignups([])
    fetch(`/api/ads/registrations?contact_id=${encodeURIComponent(contactId)}`, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : { signups: [] }))
      .then(d => { if (live) setSignups(d.signups ?? []) })
      .catch(() => {})
    return () => { live = false }
  }, [contactId])

  if (signups.length < 2) return null
  return (
    <div className="space-y-1.5">
      <h4 className="text-[10px] font-bold text-gray-400 uppercase tracking-wider flex items-center gap-1">
        <Repeat className="w-3 h-3" /> Signed up more than once
      </h4>
      <ul className="p-2.5 rounded-lg border border-gray-100 space-y-1">
        {signups.map((s, i) => (
          <li key={`${s.source}-${s.at}-${i}`} className="text-[11px] text-np-dark">
            {i === 0 ? 'First' : 'Also signed up'}: {day(s.at)}, {s.label} ({s.hook})
            {s.credited && <span className="ml-1.5 text-[9px] font-medium px-1.5 py-0.5 rounded bg-green-50 text-green-600">credited</span>}
          </li>
        ))}
      </ul>
      <p className="text-[9px] text-gray-400">Staff only. The credit goes to the earliest sign-up; this note changes no count.</p>
    </div>
  )
}
