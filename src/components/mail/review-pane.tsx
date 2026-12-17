'use client'

// The Inbox review pane (feat/drafts-inbox-review): beside the list on desktop, full screen on a phone.
// Top to bottom: the email, what the drafter looked at (metadata only), the draft with its To and Cc, why it was
// written that way, then Approve, Edit, Redraft and Reject. A new draft is held in the Hub (ruling 15): nothing is in
// Gmail until Approve saves it there as a draft. The Hub never sends: an approved draft waits in Gmail.
// Every pane ends with Handled (inbox learning rulings 10 and 11): the same status change as the row button, never a
// rejection and never a lesson. It closes the pane; on an email already done the pane shows Reopen instead.
// q49: beside Handled, No reply needed (four reasons; nothing sent, nothing changed in Gmail). The email itself is shown in
// full, with an expand to the whole thread, read from Gmail when the pane opens (never stored), for the mailbox owner and
// the people the owner listed under Also visible to; anyone else sees a line saying so. A closed email shows its outcome.
import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { AlertTriangle, ArrowLeft, Check, ChevronDown, ChevronRight, ChevronUp, ExternalLink, Lightbulb, Loader2, Pencil, PenLine, RefreshCw, RotateCcw, X } from 'lucide-react'
import { handledFromPane, markStatus, type StatusResult } from '@/lib/mail/handled-client'
import { PriorityPill, type Priority, type PrioritySaved } from './priority-pill'
import { NoReplyNeeded, OUTCOME_STYLE } from './no-reply-needed'
import { EmailBody } from './email-body'
import { EMAIL_FOLDED_BY_DEFAULT } from '@/lib/mail/email-html'

interface Pane {
  email: { id: string; subject: string | null; from_name: string | null; from_address: string | null; mailbox: string; received_at: string; category: string | null
    priority: Priority | null; mailboxes?: string[]; summary: string | null; suggested_action: string | null; why_priority: string; priority_set_by: 'you' | 'teammate' | null; gmail_url: string
    agent_priority: string | null; agent_category: string | null; status: 'new' | 'seen' | 'done'
    outcome?: string | null; outcome_pill?: string | null; outcome_at?: string | null; outcome_note?: string | null; replied_from?: string | null }
  looked_at: { contact: { id: string; name: string } | null; pipelines: Array<{ pipeline: string; stage: string }>; university: string | null; calendar: string | null; recent_threads: number }
  draft: null | { id: string; status: string; badge: string | null; reason: string | null; url: string | null
    live: { from: string; to: string; cc: string; subject: string; text: string } | null
    live_error: string | null; held: boolean; why: string | null; lesson: string | null; lesson_pending: boolean }
  /** drafting mode is on for this mailbox's org (the Draft a reply button shows only then) */
  drafting: boolean
  /** decided by the server: drafting on, no draft row for this message, and a category that may be drafted */
  can_draft: boolean
}

const CHIPS = [
  { key: 'wrong_tone', label: 'Wrong tone' }, { key: 'wrong_facts', label: 'Wrong facts' },
  { key: 'should_not_reply', label: 'Should not reply' }, { key: 'will_handle', label: 'I will handle it' },
]
const LINE_MAX = 199
const lineProblem = (s: string) => (s.length > LINE_MAX ? 'Keep it under 200 characters.' : s.includes('@') ? 'No @ (no addresses).' : /[\r\n]/.test(s) ? 'One line only.' : null)
const label = (s: string) => s.replace(/_/g, ' ')

