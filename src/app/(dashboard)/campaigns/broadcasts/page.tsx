'use client'
// /campaigns/broadcasts: one email to a snapshotted audience, through the campaign gate. Staff only (the API checks
// membership on every call). No navigation link points here yet; open it by its address.
import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2, Megaphone, Pause, Play, Plus, RefreshCw, Send, ShieldCheck, Users } from 'lucide-react'
import { useWorkspace } from '@/lib/workspace-context'
import { api } from '@/lib/marketing/client'

const STATUS: Record<string, string> = {
  draft: 'bg-gray-100 text-gray-500', dry_run: 'bg-purple-50 text-purple-700', scheduled: 'bg-np-light text-np-blue',
  sending: 'bg-teal-light text-teal-dark', paused: 'bg-red-50 text-red-700', sent: 'bg-gray-50 text-gray-400',
}
const STATUS_LABEL: Record<string, string> = { draft: 'draft', dry_run: 'dry run', scheduled: 'scheduled', sending: 'sending', paused: 'paused', sent: 'sent' }
const pct = (n: number, d: number) => (d > 0 ? `${((n / d) * 100).toFixed(2)}%` : '0%')
const TAGS = '{{first_name}}, {{last_name}}, {{email}}, {{phone}}, {{org_name}}, {{discovery_booking_url}}'

type Draft = { name: string; kind: string; smart_list_id: string; exclude_smart_list_id: string; subject: string; preview_text: string; body: string; batch_size: number }
const EMPTY: Draft = { name: '', kind: 'one_off', smart_list_id: '', exclude_smart_list_id: '', subject: '', preview_text: '', body: '', batch_size: 300 }

