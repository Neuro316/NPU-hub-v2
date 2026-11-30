'use client'

// The Inbox priority control (inbox learning build 1): the pill opens a small panel to set Urgent, Normal or Low, the
// category, and an optional reason. It shows what triage first said ("I set: ..."). A save that changes the priority
// or the category is recorded in hub_priority_feedback (sender, values and a reason key; no email text), and triage
// reads it for new mail in the same mailbox. On a phone the panel is a bottom sheet.
import { useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'

export type Priority = 'urgent' | 'normal' | 'low'
export const PRIORITY_STYLE: Record<string, string> = {
  urgent: 'bg-red-50 text-red-600 border-red-100',
  normal: 'bg-np-blue/5 text-np-blue border-np-blue/10',
  low: 'bg-gray-50 text-gray-500 border-gray-100',
}
export const CATEGORIES = [
  'scheduling', 'lead', 'participant_support', 'partner_outreach', 'personal', 'legal_financial',
  'clinical', 'vendor_billing', 'security_alert', 'newsletter', 'spam',
]
const LEVELS: Array<{ key: Priority; label: string }> = [{ key: 'urgent', label: 'Urgent' }, { key: 'normal', label: 'Normal' }, { key: 'low', label: 'Low' }]
const REASONS: Array<{ key: string; label: string }> = [
  { key: 'key_relationship', label: 'Key relationship' }, { key: 'revenue', label: 'Revenue at stake' }, { key: 'time_sensitive', label: 'Time-sensitive' },
  { key: 'can_wait', label: 'Can wait' }, { key: 'not_for_me', label: 'Not for me' },
]
const label = (s: string) => s.replace(/_/g, ' ')
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

export interface PrioritySaved { priority: Priority; category: string; priority_set_by: 'you' }

export function PriorityPill({ messageId, priority, category, agentPriority, agentCategory, setBy, onSaved }: {
  messageId: string
  priority: Priority | null
  category: string | null
  agentPriority: string | null
  agentCategory: string | null
  setBy: 'you' | 'teammate' | null
  onSaved: (u: PrioritySaved) => void
}) {
  const [open, setOpen] = useState(false)
  const [pick, setPick] = useState<Priority>(priority ?? 'normal')
  const [cat, setCat] = useState<string>(category ?? '')
  const [reason, setReason] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])

  const toggle = () => { setPick(priority ?? 'normal'); setCat(category ?? ''); setReason(null); setError(null); setOpen(o => !o) }

  const save = async () => {
    setBusy(true); setError(null)
    try {
      const res = await fetch('/api/mail/messages', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: messageId, priority: pick, ...(cat ? { category: cat } : {}), reason }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { setError(data.error || 'The priority could not be saved.'); return }
      if (data.changed) onSaved({ priority: data.priority, category: data.category, priority_set_by: 'you' })
      setOpen(false)
    } finally {
      setBusy(false)
    }
  }

  const chip = (on: boolean) => `px-2 py-1 rounded-lg border text-[10px] font-medium ${on ? 'border-np-blue bg-np-blue/10 text-np-blue' : 'border-gray-100 text-gray-500 hover:bg-gray-50'}`
  const agentLine = agentPriority
    ? `I set: ${cap(agentPriority)}${agentCategory && agentCategory !== category ? `, ${label(agentCategory)}` : ''}`
    : null
  return (
    <div ref={ref} className="relative inline-flex items-center gap-1" onClick={e => e.stopPropagation()}>
      <button type="button" onClick={toggle}
        className={`px-1.5 py-0.5 rounded border text-[10px] hover:ring-1 hover:ring-np-blue/30 ${priority ? PRIORITY_STYLE[priority] : 'bg-white text-gray-400 border-gray-100'}`}
        title="Change the priority or category" aria-expanded={open}>
        {priority ?? 'set priority'}
      </button>
      {setBy && <span className="text-[10px] text-gray-400">set by {setBy === 'you' ? 'you' : 'a teammate'}</span>}
      {open && <>
        <div className="fixed inset-0 z-40 bg-black/20 sm:hidden" onClick={() => setOpen(false)} />
        <div className="fixed inset-x-0 bottom-0 z-50 rounded-t-2xl border border-gray-100 bg-white shadow-lg p-4 pb-6 space-y-2
          sm:absolute sm:inset-x-auto sm:bottom-auto sm:left-0 sm:top-full sm:mt-1 sm:z-30 sm:w-72 sm:rounded-xl sm:p-3">
          <div className="flex items-center justify-between">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-gray-400">Priority</p>
            {agentLine && <p className="text-[10px] text-gray-400">{agentLine}</p>}
          </div>
          <div className="flex gap-1">{LEVELS.map(l => <button key={l.key} type="button" onClick={() => setPick(l.key)} className={chip(pick === l.key)}>{l.label}</button>)}</div>
          <p className="text-[10px] font-semibold uppercase tracking-wider text-gray-400 pt-1">Category</p>
          <select value={cat} onChange={e => setCat(e.target.value)} className="w-full px-2 py-1.5 text-xs border border-gray-100 rounded-lg bg-white">
            {!cat && <option value="">Choose a category</option>}
            {CATEGORIES.map(c => <option key={c} value={c}>{label(c)}</option>)}
          </select>
          <p className="text-[10px] font-semibold uppercase tracking-wider text-gray-400 pt-1">Why (optional)</p>
          <div className="flex flex-wrap gap-1">{REASONS.map(r => <button key={r.key} type="button" onClick={() => setReason(x => (x === r.key ? null : r.key))} className={chip(reason === r.key)}>{r.label}</button>)}</div>
          {error && <p className="text-[10px] text-red-600">{error}</p>}
          <div className="flex justify-end gap-1 pt-1">
            <button type="button" onClick={() => setOpen(false)} className="px-2 py-1 text-[10px] text-gray-500 hover:text-np-dark">Cancel</button>
            <button type="button" onClick={save} disabled={busy} className="flex items-center gap-1 px-2.5 py-1 text-[10px] font-medium rounded-lg bg-np-blue text-white hover:bg-np-blue-hover disabled:opacity-50">
              {busy && <Loader2 size={10} className="animate-spin" />} Save
            </button>
          </div>
        </div>
      </>}
    </div>
  )
}
