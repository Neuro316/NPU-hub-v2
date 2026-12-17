'use client'

// Inbox (superadmin only): new mail from connected Gmail mailboxes, triaged by AI, and its reply drafts reviewed in
// place (feat/drafts-inbox-review). Tabs: Needs review (default: a draft ready or a question that needs a person),
// All, Learning. Selecting a row opens the review pane beside the list (full screen on a phone). On a desktop the first
// message is selected when the list loads, so the pane is open on arrival. /mail?message=<id> (the contact card's link)
// opens the All tab with that message's pane; the pane's own route applies the mailbox rule, so a message the viewer may
// not see shows the pane's normal not-found state.
// The Hub never sends: an approved draft waits in Gmail. What is listed is decided by /api/mail/messages under the
// mailbox visibility rules.
// Every row has Handled (the done status; inbox learning ruling 10): one tap, in every view, nothing in Gmail. A handled
// row leaves Needs review; Reopen returns it to new. The priority pill opens the priority control (ruling 1).
// q49: Needs review lists only emails with a decision pending (a draft ready, or one that needs a person). Replied,
// Dismissed and No reply needed are done, so they show under All with their pill. Every open row also has No reply
// needed (four reasons; nothing sent, nothing changed in Gmail).
import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { Inbox, ExternalLink, Check, Eye, RotateCcw, AlertTriangle, Loader2 } from 'lucide-react'
import { ReviewPane, BADGE_STYLE } from '@/components/mail/review-pane'
import { LearningTab } from '@/components/mail/learning-tab'
import { PriorityPill, CATEGORIES, type PrioritySaved } from '@/components/mail/priority-pill'
import { markStatus, type StatusResult } from '@/lib/mail/handled-client'
import { NoReplyNeeded, OUTCOME_STYLE } from '@/components/mail/no-reply-needed'
import { outcomePill } from '@/lib/mail/outcome'
import type { NoReplyResult } from '@/lib/mail/outcome-client'

interface Mailbox { id: string; email_address: string; visibility: 'private' | 'shared'; status: string }
interface Message {
  id: string
  mailbox: string
  /** every mailbox the email reached */
  mailboxes?: string[]
  from_name: string | null
  from_address: string | null
  subject: string | null
  received_at: string
  category: string | null
  priority: 'urgent' | 'normal' | 'low' | null
  agent_priority: string | null
  agent_category: string | null
  summary: string | null
  suggested_action: string | null
  status: 'new' | 'seen' | 'done'
  /** q49: replied | dismissed | no_reply_needed, and its pill text */
  outcome?: string | null
  outcome_pill?: string | null
  replied_from?: string | null
  outcome_at?: string | null
  triage: 'done' | 'waiting' | 'failed'
  triage_error: string | null
  gmail_url: string
  draft_status: string | null
  draft_badge: string | null
  priority_set_by: 'you' | 'teammate' | null
}
const REVIEW = ['pending', 'drafted', 'needs_person']

const label = (s: string) => s.replace(/_/g, ' ')
/** One mailbox: its address. Several: "cameron.allen@, shane@". */
const mailboxLabel = (one: string, all?: string[]) => (all && all.length > 1 ? all.map(a => `${a.split('@')[0]}@`).join(', ') : one)