export default function BroadcastsPage() {
  const { currentOrg } = useWorkspace()
  const [list, setList] = useState<any | null>(null)
  const [sel, setSel] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const loadList = useCallback(async () => {
    if (!currentOrg) return
    try { setList(await api(`/api/marketing/broadcasts?org_id=${currentOrg.id}`)); setError(null) } catch (e: any) { setError(e.message) }
  }, [currentOrg])
  useEffect(() => { loadList() }, [loadList])
  useEffect(() => { const id = new URLSearchParams(window.location.search).get('id'); if (id) setSel(id) }, [])

  if (error) return <div className="m-6 rounded-card border border-red-100 bg-red-50 p-4 text-sm text-red-700" role="alert">{error}
    <button type="button" onClick={loadList} className="ml-2 inline-flex items-center gap-1 rounded-lg bg-white px-2 py-1 text-xs text-np-dark"><RefreshCw className="h-3 w-3" aria-hidden />Try again</button></div>
  if (!list || !currentOrg) return <div className="flex items-center gap-2 p-6 text-sm text-gray-400" role="status"><Loader2 className="h-4 w-4 animate-spin" aria-hidden />Loading broadcasts</div>

  return (
    <div className="space-y-4 p-6">
      <div className="flex items-center gap-2">
        <Megaphone className="h-5 w-5 text-np-blue" aria-hidden />
        <h1 className="text-lg font-semibold text-np-dark">Broadcasts</h1>
        <span className="text-sm text-gray-500">One email to everyone on a smart list, sent in batches through the campaign gate.</span>
      </div>
      {list.gate_dry_run && <DryRunNotice />}
      <div className="grid gap-4 lg:grid-cols-[340px_1fr]">
        <div className="space-y-2">
          {list.can_edit && <button type="button" onClick={() => setSel('new')} className="flex w-full items-center justify-center gap-1 rounded-lg bg-np-blue px-3 py-2 text-xs font-medium text-white hover:bg-np-blue-hover"><Plus className="h-3.5 w-3.5" aria-hidden />New broadcast</button>}
          {list.broadcasts.length === 0 && <p className="rounded-lg border border-dashed border-gray-200 p-3 text-center text-xs text-gray-500">No broadcasts yet.</p>}
          <table className="w-full text-left text-xs">
            <thead className="text-[10px] uppercase text-gray-400"><tr><th className="py-1">Name</th><th>Kind</th><th>Status</th><th className="text-right">People</th><th className="text-right">Sent</th><th className="text-right">Complaints</th></tr></thead>
            <tbody>
              {list.broadcasts.map((b: any) => (
                <tr key={b.id} onClick={() => setSel(b.id)} className={`cursor-pointer border-t border-gray-100 hover:bg-gray-50 ${sel === b.id ? 'bg-np-light' : ''}`}>
                  <td className="py-1.5 font-medium text-np-dark">{b.name}</td>
                  <td>{b.kind === 'newsletter' ? 'newsletter' : 'one-off'}</td>
                  <td><span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${STATUS[b.status]}`}>{STATUS_LABEL[b.status]}</span></td>
                  <td className="text-right">{b.audience}</td>
                  <td className="text-right">{b.sent_count}</td>
                  <td className="text-right">{pct(b.complained, b.sent_count)}</td>
                </tr>))}
            </tbody>
          </table>
        </div>
        <div>
          {sel === 'new' && <Editor orgId={currentOrg.id} lists={list.lists} initial={EMPTY} onSaved={(id) => { loadList(); setSel(id) }} />}
          {sel && sel !== 'new' && <Detail key={sel} orgId={currentOrg.id} id={sel} onChange={loadList} />}
          {!sel && <div className="rounded-card border border-dashed border-gray-200 p-8 text-center text-sm text-gray-500">Choose a broadcast on the left, or make a new one.</div>}
        </div>
      </div>
    </div>
  )
}

function DryRunNotice() {
  return <p className="flex items-start gap-2 rounded-lg border border-purple-100 bg-purple-50 p-3 text-sm text-purple-800" role="note">
    <ShieldCheck className="mt-0.5 h-4 w-4 flex-none" aria-hidden />
    The sending gate is in dry-run mode. Every message is checked and recorded exactly as it would be sent, but nothing will reach a real inbox.
  </p>
}

function Editor({ orgId, id, lists, initial, onSaved, disabled }: { orgId: string; id?: string; lists: any[]; initial: Draft; onSaved: (id: string) => void; disabled?: boolean }) {
  const [d, setD] = useState<Draft>(initial)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const set = (k: keyof Draft) => (e: any) => setD({ ...d, [k]: k === 'batch_size' ? Number(e.target.value) : e.target.value })
  const save = async () => {
    setBusy(true); setMsg(null)
    try {
      const payload = { org_id: orgId, ...d, exclude_smart_list_id: d.exclude_smart_list_id || null, preview_text: d.preview_text.trim() || null }
      if (id) { await api(`/api/marketing/broadcasts/${id}`, { ...payload, action: 'update' }); onSaved(id) }
      else { const r = await api<{ id: string }>('/api/marketing/broadcasts', payload); onSaved(r.id) }
      setMsg('Saved.')
    } catch (e: any) { setMsg(e.message) } finally { setBusy(false) }
  }
  const field = 'w-full rounded-lg border border-gray-200 px-2 py-1.5 text-sm disabled:bg-gray-50'
  return (
    <div className="space-y-2 rounded-card border border-gray-100 bg-white p-4 shadow-card">
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="text-xs text-gray-500">Name<input className={field} value={d.name} onChange={set('name')} disabled={disabled} /></label>
        <label className="text-xs text-gray-500">Kind<select className={field} value={d.kind} onChange={set('kind')} disabled={disabled}><option value="one_off">One-off</option><option value="newsletter">Newsletter</option></select></label>
        <label className="text-xs text-gray-500">Send to (smart list)<select className={field} value={d.smart_list_id} onChange={set('smart_list_id')} disabled={disabled}><option value="">Choose a list</option>{lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
        <label className="text-xs text-gray-500">Leave out (smart list, optional)<select className={field} value={d.exclude_smart_list_id} onChange={set('exclude_smart_list_id')} disabled={disabled}><option value="">Nobody</option>{lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
        <label className="text-xs text-gray-500">Batch size (people per release)<input type="number" min={1} max={500} className={field} value={d.batch_size} onChange={set('batch_size')} disabled={disabled} /></label>
      </div>
      <label className="block text-xs text-gray-500">Subject<input className={field} value={d.subject} onChange={set('subject')} disabled={disabled} /></label>
      <label className="block text-xs text-gray-500">Preview text (optional: the line inboxes show after the subject)<input className={field} maxLength={150} value={d.preview_text} onChange={set('preview_text')} disabled={disabled} /></label>
      <label className="block text-xs text-gray-500">Message<textarea rows={10} className={`${field} font-mono`} value={d.body} onChange={set('body')} disabled={disabled} /></label>
      <p className="text-[11px] text-gray-500">Merge tags you can use: {TAGS}. The unsubscribe link is added for you.</p>
      {!disabled && <button type="button" onClick={save} disabled={busy} className="rounded-lg bg-np-blue px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50">{busy ? 'Saving' : id ? 'Save changes' : 'Create draft'}</button>}
      {msg && <p className="text-xs text-gray-600" role="status">{msg}</p>}
    </div>
  )
}

function Detail({ orgId, id, onChange }: { orgId: string; id: string; onChange: () => void }) {
  const [data, setData] = useState<any | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const stop = useRef(false)

  const load = useCallback(async () => {
    try { setData(await api(`/api/marketing/broadcasts/${id}?org_id=${orgId}`)) } catch (e: any) { setNote(e.message) }
  }, [id, orgId])
  useEffect(() => { stop.current = false; load(); return () => { stop.current = true } }, [load])

  const act = async (action: string) => api(`/api/marketing/broadcasts/${id}`, { org_id: orgId, action })

  /** Calls process until nothing is left or a chunk does nothing. Stopping the page loses and repeats nothing. */
  const loop = async (label: string) => {
    let total = 0
    for (;;) {
      if (stop.current) return
      const r: any = await act('process')
      total += r.processed ?? 0
      setNote(`${label}: ${total} processed, ${r.remaining ?? 0} left.`)
      if (r.paused || r.finished || r.dry_run_complete || !r.processed || (r.released_remaining ?? r.remaining ?? 0) === 0) break
    }
  }

  const run = (label: string, fn: () => Promise<void>) => async () => {
    setBusy(label); setNote(null)
    try { await fn() } catch (e: any) { setNote(e.message) } finally { setBusy(null); await load(); onChange() }
  }

  if (!data) return <div className="flex items-center gap-2 p-6 text-sm text-gray-400" role="status"><Loader2 className="h-4 w-4 animate-spin" aria-hidden />Loading the broadcast</div>
  const b = data.broadcast
  const editable = data.can_edit && (b.status === 'draft' || b.status === 'dry_run')
  const dr = b.dry_run_result
  const btn = 'inline-flex items-center gap-1 rounded-lg border border-gray-200 px-3 py-1.5 text-xs text-np-dark hover:bg-gray-50 disabled:opacity-50'
  const primary = 'inline-flex items-center gap-1 rounded-lg bg-np-blue px-3 py-1.5 text-xs font-medium text-white hover:bg-np-blue-hover disabled:opacity-50'

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <h2 className="flex-1 text-base font-semibold text-np-dark">{b.name}</h2>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${STATUS[b.status]}`}>{STATUS_LABEL[b.status]}</span>
        <button type="button" onClick={load} className={btn}><RefreshCw className="h-3.5 w-3.5" aria-hidden />Refresh</button>
      </div>
      {data.gate_dry_run && <DryRunNotice />}
      {b.status === 'paused' && (
        <div className="rounded-card border border-red-100 bg-red-50 p-3 text-sm text-red-700" role="alert">
          <p className="font-semibold">This broadcast is paused.</p>
          <p className="mt-1">{b.pause_reason}</p>
          {data.can_edit && <button type="button" disabled={!!busy} onClick={run('Resume', async () => { await act('resume') })} className="mt-2 inline-flex items-center gap-1 rounded-lg bg-white px-3 py-1.5 text-xs font-medium text-np-dark"><Play className="h-3.5 w-3.5" aria-hidden />Resume</button>}
        </div>)}

      <Editor key={b.updated_at} orgId={orgId} id={b.id} lists={data.lists} disabled={!editable}
        initial={{ name: b.name, kind: b.kind, smart_list_id: b.smart_list_id ?? '', exclude_smart_list_id: b.exclude_smart_list_id ?? '',
          subject: data.message?.subject ?? '', preview_text: b.preview_text ?? '', body: data.message?.body ?? '', batch_size: b.batch_size }}
        onSaved={() => { load(); onChange() }} />

      {data.can_edit && <div className="flex flex-wrap items-center gap-2">
        {editable && <button type="button" className={btn} disabled={!!busy} onClick={run('Prepare', async () => { const r: any = await act('prepare'); setNote(`Audience: ${r.audience} people (${r.added} added).`) })}><Users className="h-3.5 w-3.5" aria-hidden />Prepare audience</button>}
        {editable && <button type="button" className={btn} disabled={!!busy || !data.audience} onClick={run('Dry run', async () => { await act('dry_run'); await loop('Dry run') })}><ShieldCheck className="h-3.5 w-3.5" aria-hidden />{dr ? 'Run the dry run again' : 'Dry run'}</button>}
        {b.status === 'dry_run' && dr && !dr.completed_at && <button type="button" className={btn} disabled={!!busy} onClick={run('Dry run', () => loop('Dry run'))}>Continue the dry run</button>}
        {b.status === 'dry_run' && dr?.completed_at && <button type="button" className={primary} disabled={!!busy} onClick={run('Start', async () => { await act('start') })}><Send className="h-3.5 w-3.5" aria-hidden />Start sending</button>}
        {editable && <button type="button" className={btn} disabled={!!busy} onClick={run('Test', async () => { const r: any = await act('test_send'); setNote(`Test message: ${r.outcome}${r.mode === 'dry_run' ? ' (dry run, not delivered)' : ''}.`) })}>Send a test to the allowlisted contact</button>}
        {b.status === 'sending' && <button type="button" className={btn} disabled={!!busy} onClick={run('Pause', async () => { await act('pause') })}><Pause className="h-3.5 w-3.5" aria-hidden />Pause</button>}
        {busy && <span className="flex items-center gap-1 text-xs text-gray-500"><Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />{busy}</span>}
      </div>}
      {note && <p className="text-xs text-gray-600" role="status">{note}</p>}

      <section className="rounded-card border border-gray-100 bg-white p-4 shadow-card">
        <h3 className="text-sm font-semibold text-np-dark">Audience and dry run</h3>
        <p className="mt-1 text-xs text-gray-600">{data.audience} people prepared.</p>
        {dr?.counts ? <table className="mt-2 text-xs"><tbody>
          <tr><td className="pr-4 text-gray-500">Would send</td><td className="font-medium">{dr.counts.would_send}</td></tr>
          {Object.entries(dr.counts.denied as Record<string, number>).map(([k, v]) => <tr key={k}><td className="pr-4 text-gray-500">Denied: {k.replace(/_/g, ' ')}</td><td>{v}</td></tr>)}
          <tr><td className="pr-4 text-gray-500">Held for quiet hours</td><td>{dr.counts.deferred}</td></tr>
          <tr><td className="pr-4 text-gray-500">Skipped</td><td>{dr.counts.skipped}</td></tr>
        </tbody></table> : <p className="mt-1 text-xs text-gray-500">{dr ? 'The dry run has not finished.' : 'No dry run yet.'}</p>}
      </section>

      {(b.status === 'sending' || b.status === 'paused' || b.status === 'sent') && <section className="rounded-card border border-gray-100 bg-white p-4 shadow-card">
        <h3 className="text-sm font-semibold text-np-dark">Batches</h3>
        <p className="mt-1 text-xs text-gray-600">Batch size {b.batch_size}. {data.progress.batches_released} released. {data.progress.waiting} waiting in the current batch, {data.progress.unreleased} not released yet.</p>
        <div className="mt-2 h-2 w-full rounded-full bg-gray-100"><div className="h-2 rounded-full bg-teal" style={{ width: `${data.audience ? Math.round(((data.audience - data.progress.unreleased - data.progress.waiting) / data.audience) * 100) : 0}%` }} /></div>
        {data.can_edit && b.status === 'sending' && <div className="mt-2 flex gap-2">
          <button type="button" className={primary} disabled={!!busy || data.progress.waiting > 0 || data.progress.unreleased === 0} onClick={run('Batch', async () => { await act('release'); await loop('Batch') })}>Release next batch</button>
          {data.progress.waiting > 0 && <button type="button" className={btn} disabled={!!busy} onClick={run('Batch', () => loop('Batch'))}>Continue this batch</button>}
        </div>}
      </section>}

      <section className="rounded-card border border-gray-100 bg-white p-4 shadow-card">
        <h3 className="text-sm font-semibold text-np-dark">Results</h3>
        <div className="mt-2 grid grid-cols-4 gap-2 text-center text-xs sm:grid-cols-7">
          {([['Sent', b.sent_count], ['Delivered', b.delivered], ['Opened', b.opened], ['Clicked', b.clicked], ['Replied', b.replied], ['Unsubscribed', b.unsubscribed], ['Complaints', b.complained]] as const).map(([k, v]) =>
            <div key={k} className="rounded-lg bg-gray-50 p-2"><p className="text-base font-semibold text-np-dark">{v}</p><p className="text-gray-500">{k}</p></div>)}
        </div>
        <p className="mt-2 text-[11px] text-gray-500">Complaint rate {pct(b.complained, b.sent_count)}. Sending pauses by itself above {(Number(b.complaint_threshold) * 100).toFixed(2)}%.</p>
      </section>
    </div>
  )
}