export function ReviewPane({ messageId, onClose, onChanged, onStatus }: {
  messageId: string
  onClose: () => void
  /** after Handled or Reopen: the ids whose status changed and the new Needs review count */
  onStatus: (r: StatusResult) => void
  /** after an action: the message's new draft status (null when unchanged), and its priority when that changed */
  onChanged: (u: { draft_status?: string | null } & Partial<PrioritySaved>) => void
}) {
  const [pane, setPane] = useState<Pane | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [mode, setMode] = useState<'view' | 'edit' | 'redraft' | 'reject'>('view')
  const [text, setText] = useState('')
  const [to, setTo] = useState('')
  const [cc, setCc] = useState('')
  const [note, setNote] = useState('')
  const [chip, setChip] = useState<string | null>(null)
  const [line, setLine] = useState('')
  const [learned, setLearned] = useState(false)
  // q49: the email and its thread, from Gmail, in memory only
  const [thread, setThread] = useState<ThreadMessage[] | null>(null)
  const [threadNote, setThreadNote] = useState<string | null>(null)
  const [wholeThread, setWholeThread] = useState(false)
  // hub-ops inbox 002: the email section starts folded, so the card opens on the draft (per card, in the browser only)
  const [emailFolded, setEmailFolded] = useState(EMAIL_FOLDED_BY_DEFAULT)

  const load = useCallback(async () => {
    setError(null)
    const res = await fetch(`/api/mail/messages/${messageId}`, { cache: 'no-store' }).catch(() => null)
    const data = res ? await res.json().catch(() => ({})) : {}
    if (!res?.ok) { setError(data.error || 'This email could not be loaded.'); return }
    setPane(data)
  }, [messageId])
  useEffect(() => { setPane(null); setMode('view'); setLearned(false); setNote(''); setChip(null); setLine(''); load() }, [load])
  useEffect(() => {
    let live = true
    setThread(null); setThreadNote(null); setWholeThread(false); setEmailFolded(EMAIL_FOLDED_BY_DEFAULT)
    ;(async () => {
      const res = await fetch(`/api/mail/messages/${messageId}?view=thread`, { cache: 'no-store' }).catch(() => null)
      const data = res ? await res.json().catch(() => ({})) : {}
      if (!live) return
      if (res?.ok && Array.isArray(data.messages)) setThread(data.messages)
      else setThreadNote(data.error || 'The email text could not be loaded. Open it in Gmail.')
    })()
    return () => { live = false }
  }, [messageId])

  const act = async (action: string, extra: Record<string, unknown> = {}) => {
    if (!pane?.draft) return
    // Approve opens Gmail inside the click, so the browser does not block the new tab
    if (action === 'approve' && pane.draft.url) window.open(pane.draft.url, '_blank', 'noopener,noreferrer')
    setBusy(action); setError(null)
    try {
      const res = await fetch(`/api/mail/drafts/${pane.draft.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ...extra }) })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { setError(data.error || 'The draft could not be updated.'); return }
      onChanged({ draft_status: data.status })
      if (action === 'edit' && !pane.draft.held) setLearned(true)
      setMode('view')
      await load()
    } finally {
      setBusy(null)
    }
  }

  // Handled: status done for this email (and the earlier open ones in its thread), then the pane closes. Not a rejection.
  const handled = async () => {
    if (!pane) return
    setBusy('handled'); setError(null)
    try {
      const r = await handledFromPane(pane, fetch)
      if (!r.ok) { setError(r.error); return }
      onStatus(r)
      onClose()
    } finally {
      setBusy(null)
    }
  }
  const reopen = async () => {
    if (!pane) return
    setBusy('reopen'); setError(null)
    try {
      const r = await markStatus(pane.email.id, 'new', fetch)
      if (!r.ok) { setError(r.error); return }
      onStatus(r)
      await load()
    } finally {
      setBusy(null)
    }
  }

  // Draft a reply: the same pipeline as the cron, for this one message (hard stops included)
  const draftNow = async () => {
    if (!pane) return
    setBusy('draft'); setError(null)
    try {
      const res = await fetch('/api/mail/drafts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message_id: pane.email.id }) })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { setError(data.error || 'A draft could not be written.'); return }
      if (data.status) onChanged({ draft_status: data.status })
      if (data.message) setError(data.message)
      await load()
    } finally {
      setBusy(null)
    }
  }

  const btn = 'flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium border border-gray-100 rounded-lg hover:bg-gray-50 disabled:opacity-40'
  const primary = 'flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium rounded-lg bg-np-blue text-white hover:bg-np-blue-hover disabled:opacity-50'
  const section = 'rounded-xl border border-gray-100 bg-white p-4'
  const heading = 'text-[10px] font-semibold uppercase tracking-wider text-gray-400 mb-2'
  const d = pane?.draft
  const open = !!d && ['pending', 'drafted', 'approved', 'edited'].includes(d.status)
  const held = !!d?.held
  const problem = lineProblem(mode === 'reject' ? line : note)

  return (
    <div className="fixed inset-0 z-40 bg-np-light overflow-y-auto lg:static lg:z-auto lg:bg-transparent lg:overflow-visible" data-help-section="mail-drafts">
      <div className="p-4 lg:p-0 space-y-3">
        <div className="flex items-center justify-between">
          <button onClick={onClose} className="flex items-center gap-1 text-xs text-gray-500 hover:text-np-dark"><ArrowLeft size={12} /> Back to the list</button>
          {pane && <a href={pane.email.gmail_url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-xs text-np-blue hover:underline"><ExternalLink size={11} /> Open thread in Gmail</a>}
        </div>
        {error && <div className="flex items-center gap-2 px-3 py-2 rounded-lg text-xs bg-red-50 text-red-600"><AlertTriangle size={12} /> {error}</div>}
        {!pane && !error && <p className="flex items-center justify-center gap-1.5 text-xs text-gray-400 p-6"><Loader2 size={12} className="animate-spin" /> Loading...</p>}

        {pane && <>
          {/* the email */}
          <div className={section}>
            <p className="text-sm font-semibold text-np-dark">{pane.email.subject || '(no subject)'}</p>
            <p className="text-xs text-gray-500 mt-1">
              {pane.email.from_name || pane.email.from_address || 'Unknown sender'}
              {pane.email.from_name && pane.email.from_address && <span className="text-gray-400"> · {pane.email.from_address}</span>}
            </p>
            <p className="text-[10px] text-gray-400 mt-0.5">To {pane.email.mailboxes?.length ? pane.email.mailboxes.join(', ') : pane.email.mailbox} · {new Date(pane.email.received_at).toLocaleString()}</p>
            <div className="flex items-center gap-1.5 mt-2 flex-wrap">
              {pane.email.category && <span className="px-1.5 py-0.5 rounded border border-gray-100 bg-gray-50 text-[10px] text-gray-600">{label(pane.email.category)}</span>}
              <PriorityPill messageId={pane.email.id} priority={pane.email.priority} category={pane.email.category} agentPriority={pane.email.agent_priority}
                agentCategory={pane.email.agent_category} setBy={pane.email.priority_set_by} onSaved={u => { onChanged(u); load() }} />
            </div>
            {pane.email.outcome && pane.email.outcome_pill && (
              <div className={`mt-2 px-3 py-2 rounded-lg border text-xs ${OUTCOME_STYLE[pane.email.outcome] ?? ''}`}>
                <p className="font-semibold">{pane.email.outcome_pill}</p>
                <p className="text-[11px] mt-0.5">
                  {pane.email.outcome === 'replied' ? `Replied${pane.email.replied_from ? ` by ${pane.email.replied_from}` : ''}${pane.email.outcome_at ? ` on ${new Date(pane.email.outcome_at).toLocaleString()}` : ''}, from the thread.`
                    : pane.email.outcome === 'dismissed' ? `${pane.email.outcome_note ?? 'Dismissed'}${pane.email.outcome_at ? `, ${new Date(pane.email.outcome_at).toLocaleString()}` : ''}.`
                    : `Closed without a reply${pane.email.outcome_at ? ` on ${new Date(pane.email.outcome_at).toLocaleString()}` : ''}.`}
                </p>
              </div>
            )}
            {pane.email.summary && <p className="text-xs text-np-dark mt-2">{pane.email.summary}</p>}
            {pane.email.suggested_action && <p className="text-[11px] text-gray-400 mt-1">Suggested: {pane.email.suggested_action}</p>}
            <p className="text-[11px] text-gray-500 mt-2"><span className="font-medium text-gray-600">Why this priority:</span> {pane.email.why_priority}</p>
          </div>

          {/* q49: the email in full, and the whole thread on request, read from Gmail now (never stored). Folded by
              default behind its header line (sender, subject, time); one click opens it (hub-ops inbox 002) */}
          <div className={section}>
            <div className={`flex items-center justify-between gap-2 ${emailFolded ? '' : 'mb-2'}`}>
              <button onClick={() => setEmailFolded(f => !f)} aria-expanded={!emailFolded} className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                title={emailFolded ? 'Show the email' : 'Fold the email'}>
                {emailFolded ? <ChevronRight size={12} className="shrink-0 text-gray-400" /> : <ChevronDown size={12} className="shrink-0 text-gray-400" />}
                <span className={heading + ' mb-0 shrink-0'}>The email</span>
                <span className="min-w-0 truncate text-[11px] text-gray-500">
                  <span className="font-medium text-np-dark">{pane.email.from_name || pane.email.from_address || 'Unknown'}</span>
                  {' · '}{pane.email.subject || '(no subject)'}{' · '}{new Date(pane.email.received_at).toLocaleString()}
                </span>
              </button>
              {!emailFolded && thread && thread.length > 1 && (
                <button onClick={() => setWholeThread(w => !w)} className="flex items-center gap-1 text-[11px] text-np-blue hover:underline">
                  {wholeThread ? <><ChevronUp size={11} /> This email only</> : <><ChevronDown size={11} /> Show the whole thread ({thread.length})</>}
                </button>
              )}
            </div>
            {!emailFolded && !thread && !threadNote && <p className="flex items-center gap-1.5 text-xs text-gray-400"><Loader2 size={11} className="animate-spin" /> Reading it from Gmail...</p>}
            {!emailFolded && threadNote && <p className="text-xs text-gray-500">{threadNote}</p>}
            {!emailFolded && thread && (() => {
              const shown = wholeThread ? thread : thread.filter(x => x.is_this).slice(0, 1)
              const list = shown.length ? shown : thread.slice(-1)
              return (
                <div className="space-y-3">
                  {list.map(x => (
                    <div key={x.id} className={`rounded-lg border ${x.is_this ? 'border-np-blue/20' : 'border-gray-100'} bg-np-light`}>
                      <div className="px-3 py-2 border-b border-gray-100 text-[10px] text-gray-500">
                        <p><span className="text-gray-400">From</span> {x.from_name ? `${x.from_name} (${x.from_address ?? ''})` : x.from_address ?? 'Unknown'}</p>
                        {x.date && <p><span className="text-gray-400">Date</span> {new Date(x.date).toLocaleString()}</p>}
                      </div>
                      <EmailBody html={x.html ?? null} htmlFull={x.html_full ?? null} hasQuote={!!x.has_quote} text={x.body} />
                    </div>
                  ))}
                </div>
              )
            })()}
          </div>

          {/* what I looked at: metadata only */}
          <div className={section}>
            <p className={heading}>What I looked at</p>
            <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1.5 text-[11px]">
              <dt className="text-gray-400">Hub contact</dt>
              <dd>{pane.looked_at.contact
                ? <Link href={`/crm/contacts?id=${pane.looked_at.contact.id}`} className="text-np-blue hover:underline">{pane.looked_at.contact.name}</Link>
                : <span className="text-gray-500">Not a contact yet</span>}</dd>
              <dt className="text-gray-400">Pipeline and stage</dt>
              <dd className="text-np-dark">{pane.looked_at.pipelines.length ? pane.looked_at.pipelines.map(p => `${p.pipeline}: ${p.stage}`).join(' · ') : <span className="text-gray-500">None</span>}</dd>
              <dt className="text-gray-400">University</dt>
              <dd className="text-np-dark">{pane.looked_at.university ?? <span className="text-gray-500">Not known</span>}</dd>
              <dt className="text-gray-400">Calendar</dt>
              <dd className="text-np-dark">{pane.looked_at.calendar ?? <span className="text-gray-500">Not known</span>}</dd>
              <dt className="text-gray-400">Recent threads</dt>
              <dd className="text-np-dark">{pane.looked_at.recent_threads} in the last 90 days in this mailbox</dd>
            </dl>
          </div>

          {/* the draft */}
          <div className={section}>
            <div className="flex items-center justify-between mb-2">
              <p className={heading + ' mb-0'}>The draft</p>
              {d?.badge && <span className={`px-1.5 py-0.5 rounded border text-[10px] ${BADGE_STYLE[d.badge] ?? ''}`}>{d.badge}</span>}
            </div>
            {!d && <p className="text-xs text-gray-500">{pane.drafting ? 'No draft for this email yet.' : 'No draft for this email. Drafting is off for this organization.'}</p>}
            {pane.can_draft && (!d || d.status === 'needs_person') && (
              <div className="flex flex-wrap items-center gap-1.5 mt-3">
                <button onClick={draftNow} disabled={!!busy} className={primary}>{busy === 'draft' ? <Loader2 size={11} className="animate-spin" /> : <PenLine size={11} />} Draft a reply</button>
                <p className="w-full text-[10px] text-gray-400">Held in the Hub. Approve to save it as a Gmail draft.</p>
              </div>
            )}
            {d?.status === 'needs_person' && (
              <div className="px-3 py-2 rounded-lg bg-red-50 text-red-700 text-xs">
                <p className="font-semibold">Needs a person: {d.reason}</p>
                <p className="mt-0.5 text-red-600">Press Draft a reply to draft it, or answer it yourself in Gmail, then mark it Handled here.</p>
              </div>
            )}
            {d && !open && d.status !== 'needs_person' && <p className="text-xs text-gray-500">{d.status === 'sent' ? 'Sent from Gmail.' : d.status === 'rejected' ? 'Rejected. Nothing is waiting in Gmail.' : ''}</p>}
            {open && d.live_error && <p className="text-xs text-amber-700 bg-amber-50 rounded-lg px-3 py-2">{d.live_error}</p>}
            {open && d.live && mode !== 'edit' && (
              <div className="rounded-lg border border-gray-100 bg-np-light">
                <div className="px-3 py-2 border-b border-gray-100 text-[10px] text-gray-500 space-y-0.5">
                  <p><span className="text-gray-400">From</span> {d.live.from}</p>
                  <p><span className="text-gray-400">To</span> {d.live.to || 'nobody'}</p>
                  <p><span className="text-gray-400">Cc</span> {d.live.cc || 'nobody'}</p>
                </div>
                <p className="px-3 py-3 text-xs text-np-dark whitespace-pre-wrap">{d.live.text}</p>
              </div>
            )}
            {open && d.live && mode === 'edit' && (
              <div className="space-y-1.5">
                {held && <>
                  <label className="flex items-center gap-2 text-[10px] text-gray-400">To
                    <input value={to} onChange={e => setTo(e.target.value)} className="flex-1 rounded-lg border border-gray-100 bg-white px-2 py-1 text-xs text-np-dark focus:outline-none focus:ring-2 focus:ring-np-blue/20" /></label>
                  <label className="flex items-center gap-2 text-[10px] text-gray-400">Cc
                    <input value={cc} onChange={e => setCc(e.target.value)} placeholder="Nobody" className="flex-1 rounded-lg border border-gray-100 bg-white px-2 py-1 text-xs text-np-dark focus:outline-none focus:ring-2 focus:ring-np-blue/20" /></label>
                </>}
                <textarea value={text} onChange={e => setText(e.target.value)} rows={12}
                  className="w-full rounded-lg border border-np-blue/30 bg-white px-3 py-2 text-xs text-np-dark focus:outline-none focus:ring-2 focus:ring-np-blue/20" />
              </div>
            )}
            {d?.why && open && <p className="text-[11px] text-gray-500 mt-2"><span className="font-medium text-gray-600">Why I wrote it this way:</span> {d.why}</p>}

            {(learned || d?.status === 'edited' || (d?.status === 'sent' && d.lesson)) && (
              <div className="mt-3 rounded-lg border border-gold/40 bg-gold-light px-3 py-2">
                <p className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-gold"><Lightbulb size={11} /> What I learned from this one</p>
                <p className="text-xs text-np-dark mt-1">{d?.lesson ?? 'Lesson pending: it is written after you send the draft from Gmail (the :20 and :50 runs).'}</p>
              </div>
            )}

            {/* actions */}
            {open && mode === 'view' && (
              <div className="flex flex-wrap items-center gap-1.5 mt-3">
                <button onClick={() => act('approve')} disabled={!!busy || !d.live} className={primary}
                  title={held ? 'Save it as a Gmail draft in this thread, where you send it' : 'Mark approved and open it in Gmail, where you send it'}>
                  {busy === 'approve' ? <Loader2 size={11} className="animate-spin" /> : <Check size={11} />} Approve</button>
                <button onClick={() => { setText(d.live?.text ?? ''); setTo(d.live?.to ?? ''); setCc(d.live?.cc ?? ''); setMode('edit') }} disabled={!!busy || !d.live} className={btn}><Pencil size={11} /> Edit</button>
                <button onClick={() => setMode('redraft')} disabled={!!busy} className={btn}><RefreshCw size={11} /> Redraft</button>
                <button onClick={() => setMode('reject')} disabled={!!busy} className={btn}><X size={11} /> Reject</button>
                {!held && d.url && <a href={d.url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-[11px] text-np-blue hover:underline"><ExternalLink size={11} /> Open the draft in Gmail</a>}
                <p className="w-full text-[10px] text-gray-400">{held ? 'Held in the Hub. Approve to save it as a Gmail draft.' : 'Saved as a Gmail draft in this thread.'}</p>
              </div>
            )}
            {open && mode === 'edit' && (
              <div className="flex flex-wrap gap-1.5 mt-2">
                {held
                  ? <button onClick={() => act('edit', { text, to, cc })} disabled={!!busy || !text.trim() || !to.trim()} className={primary}>{busy === 'edit' ? <Loader2 size={11} className="animate-spin" /> : <Check size={11} />} Save</button>
                  : <button onClick={() => act('edit', { text })} disabled={!!busy || !text.trim()} className={primary}>{busy === 'edit' ? <Loader2 size={11} className="animate-spin" /> : <Check size={11} />} Approve my version</button>}
                <button onClick={() => setMode('view')} disabled={!!busy} className={btn}>Cancel</button>
                <p className="w-full text-[10px] text-gray-400">{held ? 'Saved in the Hub. Nothing goes to Gmail until you press Approve.' : 'Your version replaces the draft in Gmail. Nothing is sent: send it from Gmail.'}</p>
              </div>
            )}
            {open && mode === 'redraft' && (
              <div className="mt-3 space-y-2">
                <input value={note} onChange={e => setNote(e.target.value)} maxLength={LINE_MAX} placeholder="Optional note, for example: shorter, and mention the welcome email"
                  className="w-full rounded-lg border border-gray-100 px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-np-blue/20" />
                {note && problem && <p className="text-[10px] text-red-600">{problem}</p>}
                <div className="flex gap-1.5">
                  <button onClick={() => act('redraft', { note: note.trim() || null })} disabled={!!busy || (!!note && !!problem)} className={primary}>{busy === 'redraft' ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />} Redraft</button>
                  <button onClick={() => setMode('view')} disabled={!!busy} className={btn}>Cancel</button>
                </div>
                <p className="text-[10px] text-gray-400">{held ? 'The new text replaces the held draft. Nothing goes to Gmail.' : 'The current Gmail draft is replaced by a new one.'}</p>
              </div>
            )}
            {d && (open || d.status === 'needs_person') && mode === 'reject' && (
              <div className="mt-3 space-y-2">
                <div className="flex flex-wrap gap-1">{CHIPS.map(c => (
                  <button key={c.key} onClick={() => setChip(x => (x === c.key ? null : c.key))}
                    className={`px-2 py-1 rounded-lg border text-[10px] font-medium ${chip === c.key ? 'border-np-blue bg-np-blue/10 text-np-blue' : 'border-gray-100 text-gray-500 hover:bg-gray-50'}`}>{c.label}</button>
                ))}</div>
                <input value={line} onChange={e => setLine(e.target.value)} maxLength={LINE_MAX} placeholder="Optional: what should it have done? (one line, no @)"
                  className="w-full rounded-lg border border-gray-100 px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-np-blue/20" />
                {line && problem && <p className="text-[10px] text-red-600">{problem}</p>}
                <div className="flex gap-1.5">
                  <button onClick={() => act('reject', { chip, line: line.trim() || null })} disabled={!!busy || !chip || (!!line && !!problem)} className={primary}>{busy === 'reject' ? <Loader2 size={11} className="animate-spin" /> : <X size={11} />} Reject</button>
                  <button onClick={() => setMode('view')} disabled={!!busy} className={btn}>Cancel</button>
                </div>
                <p className="text-[10px] text-gray-400">{held ? 'Nothing goes to Gmail.' : 'The Gmail draft is deleted.'} Your reason becomes a lesson the next drafts read.</p>
              </div>
            )}
          </div>

          {/* Handled and No reply needed: on every pane, with or without a draft */}
          <div className="flex flex-wrap items-center gap-1.5">
            {pane.email.status !== 'done' ? (<>
              <button onClick={handled} disabled={!!busy} className={btn} title="Nothing is sent or changed in Gmail">
                {busy === 'handled' ? <Loader2 size={11} className="animate-spin" /> : <Check size={11} />} Handled
              </button>
              <NoReplyNeeded messageId={pane.email.id} onError={setError} onDone={r => { onStatus(r); onClose() }} />
            </>) : (
              <button onClick={reopen} disabled={!!busy} className={btn} title="Mark it new again">
                {busy === 'reopen' ? <Loader2 size={11} className="animate-spin" /> : <RotateCcw size={11} />} Reopen
              </button>
            )}
          </div>
        </>}
      </div>
    </div>
  )
}

interface ThreadMessage { id: string; from_name: string | null; from_address: string | null; to: string | null; date: string | null; subject: string | null; body: string; is_this: boolean
  html?: string | null; html_full?: string | null; has_quote?: boolean }

export const BADGE_STYLE: Record<string, string> = {
  'Draft ready': 'bg-np-blue/5 text-np-blue border-np-blue/10',
  'In Gmail as a draft': 'bg-green-50 text-green-700 border-green-100',
  Rejected: 'bg-gray-50 text-gray-400 border-gray-100',
  'Needs a person': 'bg-red-50 text-red-600 border-red-100',
}