export default function MailInboxPage() {
  const [allowed, setAllowed] = useState<boolean | null>(null)
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([])
  const [messages, setMessages] = useState<Message[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [filters, setFilters] = useState({ mailbox: '', category: '', status: '' })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [tab, setTab] = useState<'review' | 'all' | 'learning'>('review')
  const [needsReview, setNeedsReview] = useState<number | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  // ?message=<id>: decided once on arrival, before the first load, so the auto-select never overrides it
  const [linked] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null
    const id = new URLSearchParams(window.location.search).get('message')
    return id && /^[0-9a-f-]{36}$/i.test(id) ? id : null
  })
  useEffect(() => { if (linked) { setTab('all'); setSelected(linked) } }, [linked])
  const desktop = () => typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches

  const load = useCallback(async (before?: string) => {
    if (tab === 'learning') return
    if (linked && tab !== 'all') return // the linked message opens on All; wait for the tab switch
    setLoading(true); setError(null)
    const q = new URLSearchParams()
    q.set('view', tab === 'review' ? 'review' : 'all')
    if (filters.mailbox) q.set('mailbox', filters.mailbox)
    if (filters.category) q.set('category', filters.category)
    if (filters.status) q.set('status', filters.status)
    if (before) q.set('before', before)
    try {
      const res = await fetch(`/api/mail/messages?${q}`, { cache: 'no-store' })
      const data = await res.json().catch(() => ({}))
      if (res.status === 401 || res.status === 403) { setAllowed(false); return }
      setAllowed(true)
      if (!res.ok) { setError(data.error || 'The inbox could not be loaded.'); return }
      setMailboxes(data.mailboxes ?? [])
      setMessages(prev => (before ? [...prev, ...(data.messages ?? [])] : data.messages ?? []))
      // the pane opens on arrival: on a desktop, a fresh list with nothing selected selects its first message
      const first = (data.messages ?? [])[0]?.id as string | undefined
      if (!before && first && desktop()) setSelected(s => s ?? first)
      setNext(data.next ?? null)
      if (typeof data.needs_review === 'number') setNeedsReview(data.needs_review)
    } finally {
      setLoading(false)
    }
  }, [filters, tab, linked])

  useEffect(() => { load() }, [load])

  // Handled, Reopen and Seen, from a row or the pane. Handled may close earlier emails of the same thread too: every id
  // the server closed leaves Needs review (or a status filter that no longer matches), and the count is the server's.
  const applyStatus = (r: StatusResult) => {
    const ids = new Set(r.closed)
    const leaves = (filters.status && filters.status !== r.status) || (tab === 'review' && r.status === 'done')
    setMessages(prev => (leaves ? prev.filter(x => !ids.has(x.id)) : prev.map(x => (ids.has(x.id) ? { ...x, status: r.status, ...(r.status !== 'done' ? { outcome: null, outcome_pill: null } : {}) } : x))))
    if (leaves) setSelected(s => (s && ids.has(s) ? null : s))
    if (r.needs_review !== null && r.needs_review !== needsReview) {
      setNeedsReview(r.needs_review)
      window.dispatchEvent(new Event('hub:mail-review-changed'))
    }
  }

  // No reply needed: the same as Handled for the list, and the row carries its pill under All
  const noReply = (r: NoReplyResult) => {
    applyStatus(r)
    setMessages(prev => prev.map(x => (r.closed.includes(x.id) ? { ...x, outcome: r.outcome, outcome_pill: outcomePill(r) } : x)))
  }

  const setStatus = async (m: Message, status: Message['status']) => {
    setBusy(m.id)
    try {
      const r = await markStatus(m.id, status, fetch)
      if (r.ok) applyStatus(r)
      else setError(r.error)
    } finally {
      setBusy(null)
    }
  }

  const changed = (id: string, u: { draft_status?: string | null } & Partial<PrioritySaved>) => {
    setMessages(prev => prev.map(x => {
      if (x.id !== id) return x
      const next = { ...x }
      if (u.priority) { next.priority = u.priority; next.priority_set_by = u.priority_set_by ?? x.priority_set_by }
      if (u.category) next.category = u.category
      if (u.draft_status !== undefined) {
        const was = REVIEW.includes(x.draft_status ?? ''), now = REVIEW.includes(u.draft_status ?? '')
        if (was !== now) {
          setNeedsReview(n => (n === null ? n : Math.max(0, n + (now ? 1 : -1))))
          window.dispatchEvent(new Event('hub:mail-review-changed'))
        }
        next.draft_status = u.draft_status
        next.draft_badge = BADGE_OF[u.draft_status ?? ''] ?? null
      }
      return next
    }))
  }

  if (allowed === false) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-center">
        <Inbox size={28} className="text-gray-300 mb-3" />
        <p className="text-sm font-semibold text-np-dark">The inbox is for superadmins.</p>
      </div>
    )
  }

  const select = 'px-2.5 py-1.5 text-xs border border-gray-100 rounded-lg bg-white'
  const small = 'flex items-center gap-1 px-2 py-1.5 text-[10px] font-medium border border-gray-100 rounded-lg hover:bg-gray-50 disabled:opacity-40'
  const TABS: Array<{ key: typeof tab; label: string }> = [{ key: 'review', label: 'Needs review' }, { key: 'all', label: 'All' }, { key: 'learning', label: 'Learning' }]

  return (
    <div className="space-y-4 animate-in fade-in duration-300">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-lg font-bold text-np-dark">Inbox</h1>
          <p className="text-xs text-gray-400 mt-0.5">
            New mail from connected mailboxes, sorted by AI. Checked every 5 minutes. Review reply drafts here; the Hub never sends, so an approved draft waits in Gmail for you.
          </p>
        </div>
        <Link href="/settings?section=mailboxes" className="text-xs text-np-blue hover:underline flex-shrink-0">Manage mailboxes</Link>
      </div>

      <div className="flex gap-1 border-b border-gray-100">
        {TABS.map(t => (
          <button key={t.key} onClick={() => { setTab(t.key); setSelected(null); setMessages([]); setNext(null) }}
            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border-b-2 -mb-px ${tab === t.key ? 'border-np-blue text-np-blue' : 'border-transparent text-gray-400 hover:text-np-dark'}`}>
            {t.label}
            {t.key === 'review' && needsReview !== null && (
              <span className={`min-w-[18px] px-1 rounded-full text-[10px] leading-[16px] text-center ${needsReview ? 'bg-np-blue text-white' : 'bg-gray-100 text-gray-400'}`}>{needsReview}</span>
            )}
          </button>
        ))}
      </div>

      {tab === 'learning' ? <LearningTab /> : <>
      <div className="flex flex-wrap gap-2">
        <select className={select} value={filters.mailbox} onChange={e => setFilters(f => ({ ...f, mailbox: e.target.value }))}>
          <option value="">All mailboxes</option>
          {mailboxes.map(b => <option key={b.id} value={b.id}>{b.email_address}</option>)}
        </select>
        <select className={select} value={filters.category} onChange={e => setFilters(f => ({ ...f, category: e.target.value }))}>
          <option value="">All categories</option>
          {CATEGORIES.map(c => <option key={c} value={c}>{label(c)}</option>)}
        </select>
        <select className={select} value={filters.status} onChange={e => setFilters(f => ({ ...f, status: e.target.value }))}>
          <option value="">Any status</option>
          <option value="new">New</option>
          <option value="seen">Seen</option>
          <option value="done">Done</option>
        </select>
      </div>

      {error && (
        <div className="flex items-center gap-2 px-3 py-2 rounded-lg text-xs bg-red-50 text-red-600">
          <AlertTriangle size={12} /> {error}
        </div>
      )}

      <div className={selected ? 'lg:grid lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-4 lg:items-start' : ''}>
      <div className="space-y-3 min-w-0">
      <div className="rounded-xl border border-gray-100 bg-white divide-y divide-gray-50">
        {messages.length === 0 && !loading && (
          <p className="text-xs text-gray-400 p-6 text-center">
            {!mailboxes.length ? 'No mailboxes connected yet.' : tab === 'review' ? 'Nothing needs review. Leads and participant support questions are drafted on their own and show here, with questions that need a person. Every other email is drafted when you press Draft a reply.' : 'No messages match these filters.'}
          </p>
        )}
        {messages.map(m => (
          <div key={m.id} onClick={() => setSelected(m.id)} role="button" tabIndex={0}
            onKeyDown={e => { if (e.key === 'Enter') setSelected(m.id) }}
            className={`px-4 py-3 cursor-pointer transition-colors ${selected === m.id ? 'bg-np-blue/5' : 'hover:bg-gray-50/60'} ${m.status === 'done' ? 'opacity-50' : ''}`}>
            <div className="flex items-start gap-3">
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  {m.status === 'new' && <span className="w-1.5 h-1.5 rounded-full bg-np-blue flex-shrink-0" />}
                  <p className="text-xs font-semibold text-np-dark truncate">{m.from_name || m.from_address || 'Unknown sender'}</p>
                  {m.from_name && m.from_address && <p className="text-[10px] text-gray-400 truncate">{m.from_address}</p>}
                  <span className="text-[10px] text-gray-300">·</span>
                  <p className="text-[10px] text-gray-400">{new Date(m.received_at).toLocaleString()}</p>
                </div>
                <p className="text-xs text-np-dark mt-0.5 truncate">{m.subject || (m.triage === 'waiting' ? '' : '(no subject)')}</p>
                {m.triage === 'done' ? (
                  <>
                    <p className="text-[11px] text-gray-500 mt-1">{m.summary}</p>
                    {m.suggested_action && <p className="text-[10px] text-gray-400 mt-0.5">Suggested: {m.suggested_action}</p>}
                  </>
                ) : m.triage === 'waiting' ? (
                  <p className="flex items-center gap-1 text-[10px] text-gray-400 mt-1"><Loader2 size={10} className="animate-spin" /> Waiting for triage</p>
                ) : (
                  <p className="text-[10px] text-red-500 mt-1">Not classified: {m.triage_error || 'triage failed'}</p>
                )}
                <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                  {m.outcome && m.outcome_pill && <span title={m.outcome === 'replied' && m.replied_from ? `Replied by ${m.replied_from}${m.outcome_at ? ` on ${new Date(m.outcome_at).toLocaleString()}` : ''}` : undefined}
                    className={`px-1.5 py-0.5 rounded border text-[10px] font-medium ${OUTCOME_STYLE[m.outcome] ?? ''}`}>{m.outcome_pill}</span>}
                  {m.draft_badge && <span className={`px-1.5 py-0.5 rounded border text-[10px] font-medium ${BADGE_STYLE[m.draft_badge] ?? ''}`}>{m.draft_badge}</span>}
                  {m.category && <span className="px-1.5 py-0.5 rounded border border-gray-100 bg-gray-50 text-[10px] text-gray-600">{label(m.category)}</span>}
                  {m.triage === 'done' && <PriorityPill messageId={m.id} priority={m.priority} category={m.category} agentPriority={m.agent_priority}
                    agentCategory={m.agent_category} setBy={m.priority_set_by} onSaved={u => changed(m.id, u)} />}
                  <span className="text-[10px] text-gray-400" title={m.mailboxes?.join(', ')}>{mailboxLabel(m.mailbox, m.mailboxes)}</span>
                </div>
              </div>
              <div className="flex items-center gap-1 flex-shrink-0 flex-wrap justify-end" onClick={e => e.stopPropagation()}>
                <a href={m.gmail_url} target="_blank" rel="noopener noreferrer" title="Open in Gmail" className={`${small} ${selected ? 'lg:hidden' : ''}`}>
                  <ExternalLink size={10} /> Gmail
                </a>
                {m.status === 'new' && (
                  <button onClick={() => setStatus(m, 'seen')} disabled={busy === m.id} title="Mark seen" className={`${small} ${selected ? 'lg:hidden' : ''}`}>
                    <Eye size={10} /> Seen
                  </button>
                )}
                {m.status !== 'done' ? (<>
                  <button onClick={() => setStatus(m, 'done')} disabled={busy === m.id} title="Handled: nothing is sent or changed in Gmail" className={small}>
                    <Check size={10} /> Handled
                  </button>
                  <NoReplyNeeded compact messageId={m.id} onDone={noReply} onError={setError} />
                </>) : (
                  <button onClick={() => setStatus(m, 'new')} disabled={busy === m.id} title="Mark new again" className={small}>
                    <RotateCcw size={10} /> Reopen
                  </button>
                )}
              </div>
            </div>
          </div>
        ))}
        {loading && <p className="flex items-center justify-center gap-1.5 text-xs text-gray-400 p-4"><Loader2 size={12} className="animate-spin" /> Loading...</p>}
      </div>

      {next && !loading && (
        <div className="flex justify-center">
          <button onClick={() => load(next)} className="px-3 py-1.5 text-xs border border-gray-100 rounded-lg hover:bg-gray-50">Load more</button>
        </div>
      )}
      </div>
      {selected && (
        <div className="lg:sticky lg:top-4 min-w-0">
          <ReviewPane messageId={selected} onClose={() => setSelected(null)} onChanged={u => changed(selected, u)} onStatus={applyStatus} />
        </div>
      )}
      </div>
      </>}
    </div>
  )
}

const BADGE_OF: Record<string, string> = {
  pending: 'Draft ready', drafted: 'Draft ready', approved: 'In Gmail as a draft', edited: 'In Gmail as a draft', rejected: 'Rejected', needs_person: 'Needs a person',
}
