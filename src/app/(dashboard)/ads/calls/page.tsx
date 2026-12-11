'use client'

// Choose Your Year Dec 15: the speed-to-lead call queue. Staff only (POST /api/intake/calls, withStaff).
// Qualified leads only (Cameron, Dec 4 2026): attended and Q2 ready now or in the next few months. Each row shows the
// minutes attended and whether they stayed to the end. The open call tasks in queue order: Q2 readiness (Ready now first), then Q1 = Trusting my own decisions, then the
// newest first touch. Each outcome button writes through the server (src/lib/ads/call-tasks.ts): the first attempt
// records the contacted event, whose time never changes. Below the queue, the events whose stage move an active
// campaign route kept back. Call outcomes need no typed word; an unknown project never writes. Last, the discovery calls
// Zoom could not mark held or missed (inbox 021): nothing is marked for them; a person looks at each.
import { useCallback, useEffect, useState } from 'react'
import { Loader2, AlertTriangle, Database, Phone, RefreshCw } from 'lucide-react'
import { useWorkspace } from '@/lib/workspace-context'
import { CALL_OUTCOMES, CALL_OUTCOME_LABELS, type CallOutcome } from '@/lib/ads/contract'

interface Env { kind: 'nonprod' | 'production' | 'unknown'; ref: string }

const post = async (body: unknown) => {
  const res = await fetch('/api/intake/calls', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const data = await res.json().catch(() => ({ error: 'The server did not answer. Try again.' }))
  return { ok: res.ok, data: data as any }
}

function Banner({ env }: { env: Env | null }) {
  if (!env) return <div className="flex items-center gap-2 text-sm rounded-md border bg-gray-50 text-gray-700 p-3"><Loader2 className="w-4 h-4 animate-spin" /> Checking which database this Hub is connected to</div>
  if (env.kind === 'nonprod') return <div className="flex items-center gap-2 text-sm font-semibold rounded-md border border-green-200 bg-green-50 text-green-800 p-3"><Database className="w-4 h-4" /> Connected to NONPROD (test data)</div>
  if (env.kind === 'production') return <div className="flex items-center gap-2 text-sm font-semibold rounded-md border border-red-200 bg-red-50 text-red-700 p-3"><Database className="w-4 h-4" /> Connected to PRODUCTION</div>
  return <div className="flex items-center gap-2 text-sm font-semibold rounded-md border border-red-200 bg-red-50 text-red-700 p-3"><Database className="w-4 h-4" /> Connected to an unknown project: {env.ref || 'none'}. Nothing can be written.</div>
}

const REASON: Record<string, string> = {
  no_meeting_id: 'The booking has no Zoom meeting', zoom_error: 'Zoom did not return the attendance report',
  ambiguous_client: 'More than one person joined and none used the email on the booking', multiple_instances: 'The meeting ran more than once',
}
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '')
const BUTTON: Record<CallOutcome, string> = {
  connected_booked: 'bg-blue-700 text-white', connected_not_now: 'bg-gray-900 text-white', voicemail: 'bg-gray-100 text-gray-800 border',
  no_answer: 'bg-gray-100 text-gray-800 border', wrong_number: 'bg-gray-100 text-gray-800 border', do_not_call: 'bg-red-50 text-red-700 border border-red-200',
}

