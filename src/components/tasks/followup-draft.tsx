'use client'

// q35 Part 2: the follow-up draft, inline on a Follow-ups to review card, and (hub-ops 017) on the contact's Waiting on us
// block for an email follow-up no Inbox thread can hold. Send is the only way it goes out (the same checks either way);
// Edit saves the text in the Hub; Not needed sends nothing and clears it. Clicks here never open or drag the card.
import { useCallback, useEffect, useState } from 'react'
import { Loader2, Mail, MessageSquare, Send, Pencil, SkipForward } from 'lucide-react'

interface Draft {
  id: string; channel: 'email' | 'sms'; status: string; hidden?: boolean
  subject?: string | null; text?: string; to?: string | null; from?: string | null; needs_person?: boolean; block?: string | null
}

const stop = (e: React.SyntheticEvent) => e.stopPropagation()
const btn = 'flex items-center gap-1 px-2 py-1 text-[10px] font-medium border border-gray-100 rounded-md hover:bg-gray-50 disabled:opacity-40'

export function FollowupDraft({ situationId, onCleared }: { situationId: string; onCleared?: (status: 'sent' | 'skipped') => void }) {
  const [draft, setDraft] = useState<Draft | null | undefined>(undefined)
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const [subject, setSubject] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<'sent' | 'skipped' | null>(null)

  const load = useCallback(async () => {
    const res = await fetch(`/api/touchpoints/followups/${situationId}`, { cache: 'no-store' }).catch(() => null)
    const data = res ? await res.json().catch(() => ({})) : {}
    setDraft(res?.ok ? (data.draft ?? null) : null)
  }, [situationId])
  useEffect(() => { load() }, [load])

  const act = async (action: 'send' | 'edit' | 'skip') => {
    setBusy(action); setError(null)
    try {
      const res = await fetch(`/api/touchpoints/followups/${situationId}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'edit' ? { action, text, subject } : { action }),
      }).catch(() => null)
      const data = res ? await res.json().catch(() => ({})) : {}
      if (!res?.ok) { setError(data.error || 'That did not work. Try again.'); return }
      if (action === 'edit') { setEditing(false); await load(); return }
      setDone(action === 'send' ? 'sent' : 'skipped')
      onCleared?.(action === 'send' ? 'sent' : 'skipped')
    } finally {
      setBusy(null)
    }
  }

  if (draft === undefined) return <div className="mb-2 text-[10px] text-gray-400 flex items-center gap-1"><Loader2 size={10} className="animate-spin" /> Loading the draft</div>
  if (draft === null) return <div className="mb-2 text-[10px] text-gray-400">The follow-up is being drafted.</div>
  const Icon = draft.channel === 'sms' ? MessageSquare : Mail
  const label = draft.channel === 'sms' ? 'Text' : 'Email'
  if (draft.hidden) return <div className="mb-2 text-[10px] text-gray-400 flex items-center gap-1"><Icon size={10} /> {label} drafted from a mailbox only its owner can use.</div>
  if (done || draft.status === 'sent' || draft.status === 'skipped') {
    const s = done ?? draft.status
    return <div className="mb-2 text-[10px] text-gray-500 flex items-center gap-1"><Icon size={10} /> {s === 'sent' ? `${label} sent.` : 'Marked not needed.'}</div>
  }
  if (draft.status !== 'pending' && draft.status !== 'needs_person') return null

  return (
    <div className="mb-2 rounded-md border border-gray-100 bg-gray-50/60 p-2 cursor-default" onClick={stop} onMouseDown={stop} draggable={false} onDragStart={(e) => { e.preventDefault(); e.stopPropagation() }}>
      <div className="flex items-center gap-1 text-[9px] font-bold uppercase tracking-wider text-gray-400 mb-1">
        <Icon size={10} /> {label} follow-up{draft.channel === 'email' && draft.from ? <span className="normal-case font-normal tracking-normal">from {draft.from}</span> : null}
      </div>
      {editing ? (
        <div className="space-y-1">
          {draft.channel === 'email' && (
            <input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Subject" className="w-full text-[11px] border border-gray-200 rounded px-1.5 py-1" />
          )}
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={draft.channel === 'sms' ? 4 : 8}
            className="w-full text-[11px] border border-gray-200 rounded px-1.5 py-1 whitespace-pre-wrap" />
          <div className="flex gap-1">
            <button className={btn} disabled={!!busy} onClick={() => act('edit')}>{busy === 'edit' && <Loader2 size={10} className="animate-spin" />} Save</button>
            <button className="text-[10px] text-gray-400 hover:text-np-dark px-1" disabled={!!busy} onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </div>
      ) : draft.needs_person ? (
        <p className="text-[11px] text-gray-500">No usable draft came back. Write one with Edit, or choose Not needed.</p>
      ) : (
        <>
          {draft.channel === 'email' && draft.subject ? <p className="text-[11px] font-medium text-np-dark mb-0.5">{draft.subject}</p> : null}
          <p className="text-[11px] text-gray-700 whitespace-pre-wrap max-h-40 overflow-y-auto">{draft.text}</p>
        </>
      )}
      {!editing && draft.block && <p className="mt-1 text-[10px] text-red-500">{draft.block}</p>}
      {error && <p className="mt-1 text-[10px] text-red-500">{error}</p>}
      {!editing && (
        <div className="flex flex-wrap gap-1 mt-1.5">
          <button className={btn} disabled={!!busy || !!draft.needs_person || !!draft.block} onClick={() => act('send')}
            title="Sends it now through the Hub. Nothing is sent until you press this.">
            {busy === 'send' ? <Loader2 size={10} className="animate-spin" /> : <Send size={10} />} Send
          </button>
          <button className={btn} disabled={!!busy} onClick={() => { setText(draft.text ?? ''); setSubject(draft.subject ?? ''); setEditing(true) }}><Pencil size={10} /> Edit</button>
          <button className={btn} disabled={!!busy} onClick={() => act('skip')} title="Sends nothing and clears this follow-up.">
            {busy === 'skip' ? <Loader2 size={10} className="animate-spin" /> : <SkipForward size={10} />} Not needed
          </button>
        </div>
      )}
    </div>
  )
}