export default function CallsPage() {
  const { currentOrg } = useWorkspace()
  const orgId = currentOrg?.id
  const [env, setEnv] = useState<Env | null>(null)
  const [view, setView] = useState<any>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [note, setNote] = useState('')

  const load = useCallback(async () => {
    if (!orgId) return
    setBusy('load'); setError('')
    const { ok, data } = await post({ org_id: orgId, action: 'queue' })
    setBusy('')
    if (data?.environment) setEnv(data.environment)
    if (!ok) { setError(data?.error || 'The queue could not be loaded. Try again.'); return }
    setView(data)
  }, [orgId])

  useEffect(() => { load() }, [load])

  const outcome = async (taskId: string, o: CallOutcome) => {
    if (o === 'do_not_call' && !window.confirm('Record Do not call? This closes their call tasks and stops texts to them.')) return
    setBusy(`${taskId}:${o}`); setError(''); setNote('')
    const { ok, data } = await post({ org_id: orgId, action: 'outcome', task_id: taskId, outcome: o })
    setBusy('')
    if (data?.environment) setEnv(data.environment)
    if (!ok) { setError(data?.error || 'The outcome was not saved. Try again.'); return }
    const r = data.result
    setNote(`${CALL_OUTCOME_LABELS[o]} saved.${r?.moved ? ` Card moved to ${r.moved}.` : ''}${r?.move_skipped ? ` Card not moved: route ${r.move_skipped} is listening.` : ''}`)
    load()
  }

  const items: any[] = view?.items ?? []
  const skipped: any[] = view?.skipped ?? []
  const attendance: any[] | null = view ? (view.attendance ?? null) : []
  const canWrite = env?.kind === 'nonprod' || env?.kind === 'production'

  return (
    <div className="max-w-5xl mx-auto p-6 space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold text-gray-900 flex items-center gap-2"><Phone className="w-5 h-5" /> Choose Your Year calls</h1>
        <button onClick={load} disabled={!!busy} className="inline-flex items-center gap-2 px-3 py-2 text-sm rounded-md border bg-gray-50 hover:bg-gray-100 disabled:opacity-40">
          {busy === 'load' ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />} Refresh
        </button>
      </div>
      <Banner env={env} />
      {view?.rule && <div className="text-sm text-gray-800 border rounded-md p-3 bg-blue-50 border-blue-200">{view.rule}</div>}
      {view?.notQualified > 0 && <div className="text-sm text-gray-700">{view.notQualified} open call task{view.notQualified === 1 ? ' is' : 's are'} not listed because the contact is not a qualified lead. The next import closes them (cancelled, labelled not_qualified); none is deleted.</div>}
      {view?.off && <div className="text-sm text-gray-700 border rounded-md p-3 bg-gray-50">{view.off}</div>}
      {error && <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-md p-3"><AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />{error}</div>}
      {note && <div className="text-sm text-green-800 bg-green-50 border border-green-200 rounded-md p-3">{note}</div>}

      <div className="bg-white border rounded-lg divide-y">
        <div className="px-4 py-2 text-xs font-semibold text-gray-500 uppercase tracking-wide">Open calls ({items.length}): Ready now first, then Trusting my own decisions, then newest</div>
        {view && !items.length && <div className="px-4 py-6 text-sm text-gray-500">No open call tasks.</div>}
        {items.map((t) => (
          <div key={t.taskId} className="px-4 py-3 space-y-2">
            <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
              <span className="font-semibold text-gray-900">{t.name}</span>
              {t.phone ? <a href={`tel:${t.phone}`} className="text-blue-700 underline">{t.phone}</a> : <span className="text-gray-500">no phone</span>}
              <span className="text-gray-700">Q2: {t.q2 ?? 'not answered'}</span>
              <span className="text-gray-700">Q1: {t.q1 ?? 'not answered'}</span>
              <span className="text-gray-700">Hook: {t.hook ?? 'organic'}</span>
              <span className="text-gray-700">Attended: {t.minutes === null ? 'yes' : `${Math.round(t.minutes)} min`}</span>
              <span className="text-gray-700">Stayed to end: {t.stayedToEnd ? 'yes' : 'no'}</span>
              <span className="text-gray-500">Attempts: {t.attempts}</span>
              <span className="text-gray-500">Due: {when(t.dueAt)}</span>
            </div>
            {t.question && <div className="text-sm text-gray-800 whitespace-pre-wrap break-words">Their question: {t.question}</div>}
            <div className="flex flex-wrap gap-2">
              {CALL_OUTCOMES.map((o) => (
                <button key={o} onClick={() => outcome(t.taskId, o)} disabled={!!busy || !canWrite}
                  className={`inline-flex items-center gap-1 px-3 py-1.5 text-xs rounded-md disabled:opacity-40 ${BUTTON[o]}`}>
                  {busy === `${t.taskId}:${o}` && <Loader2 className="w-3 h-3 animate-spin" />} {CALL_OUTCOME_LABELS[o]}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>

      <div className="bg-white border rounded-lg divide-y">
        <div className="px-4 py-2 text-xs font-semibold text-gray-500 uppercase tracking-wide">Stage moves kept back by an active campaign route ({skipped.length})</div>
        {view && !skipped.length && <div className="px-4 py-4 text-sm text-gray-500">None.</div>}
        {skipped.map((s, i) => (
          <div key={i} className="px-4 py-2 text-sm text-gray-700">{s.name}: {s.event} on {when(s.at)}, route {s.route}. The event is recorded; move the card by hand once the route is off.</div>
        ))}
      </div>

      <div className="bg-white border rounded-lg divide-y">
        <div className="px-4 py-2 text-xs font-semibold text-gray-500 uppercase tracking-wide">Discovery calls Zoom could not mark held or missed ({attendance?.length ?? 0})</div>
        {view && attendance === null && <div className="px-4 py-4 text-sm text-gray-500">The attendance record is not set up in this database yet (migration hub_264).</div>}
        {view && attendance && !attendance.length && <div className="px-4 py-4 text-sm text-gray-500">None.</div>}
        {(attendance ?? []).map((a) => (
          <div key={a.bookingId} className="px-4 py-2 text-sm text-gray-700">
            {a.client}: {a.type} on {when(a.startsAt)}. {REASON[a.reason] ?? a.reason}{a.errorCode ? ` (${a.errorCode})` : ''}. Tried {a.attempts} time{a.attempts === 1 ? '' : 's'}, last {when(a.decidedAt)}.
          </div>
        ))}
        {view && !!attendance?.length && <div className="px-4 py-2 text-xs text-gray-500">These are retried every hour for 7 days after the call. With no verdict by then, the call counts as held, as before.</div>}
      </div>
    </div>
  )
}
