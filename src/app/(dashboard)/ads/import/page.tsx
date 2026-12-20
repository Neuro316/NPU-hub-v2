'use client'

// Choose Your Year Dec 15: the three imports, in the order staff use them. Staff only.
//   1. Klaviyo list        POST /api/intake/klaviyo   (the CSV export of list Ry8nWX)
//   2. Zoom registrants    POST /api/intake/zoom      (registrants_preview, registrants_write)
//   3. Zoom attendance     POST /api/intake/zoom      (participants_preview, participants_write; Zoom API or CSV), in the
//                          live-day order: run the import, paste the Zoom chat (optional), review suggestions (Confirm,
//                          pick or search: participants_confirm, participants_undo), eligible list (eligible). A
//                          suggestion is never written without Confirm; nothing here draws a winner.
//   5. Meta leads          POST /api/intake/meta/pull (test, preview, write) and /api/intake/meta/subscribe (admin only)
// Each previews first (saves nothing) and writes only after a click. Running the same input again writes nothing.
// Nothing here sends or enrolls: no email, no text, no campaign.
// The banner shows the Supabase project THE SERVER said it writes to. The server decides every write: production needs
// the word PRODUCTION typed below; an unknown project never writes.
import { useEffect, useState } from 'react'
import { Upload, Loader2, CheckCircle2, AlertTriangle, FileSpreadsheet, Database, PlugZap, Download } from 'lucide-react'
import { useWorkspace } from '@/lib/workspace-context'

interface Env { kind: 'nonprod' | 'production' | 'unknown'; ref: string }
type Tab = 'klaviyo' | 'registrants' | 'attendance' | 'derive' | 'meta' | 'backfill'

const post = async (url: string, body: unknown) => {
  // /ads/import?campaign=<key> runs every tool on this page in that campaign; without it, Dec 15, as before
  const campaign = new URLSearchParams(window.location.search).get('campaign')
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(campaign ? { campaign, ...(body as object) } : body) })
  const data = await res.json().catch(() => ({ error: 'The server did not answer. Try again.' }))
  return { ok: res.ok, data: data as any }
}

const CampaignNote = () => {
  const [key, setKey] = useState('')
  useEffect(() => { setKey(new URLSearchParams(window.location.search).get('campaign') ?? '') }, [])
  return <strong>{key ? `Running for campaign ${key}.` : 'Running for Choose Your Year, Dec 15. For another campaign add ?campaign=<key> to the address.'}</strong>
}

const Counts = ({ title, counts }: { title: string; counts: Record<string, number> }) => {
  const keys = Object.keys(counts ?? {}).sort()
  if (!keys.length) return null
  return (
    <div>
      <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">{title}</div>
      <div className="flex flex-wrap gap-1.5">
        {keys.map((k) => <span key={k} className="text-xs bg-gray-100 text-gray-700 rounded px-2 py-0.5">{k}: {counts[k]}</span>)}
      </div>
    </div>
  )
}

const Tiles = ({ items }: { items: Array<[string, number | string]> }) => (
  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
    {items.map(([k, v]) => (
      <div key={k} className="border rounded-md p-2"><div className="text-xs text-gray-500">{k}</div><div className="text-lg font-semibold text-gray-900">{v}</div></div>
    ))}
  </div>
)

const ErrorBox = ({ text }: { text: string }) => text
  ? <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-md p-3"><AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />{text}</div>
  : null

const Blocked = ({ routes }: { routes: string[] }) => routes?.length
  ? <div className="text-sm text-red-700">Writing is blocked: these active campaign routes would enroll people from what this writes. Turn them off first: {routes.join(', ')}</div>
  : null

/** The Sales step of the attendance write (inbox 025): qualified attendees to the Sales Pipeline at New Lead. */
const SalesLine = ({ s }: { s: any }) => !s ? null : (
  <div className="space-y-1">
    {s.problem_text && <div className="text-sm text-red-700">{s.problem_text}</div>}
    {s.held_by?.length > 0 && <div className="text-sm text-red-700">Sales placement held: these active campaign routes listen on Sales New Lead or the qualified tag, so {s.held} qualified {s.held === 1 ? 'person is' : 'people are'} not placed. The rest of the write goes on. Turn the routes off, then write again: {s.held_by.join(', ')}</div>}
    {!s.problem_text && !s.held_by?.length && <div className="text-sm text-gray-700">To the Sales Pipeline at New Lead: {s.to_place}. Only a qualified lead goes there (attended, and ready now or in the next few months; staff and test addresses left out). Anyone already in Sales stays where they are.</div>}
  </div>
)

/** The call tasks a write would create, or the one line saying they are off. */
const CallTasksLine = ({ c }: { c: any }) => !c ? null : c.off
  ? <div className="text-sm text-gray-700">{c.off}</div>
  : <div className="text-sm text-gray-700">Call tasks this write would create: {c.would_create}{Object.keys(c.blocked ?? {}).length ? ` (no task: ${Object.entries(c.blocked).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''}. Only a qualified lead gets one: attended, and ready now or in the next few months.{c.would_close ? ` Open call tasks to close (not qualified): ${c.would_close}.` : ''}</div>
const CallTasksDone = ({ c }: { c: any }) => !c ? null : c.off
  ? <div className="text-gray-700">{c.off}{c.closed ? ` Open call tasks closed (not qualified): ${c.closed}.` : ''}</div>
  : <div>Call tasks created {c.created}{c.closed ? `, closed as not qualified ${c.closed}` : ''}{c.errors?.length ? `, errors ${c.errors.join(', ')}` : ''}. They are on /ads/calls.</div>

function Banner({ env }: { env: Env | null }) {
  if (!env) return <div className="flex items-center gap-2 text-sm rounded-md border bg-gray-50 text-gray-700 p-3"><Loader2 className="w-4 h-4 animate-spin" /> Checking which database this Hub is connected to</div>
  if (env.kind === 'nonprod') return <div className="flex items-center gap-2 text-sm font-semibold rounded-md border border-green-200 bg-green-50 text-green-800 p-3"><Database className="w-4 h-4" /> Connected to NONPROD (test data)</div>
  if (env.kind === 'production') return <div className="flex items-center gap-2 text-sm font-semibold rounded-md border border-red-200 bg-red-50 text-red-700 p-3"><Database className="w-4 h-4" /> Connected to PRODUCTION</div>
  return <div className="flex items-center gap-2 text-sm font-semibold rounded-md border border-red-200 bg-red-50 text-red-700 p-3"><Database className="w-4 h-4" /> Connected to an unknown project: {env.ref || 'none'}. Nothing can be written.</div>
}

function FilePick({ name, onPick }: { name: string; onPick: (f: File | undefined) => void }) {
  return (
    <label className="flex items-center gap-3 cursor-pointer">
      <span className="inline-flex items-center gap-2 px-3 py-2 text-sm rounded-md border bg-gray-50 hover:bg-gray-100"><Upload className="w-4 h-4" /> Choose CSV</span>
      <span className="text-sm text-gray-700">{name || 'No file chosen'}</span>
      <input type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => onPick(e.target.files?.[0])} />
    </label>
  )
}

const PreviewButton = ({ busy, disabled, onClick, label = 'Preview (saves nothing)' }: { busy: boolean; disabled: boolean; onClick: () => void; label?: string }) => (
  <button onClick={onClick} disabled={disabled} className="inline-flex items-center gap-2 px-4 py-2 text-sm rounded-md bg-gray-900 text-white disabled:opacity-40">
    {busy && <Loader2 className="w-4 h-4 animate-spin" />} {label}
  </button>
)
const WriteButton = ({ busy, disabled, onClick, label }: { busy: boolean; disabled: boolean; onClick: () => void; label: string }) => (
  <button onClick={onClick} disabled={disabled} className="inline-flex items-center gap-2 px-4 py-2 text-sm rounded-md bg-blue-700 text-white disabled:opacity-40">
    {busy && <Loader2 className="w-4 h-4 animate-spin" />} {label}
  </button>
)

export default function ImportPage() {
  const { currentOrg } = useWorkspace()
  const [env, setEnv] = useState<Env | null>(null)
  const [confirm, setConfirm] = useState('')
  const [tab, setTab] = useState<Tab>('klaviyo')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [test, setTest] = useState<any>(null)

  // Klaviyo
  const [kName, setKName] = useState(''), [kCsv, setKCsv] = useState('')
  const [kPrev, setKPrev] = useState<any>(null), [kDone, setKDone] = useState<any>(null)
  // Zoom registrants
  const [rPrev, setRPrev] = useState<any>(null), [rDone, setRDone] = useState<any>(null)
  // Zoom attendance
  const [aSource, setASource] = useState<'zoom' | 'csv'>('zoom')
  const [aName, setAName] = useState(''), [aCsv, setACsv] = useState('')
  const [aPrev, setAPrev] = useState<any>(null), [aDone, setADone] = useState<any>(null)
  const [aMeeting, setAMeeting] = useState(''), [aChat, setAChat] = useState(''), [aElig, setAElig] = useState<any>(null), [aNote, setANote] = useState('')
  const [aPick, setAPick] = useState<Record<string, { id: string; rule: string }>>({}), [aFind, setAFind] = useState<Record<string, string>>({})
  // Discovery bookings and purchases
  const [dPrev, setDPrev] = useState<any>(null), [dDone, setDDone] = useState<any>(null)
  // Meta leads
  const [mTest, setMTest] = useState<any>(null), [mForms, setMForms] = useState<string[]>([]), [mSince, setMSince] = useState('')
  const [mPrev, setMPrev] = useState<any>(null), [mDone, setMDone] = useState<any>(null), [mSub, setMSub] = useState<any>(null)
  // Backfill (hub-ingest inbox 015)
  const [bName, setBName] = useState(''), [bCsv, setBCsv] = useState(''), [bSources, setBSources] = useState<string[]>(['klaviyo', 'zoom', 'meta'])
  const [bPrev, setBPrev] = useState<any>(null), [bDone, setBDone] = useState<any>(null)

  const orgId = currentOrg?.id
  const seeEnv = (d: any) => { if (d?.environment) setEnv(d.environment) }

  useEffect(() => {
    if (!orgId) return
    post('/api/intake/zoom', { org_id: orgId, action: 'env' }).then(({ data }) => seeEnv(data))
  }, [orgId])

  const call = async (key: string, url: string, body: Record<string, unknown>) => {
    if (!orgId) return null
    setBusy(key); setError('')
    const { ok, data } = await post(url, { org_id: orgId, confirm, ...body })
    setBusy('')
    seeEnv(data)
    if (!ok) setError(data?.error || 'Something went wrong. Try again.')
    return { ok, data }
  }

  const canWriteEnv = env?.kind === 'nonprod' || (env?.kind === 'production' && confirm === 'PRODUCTION')
  const writeLabel = (base: string) => (env?.kind === 'production' ? `${base} to PRODUCTION` : base)

  // ── Klaviyo ──
  const kChoose = async (f: File | undefined) => { setKPrev(null); setKDone(null); setError(''); setKName(f?.name ?? ''); setKCsv(f ? await f.text() : '') }
  const kRun = async (mode: 'preview' | 'write') => {
    const r = await call(`k-${mode}`, '/api/intake/klaviyo', { csv: kCsv, mode, preview_hash: kPrev?.hash })
    if (!r) return
    if (mode === 'preview') { if (r.data?.summary) setKPrev(r.data); setKDone(null) } else if (r.ok) setKDone(r.data)
  }
  const ks = kPrev?.summary
  const kCanWrite = !!kPrev && !kPrev.problem && !kPrev.blocked_by?.length && !!ks && (ks.nothingToWrite < ks.newContacts + ks.matchedContacts || kPrev.call_tasks?.would_create > 0 || kPrev.call_tasks?.would_close > 0) && !kDone && canWriteEnv

  // ── Backfill ──
  const bChoose = async (f: File | undefined) => { setBPrev(null); setBDone(null); setError(''); setBName(f?.name ?? ''); setBCsv(f ? await f.text() : '') }
  const bRun = async (run: boolean) => {
    const r = await call(run ? 'b-run' : 'b-dry', '/api/intake/backfill', { action: run ? 'run' : 'dry_run', sources: bSources, klaviyo_csv: bCsv })
    if (!r) return
    if (!run) { if (r.data?.results) setBPrev(r.data); setBDone(null) } else if (r.ok) setBDone(r.data)
  }
  const bCanRun = !!bPrev && !bDone && canWriteEnv && !bPrev.results.some((x: any) => x.problem || x.blockedBy?.length)

  // ── Registrants ──
  const rRun = async (write: boolean) => {
    const r = await call(write ? 'r-write' : 'r-preview', '/api/intake/zoom', { action: write ? 'registrants_write' : 'registrants_preview', preview_hash: rPrev?.hash })
    if (!r) return
    if (!write) { if (r.data?.summary) setRPrev(r.data); setRDone(null) } else if (r.ok) setRDone(r.data)
  }
  const rs = rPrev?.summary
  const rCanWrite = !!rPrev && !rPrev.problem && !rPrev.blocked_by?.length && !!rs && (rs.nothingToWrite < rs.newContacts + rs.alreadyInHub || rPrev.call_tasks?.would_create > 0 || rPrev.call_tasks?.would_close > 0) && !rDone && canWriteEnv

  // ── Attendance ──
  const aChoose = async (f: File | undefined) => { setAPrev(null); setADone(null); setError(''); setAName(f?.name ?? ''); setACsv(f ? await f.text() : '') }
  // the same input every attendance call sends (the chat only with a preview: it is never saved)
  const aInput = () => ({ source: aSource, csv: aSource === 'csv' ? aCsv : undefined, meeting_id: aMeeting.trim() || undefined })
  const aRun = async (write: boolean) => {
    const r = await call(write ? 'a-write' : 'a-preview', '/api/intake/zoom', {
      action: write ? 'participants_write' : 'participants_preview', ...aInput(), chat: write ? undefined : aChat || undefined, preview_hash: aPrev?.hash })
    if (!r) return
    if (!write) { if (r.data?.summary) { setAPrev(r.data); setAPick({}) } setADone(null) } else if (r.ok) { setADone(r.data); setAElig({ eligible: r.data.eligible, left_out: r.data.left_out }) }
  }
  const aConfirm = async (key: string, pick: { id: string; rule: string }) => {
    setANote('')
    const r = await call(`a-confirm-${key}`, '/api/intake/zoom', { action: 'participants_confirm', ...aInput(), preview_hash: aPrev?.hash, key, contact_id: pick.id, rule: pick.rule })
    if (!r?.ok) return
    setANote(r.data.outcome === 'confirmed' ? (r.data.sales_held_by?.length ? 'Confirmed and written. The Sales placement is held: a campaign route listens on Sales New Lead or the qualified tag.' : r.data.result?.salesPlaced ? 'Confirmed and written, and placed in Sales at New Lead (qualified).' : 'Confirmed and written.') : r.data.outcome === 'already_confirmed' ? 'Already confirmed: nothing written.'
      : 'Under 10 minutes in total, so nothing is written (the same as a matched person).')
    await aRun(false)
  }
  const aUndo = async (key: string, contactId: string) => {
    setANote('')
    const r = await call(`a-undo-${key}`, '/api/intake/zoom', { action: 'participants_undo', ...aInput(), key, contact_id: contactId })
    if (!r?.ok) return
    setANote([r.data.card_left ? 'Undone. The card was added by that confirm and is left in place: move it by hand if needed.' : 'Undone: what that confirm wrote is removed.',
      r.data.sales_left ? 'The Sales card that confirm placed has moved on from New Lead, so Sales is left as it is.' : r.data.result?.salesRemoved ? 'The Sales card it placed at New Lead is removed.' : ''].filter(Boolean).join(' '))
    await aRun(false)
  }
  const aEligible = async () => {
    const r = await call('a-eligible', '/api/intake/zoom', { action: 'eligible', meeting_id: aMeeting.trim() || undefined })
    if (r?.ok) setAElig(r.data)
  }
  const ruleOfPick = (key: string, id: string): string => {
    for (const sg of (aPrev?.suggestions?.[key] ?? []) as any[]) if (sg.candidates.some((c: any) => c.id === id)) return sg.rule
    return 'picked by staff'
  }
  const found = (key: string) => {
    const t = String(aFind[key] ?? '').trim().toLowerCase()
    if (t.length < 2) return []
    return ((aPrev?.registrants ?? []) as any[]).filter((r) => String(r.name ?? '').toLowerCase().includes(t) || String(r.email ?? '').toLowerCase().includes(t)).slice(0, 8)
  }
  const as = aPrev?.summary
  const aCanWrite = !!aPrev && !aPrev.problem && !aPrev.blocked_by?.length && !!as && (as.attended > as.alreadyDone || as.salesToPlace > 0 || aPrev.call_tasks?.would_create > 0 || aPrev.call_tasks?.would_close > 0) && !aDone && canWriteEnv
  const q = (v: unknown) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }
  const saveCsv = (name: string, lines: string[]) => {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([lines.join('\n') + '\n'], { type: 'text/csv' }))
    a.download = name
    a.click()
    URL.revokeObjectURL(a.href)
  }
  const downloadUnmatched = () => saveCsv('cyy-unmatched-participants.csv',
    ['name,email,registrant_id,minutes,lines', ...(aPrev?.unmatched ?? []).map((u: any) => [u.name, u.email, u.registrant_id, u.minutes, (u.lines ?? []).join(' ')].map(q).join(','))])
  // a list only: it picks nothing (the winner is not drawn by the Hub)
  const downloadEligible = () => saveCsv('cyy-giveaway-eligible.csv',
    ['name,email,minutes,stayed_to_end', ...(aElig?.eligible ?? []).map((e: any) => [e.name, e.email, e.minutes === null ? '' : Math.round(e.minutes * 10) / 10, e.stayed_to_end ? 'yes' : 'no'].map(q).join(','))])

  // ── Discovery bookings and purchases ──
  const dRun = async (write: boolean) => {
    const r = await call(write ? 'd-write' : 'd-preview', '/api/intake/calls', { action: write ? 'derive_write' : 'derive_preview', preview_hash: dPrev?.hash })
    if (!r) return
    if (!write) { if (r.data?.summary) setDPrev(r.data); setDDone(null) } else if (r.ok || r.data?.result) setDDone(r.data)
  }
  const ds = dPrev?.summary
  const dWrites = ds ? ds.booked + ds.heldReal + ds.heldInferred + ds.enrolled + ds.metadataUpdates + ds.inferredHeldRemoved + ds.cardsToMove + ds.noShowMarks : 0
  const dCanWrite = !!dPrev && !dPrev.problem && dWrites > 0 && !dDone && canWriteEnv
  const counted = (m: Record<string, { count: number; counted: boolean }> | undefined) =>
    Object.entries(m ?? {}).map(([k, v]) => `${k || '(none)'} ${v.count}${v.counted ? ' (counted)' : ' (not counted)'}`).join(', ') || 'none'

  // ── Meta leads ──
  const mRunTest = async () => { setMTest(null); const r = await call('m-test', '/api/intake/meta/pull', { action: 'test' }); if (r?.ok) setMTest(r.data) }
  const mRun = async (write: boolean) => {
    const r = await call(write ? 'm-write' : 'm-preview', '/api/intake/meta/pull', { action: write ? 'write' : 'preview', form_ids: mForms, since: mSince, preview_hash: mPrev?.hash })
    if (!r) return
    if (!write) { if (r.data?.summary) setMPrev(r.data); setMDone(null) } else if (r.ok || r.data?.result) setMDone(r.data)
  }
  const mSubscribe = async () => {
    if (!orgId) return
    setBusy('m-sub'); setError('')
    const res = await fetch('/api/intake/meta/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ org_id: orgId }) })
    const data = await res.json().catch(() => ({ error: 'The server did not answer. Try again.' }))
    setBusy('')
    if (!res.ok) setError(data?.error || 'Something went wrong. Try again.'); else setMSub(data)
  }
  const ms = mPrev?.summary
  const mCanWrite = !!mPrev && !!ms && ms.nothingToWrite < ms.leadsRead && !mDone && canWriteEnv
  const mFormList: any[] = Array.isArray(mTest?.test?.forms) ? mTest.test.forms : []
  const subText = (x: any) => !x ? '' : 'error' in x ? x.error : x.leadgen ? 'subscribed to leadgen' : x.app_listed ? `listed, not subscribed to leadgen (fields: ${x.fields.join(', ') || 'none'})` : 'not subscribed'

  const runTest = async () => { setTest(null); const r = await call('test', '/api/intake/zoom', { action: 'test' }); if (r?.ok) setTest(r.data) }

  const TABS: Array<[Tab, string]> = [['klaviyo', '1. Klaviyo list'], ['registrants', '2. Zoom registrants'], ['attendance', '3. Zoom attendance'], ['derive', '4. Discovery bookings and purchases'], ['meta', '5. Meta leads'], ['backfill', '6. Backfill']]

  return (
    <div className="max-w-4xl mx-auto p-6 space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-gray-900 flex items-center gap-2"><FileSpreadsheet className="w-5 h-5" /> Choose Your Year imports</h1>
        <p className="text-sm text-gray-600 mt-1">
          <CampaignNote /> Run them in this order: the Klaviyo list, then the Zoom registrants, then after the meeting the Zoom attendance. Each previews first; nothing is saved until you click.
          The Hub never emails or texts these contacts for this event, and no import enrolls anyone in a campaign.
        </p>
      </div>

      <Banner env={env} />
      {env?.kind === 'production' && (
        <div className="bg-white border border-red-200 rounded-lg p-3 text-sm space-y-2">
          <div className="text-red-700">Writes here change PRODUCTION data. To allow them, type PRODUCTION in the box.</div>
          <input value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder="PRODUCTION" className="border rounded-md px-3 py-1.5 text-sm w-60" />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 border-b">
        {TABS.map(([k, label]) => (
          <button key={k} onClick={() => { setTab(k); setError('') }}
            className={`px-3 py-2 text-sm -mb-px border-b-2 ${tab === k ? 'border-blue-700 text-gray-900 font-semibold' : 'border-transparent text-gray-500 hover:text-gray-800'}`}>{label}</button>
        ))}
        <button onClick={runTest} disabled={!orgId || !!busy} className="ml-auto mb-1 inline-flex items-center gap-2 px-3 py-1.5 text-sm rounded-md border bg-gray-50 hover:bg-gray-100 disabled:opacity-40">
          {busy === 'test' ? <Loader2 className="w-4 h-4 animate-spin" /> : <PlugZap className="w-4 h-4" />} Test Zoom connection
        </button>
      </div>

      {test?.result && (
        <div className="bg-white border rounded-lg p-4 text-sm space-y-1">
          <div className="font-semibold text-gray-900">Zoom connection (meeting {test.meeting_id})</div>
          <div>Token: {test.result.token}</div>
          <div>Meeting: {'error' in test.result.meeting ? test.result.meeting.error : `${test.result.meeting.topic ?? '(no topic)'}, starts ${test.result.meeting.start_time ?? '(no start time)'}`}</div>
          <div>Registrants: {typeof test.result.registrants === 'number' ? test.result.registrants : test.result.registrants.error}</div>
          <div>Participant report: {test.result.participant_report}</div>
        </div>
      )}

      <ErrorBox text={error} />

      {tab === 'klaviyo' && (
        <>
          <div className="bg-white border rounded-lg p-4 space-y-3">
            <p className="text-sm text-gray-600">Upload the CSV export of the Klaviyo list &quot;Choose Your Year Dec 15 Webinar&quot;.</p>
            <FilePick name={kName} onPick={kChoose} />
            <PreviewButton busy={busy === 'k-preview'} disabled={!kCsv || !orgId || !!busy} onClick={() => kRun('preview')} />
          </div>
          {kPrev && (
            <div className="bg-white border rounded-lg p-4 space-y-4">
              <h2 className="font-semibold text-gray-900">Preview</h2>
              {kPrev.problem_text && <div className="text-sm text-red-700">{kPrev.problem_text}</div>}
              {kPrev.headers?.missing_required?.length > 0 && <div className="text-sm text-red-700">Required column not found: {kPrev.headers.missing_required.join(', ')}</div>}
              {kPrev.headers?.missing_expected?.length > 0 && <div className="text-sm text-gray-700">Not in this export, treated as empty: {kPrev.headers.missing_expected.join(', ')}</div>}
              {kPrev.headers?.unrecognised?.length > 0 && <div className="text-sm text-gray-700">Columns not recognised (ignored): {kPrev.headers.unrecognised.join(', ')}</div>}
              {kPrev.headers && !kPrev.headers.has_email_state_column && <div className="text-sm text-gray-700">No email subscription column: every row on this list counts as subscribed to email.</div>}
              {kPrev.page_versions?.length > 0 && <div className="text-xs text-gray-600">Page versions in force (consent is recorded with the words of the version each person signed up under): {kPrev.page_versions.map((v: any, i: number) => `${i + 1}. from ${v.effective_at}${v.consent_version ? ` (${v.consent_version})` : ''}, SMS ${v.sms_kind}`).join('; ')}. Extra hook codes: {kPrev.extra_hook_codes?.join(', ') || 'none'}.</div>}
              <Blocked routes={kPrev.blocked_by} />
              <CallTasksLine c={kPrev.call_tasks} />
              {ks && (
                <>
                  <Tiles items={[
                    ['Rows read', ks.rowsRead], ['New contacts', ks.newContacts], ['Matched contacts', ks.matchedContacts], ['Already done', ks.nothingToWrite],
                    ['Attribution rows', ks.attributionRows], ['Lead events', ks.leadEvents], ['Cards at Registered', ks.cardsPlaced], ['Existing clients', ks.existingClients],
                    ['Email grants', ks.consent.emailGrants], ['SMS reminder grants', ks.consent.smsGrants], ['Tags to add', ks.tagsAdded], ['Unrecognised email states', ks.consent.unrecognisedEmailState],
                  ]} />
                  <Counts title="Hooks (organic when cyy_utm_content is missing or empty)" counts={ks.hooks} />
                  <Counts title="Rows skipped (test_profile: cyy_utm_source is test)" counts={ks.skipped} />
                  <Counts title="Consent not recorded" counts={ks.consent.skipped} />
                  {ks.consent.byVersion?.length > 0 && (
                    <div>
                      <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">Consent grants by page version</div>
                      {ks.consent.byVersion.map((v: any, i: number) => (
                        <div key={v.effective_at} className="text-xs text-gray-700">Version {i + 1} (from {v.effective_at}{v.consent_version ? `, ${v.consent_version}` : ''}): email marketing {v.email}, SMS service {v.sms_service}, SMS marketing {v.sms_marketing}{v.text_from_profile ? `, text from the Klaviyo profile ${v.text_from_profile}` : ''}</div>
                      ))}
                    </div>
                  )}
                  <Counts title="cyy_utm_content values read as organic (not a known hook or code)" counts={ks.organicUtm} />
                  {kPrev.skipped?.length > 0 && <div className="text-xs text-gray-500">Skipped lines: {kPrev.skipped.slice(0, 50).map((k: any) => `${k.line} (${k.reason})`).join(', ')}{kPrev.skipped.length > 50 ? ' ...' : ''}</div>}
                  {ks.nothingToWrite === ks.newContacts + ks.matchedContacts && ks.newContacts + ks.matchedContacts > 0 && <div className="text-sm text-gray-700">Every row is already in the Hub. Importing again would write nothing.</div>}
                </>
              )}
              <WriteButton busy={busy === 'k-write'} disabled={!kCanWrite || !!busy} onClick={() => kRun('write')} label={writeLabel('Import')} />
            </div>
          )}
          {kDone?.result && (
            <div className="bg-white border rounded-lg p-4 space-y-2 text-sm">
              <h2 className="font-semibold text-gray-900 flex items-center gap-2"><CheckCircle2 className="w-4 h-4 text-green-600" /> Import finished</h2>
              {kDone.nothing_written
                ? <div>Nothing was written: every row was already in the Hub.</div>
                : <div>Contacts created {kDone.result.contactsCreated}, attribution rows {kDone.result.attributionRows}, tags added {kDone.result.tagsAdded}, consent grants {kDone.result.consentGrants}, lead events {kDone.result.leadEvents}, cards placed {kDone.result.cardsPlaced}, already recorded {kDone.result.alreadyRecorded}, rows unchanged {kDone.result.rowsUnchanged}.</div>}
              <CallTasksDone c={kDone.call_tasks} />
              {kDone.result.errors.length > 0 && <div className="text-red-700">Rows with an error (run the same file again to retry them): {kDone.result.errors.map((e: any) => `line ${e.line} ${e.step} (${e.code})`).join(', ')}</div>}
            </div>
          )}
        </>
      )}

      {tab === 'registrants' && (
        <>
          <div className="bg-white border rounded-lg p-4 space-y-3">
            <p className="text-sm text-gray-600">Reads the approved registrants of the Zoom meeting in the Choose Your Year settings. People who registered on Zoom directly become contacts; everyone&apos;s registrant id and join link are filled where empty. No consent is recorded.</p>
            <PreviewButton busy={busy === 'r-preview'} disabled={!orgId || !!busy} onClick={() => rRun(false)} />
          </div>
          {rPrev && (
            <div className="bg-white border rounded-lg p-4 space-y-4">
              <h2 className="font-semibold text-gray-900">Preview (meeting {rPrev.meeting_id})</h2>
              {rPrev.problem_text && <div className="text-sm text-red-700">{rPrev.problem_text}</div>}
              <Blocked routes={rPrev.blocked_by} />
              <CallTasksLine c={rPrev.call_tasks} />
              {rs && (
                <>
                  <Tiles items={[
                    ['Registrants read', rs.registrantsRead], ['Already in the Hub', rs.alreadyInHub], ['New contacts', rs.newContacts], ['Ids to fill', rs.idsToFill],
                    ['Attribution rows', rs.attributionRows], ['Lead events', rs.leadEvents], ['Cards at Registered', rs.cardsPlaced], ['Existing clients', rs.existingClients],
                    ['Without an email', rs.withoutEmail], ['Same email twice', rs.sameEmailTwice], ['Already done', rs.nothingToWrite],
                  ]} />
                  {rPrev.without_email?.length > 0 && <div className="text-xs text-gray-500">Registrants without an email (not imported): {rPrev.without_email.map((w: any) => w.name || w.registrant_id).join(', ')}</div>}
                  {rs.nothingToWrite === rs.newContacts + rs.alreadyInHub && rs.alreadyInHub > 0 && <div className="text-sm text-gray-700">Every registrant is already in the Hub. Writing again would write nothing.</div>}
                </>
              )}
              <WriteButton busy={busy === 'r-write'} disabled={!rCanWrite || !!busy} onClick={() => rRun(true)} label={writeLabel('Write registrants')} />
            </div>
          )}
          {rDone?.result && (
            <div className="bg-white border rounded-lg p-4 space-y-2 text-sm">
              <h2 className="font-semibold text-gray-900 flex items-center gap-2"><CheckCircle2 className="w-4 h-4 text-green-600" /> Registrant sync finished</h2>
              <div>Contacts created {rDone.result.contactsCreated}, attribution rows {rDone.result.attributionRows}, ids filled {rDone.result.idsFilled}, tags added {rDone.result.tagsAdded}, lead events {rDone.result.leadEvents}, cards placed {rDone.result.cardsPlaced}, already recorded {rDone.result.alreadyRecorded}, unchanged {rDone.result.unchanged}.</div>
              <CallTasksDone c={rDone.call_tasks} />
              {rDone.result.errors.length > 0 && <div className="text-red-700">Errors (run it again to retry): {rDone.result.errors.map((e: any) => `#${e.index + 1} ${e.step} (${e.code})`).join(', ')}</div>}
            </div>
          )}
        </>
      )}

      {tab === 'derive' && (
        <>
          <div className="bg-white border rounded-lg p-4 space-y-3">
            <p className="text-sm text-gray-600">Writes booked, held and enrolled for people with a Choose Your Year first touch, from the University bookings the Hub already syncs and from paid Phase 1 purchases, within 30 days of first touch. Held is inferred when a confirmed call is past its end and no no-show is recorded. It also runs every 30 minutes on its own. No contact is created, nothing is sent, nobody is enrolled.</p>
            <PreviewButton busy={busy === 'd-preview'} disabled={!orgId || !!busy} onClick={() => dRun(false)} />
          </div>
          {dPrev && (
            <div className="bg-white border rounded-lg p-4 space-y-4">
              <h2 className="font-semibold text-gray-900">Preview</h2>
              {dPrev.problem_text && <div className="text-sm text-red-700">{dPrev.problem_text}</div>}
              {ds && (
                <>
                  <div className="text-xs text-gray-600 space-y-1">
                    <div>Appointment types seen: {counted(ds.types)}</div>
                    <div>Statuses seen: {counted(ds.statuses)}</div>
                    <div>Discovery types counted: {dPrev.settings?.discovery_appointment_types?.join(', ') || 'none'}. Held statuses: {dPrev.settings?.held_statuses?.join(', ') || 'none (held is inferred from time)'}.</div>
                  </div>
                  <Tiles items={[
                    ['Bookings read', ds.bookingsRead], ['Not a discovery call', ds.notDiscovery], ['Not a booking (released)', ds.notABooking], ['Unknown status', ds.unknownStatus],
                    ['Matched to a first touch', ds.matched], ['No first touch', ds.unmatched], ['Inside 30 days', ds.insideWindow], ['Outside 30 days', ds.outsideWindow],
                    ['Booked rows', ds.booked], ['Held (real status)', ds.heldReal], ['Held (inferred from time)', ds.heldInferred], ['No-show marks', ds.noShowMarks],
                    ['Inferred held removed', ds.inferredHeldRemoved], ['Held cards that stay', ds.heldCardsStay], ['Metadata updates', ds.metadataUpdates],
                    ['Purchases read', ds.purchasesRead], ['Paid Phase 1', ds.phase1Paid], ['Comped or refunded', ds.compsOrRefunded], ['Purchases matched', ds.purchasesMatched],
                    ['Purchases outside 30 days', ds.purchasesOutsideWindow], ['Enrolled rows', ds.enrolled],
                    ['Cards to move', ds.cardsToMove], ['Moves kept back by a route', ds.movesSkipped], ['No Choose Your Year card', ds.noCard], ['Already done', ds.alreadyDone],
                  ]} />
                  {ds.movesSkipped > 0 && <div className="text-sm text-gray-700">Moves kept back by a route are listed on <a className="underline text-blue-700" href="/ads/calls">Calls</a>.</div>}
                  {dWrites === 0 && <div className="text-sm text-gray-700">Nothing to write.</div>}
                </>
              )}
              <WriteButton busy={busy === 'd-write'} disabled={!dCanWrite || !!busy} onClick={() => dRun(true)} label={writeLabel('Write events')} />
            </div>
          )}
          {dDone?.result && (
            <div className="bg-white border rounded-lg p-4 space-y-2 text-sm">
              <h2 className="font-semibold text-gray-900 flex items-center gap-2"><CheckCircle2 className="w-4 h-4 text-green-600" /> Events written</h2>
              <div>Event rows {dDone.result.events}, metadata updates {dDone.result.patched}, inferred held removed {dDone.result.deleted}, no-show tags {dDone.result.tags}, cards moved {dDone.result.cards}.</div>
              {dDone.result.errors.length > 0 && <div className="text-red-700">Errors (run it again to retry): {dDone.result.errors.map((e: any) => `${e.ref} ${e.step} (${e.code})`).join(', ')}</div>}
            </div>
          )}
        </>
      )}

      {tab === 'meta' && (
        <>
          <div className="bg-white border rounded-lg p-4 space-y-3">
            <p className="text-sm text-gray-600">Leads from Meta instant forms. The webhook writes them as they arrive; this tab tests the connection, subscribes the Page, and pulls any lead the webhook missed (made before the subscription, or not delivered while the Meta app is in Development mode). A lead from a form listed in hub_cyy.meta_form_ids is a Choose Your Year lead; any other form&apos;s lead is still saved, tagged meta_form:&lt;form id&gt;. Nothing is sent and nobody is enrolled.</p>
            <div className="flex flex-wrap gap-2">
              <button onClick={mRunTest} disabled={!orgId || !!busy} className="inline-flex items-center gap-2 px-3 py-1.5 text-sm rounded-md border bg-gray-50 hover:bg-gray-100 disabled:opacity-40">
                {busy === 'm-test' ? <Loader2 className="w-4 h-4 animate-spin" /> : <PlugZap className="w-4 h-4" />} Test Meta connection
              </button>
              <button onClick={mSubscribe} disabled={!orgId || !!busy} className="inline-flex items-center gap-2 px-3 py-1.5 text-sm rounded-md border bg-gray-50 hover:bg-gray-100 disabled:opacity-40">
                {busy === 'm-sub' && <Loader2 className="w-4 h-4 animate-spin" />} Subscribe the Page to leadgen (admins)
              </button>
            </div>
            {mTest?.test && (
              <div className="text-sm space-y-1">
                <div>Token: {mTest.test.token}</div>
                <div>Page: {'error' in mTest.test.page ? mTest.test.page.error : mTest.test.page.name ?? '(no name)'}</div>
                <div>This app&apos;s subscription: {subText(mTest.test.subscription)}</div>
                {'error' in (mTest.test.forms ?? {}) && <div>Forms: {mTest.test.forms.error}</div>}
                {mTest.settings_problem && <div className="text-red-700">{mTest.settings_problem}</div>}
              </div>
            )}
            {mSub?.subscription && <div className="text-sm">Subscribe answered {mSub.success ? 'success' : 'no success'}. This app&apos;s subscription: {subText(mSub.subscription)}.</div>}
            {mFormList.length > 0 && (
              <div className="space-y-1">
                <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Forms to pull</div>
                {mFormList.map((f: any) => (
                  <label key={f.id} className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={mForms.includes(f.id)} onChange={(e) => { setMPrev(null); setMDone(null); setMForms(e.target.checked ? [...mForms, f.id] : mForms.filter((x) => x !== f.id)) }} />
                    {f.name ?? '(no name)'} <span className="text-xs text-gray-500">{f.id}{f.status ? `, ${f.status}` : ''}</span>
                  </label>
                ))}
                <label className="flex items-center gap-2 text-sm pt-1">Since <input type="date" value={mSince} onChange={(e) => { setMPrev(null); setMDone(null); setMSince(e.target.value) }} className="border rounded-md px-2 py-1 text-sm" /></label>
              </div>
            )}
            <PreviewButton busy={busy === 'm-preview'} disabled={!orgId || !!busy || !mForms.length || !mSince} onClick={() => mRun(false)} label="Pull leads: preview (saves nothing)" />
          </div>
          {mPrev && ms && (
            <div className="bg-white border rounded-lg p-4 space-y-4">
              <h2 className="font-semibold text-gray-900">Preview</h2>
              <div className="text-xs text-gray-600">Choose Your Year forms (hub_cyy.meta_form_ids): {mPrev.settings?.meta_form_ids?.join(', ') || 'none, so every form is other'}. SMS kinds set (hub_cyy.meta_form_sms_kinds): {Object.entries(mPrev.settings?.meta_form_sms_kinds ?? {}).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}.</div>
              <Tiles items={[
                ['Leads read', ms.leadsRead], ['New contacts', ms.newContacts], ['Matched', ms.matched], ['Already stored', ms.alreadyStored],
                ['Choose Your Year forms', ms.cyyForms], ['Other forms', ms.otherForms], ['Attribution rows', ms.attributionRows], ['Lead events', ms.leadEvents],
                ['Cards at Registered', ms.cardsPlaced], ['Tags held back', ms.held.tags], ['Cards held back', ms.held.cards], ['Nothing to write', ms.nothingToWrite],
              ]} />
              {Object.keys(ms.consentByForm ?? {}).length > 0 && (
                <div>
                  <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">Consent grants by form (recorded with the words the form showed)</div>
                  {Object.entries(ms.consentByForm).map(([id, c]: [string, any]) => (
                    <div key={id} className="text-xs text-gray-700">{c.form_name ?? id} ({id}): email marketing {c.email}, SMS service {c.sms_service}, SMS marketing {c.sms_marketing}</div>
                  ))}
                </div>
              )}
              <Counts title="Consent not recorded (form_has_no_notice: the form shows no notice; sms_kind_not_set: no entry in meta_form_sms_kinds)" counts={ms.consentSkipped} />
              <Counts title="Hooks (from the ad name; organic when there is no ad)" counts={ms.hooks} />
              <Counts title="Form questions not mapped (kept in qualifiers under their own key, never read as Q1 or Q2)" counts={ms.unknownQuestions} />
              {ms.held.routes.length > 0 && <div className="text-sm text-gray-700">Held back because an active campaign route listens: {ms.held.routes.join(', ')}. The leads are still saved; they are listed on <a className="underline text-blue-700" href="/ads/calls">Calls</a>.</div>}
              {ms.nothingToWrite === ms.leadsRead && ms.leadsRead > 0 && <div className="text-sm text-gray-700">Every lead is already stored. Writing again would write nothing.</div>}
              {ms.leadsRead === 0 && <div className="text-sm text-gray-700">No leads on these forms since that date.</div>}
              <WriteButton busy={busy === 'm-write'} disabled={!mCanWrite || !!busy} onClick={() => mRun(true)} label={writeLabel('Write leads')} />
            </div>
          )}
          {mDone?.result && (
            <div className="bg-white border rounded-lg p-4 space-y-2 text-sm">
              <h2 className="font-semibold text-gray-900 flex items-center gap-2"><CheckCircle2 className="w-4 h-4 text-green-600" /> Meta leads written</h2>
              <div>Contacts created {mDone.result.contactsCreated}, attribution rows {mDone.result.attributionRows}, tags added {mDone.result.tagsAdded}, consent grants {mDone.result.consentGrants}, lead events {mDone.result.leadEvents}, cards placed {mDone.result.cardsPlaced}, already stored {mDone.result.alreadyStored}.</div>
              <CallTasksDone c={mDone.call_tasks} />
              {mDone.result.errors.length > 0 && <div className="text-red-700">Errors (run it again to retry): {mDone.result.errors.map((e: any) => `lead ${e.lead} ${e.step} (${e.code})`).join(', ')}</div>}
            </div>
          )}
        </>
      )}

      {tab === 'backfill' && (
        <>
          <div className="bg-white border rounded-lg p-4 space-y-3">
            <p className="text-sm text-gray-600">Every Choose Your Year sign-up since Dec 4 brought in once: the Klaviyo list export, the Zoom registrants of the webinar, the Meta form leads. Each becomes a contact with its first touch (only when it has none) and its registration record. Staff and test sign-ups are left out. Consent is recorded with the page version&apos;s words, never the text on the Klaviyo profile. Nothing is sent, no call task is opened, nobody is enrolled. Running it again writes nothing twice.</p>
            <div className="flex gap-4 text-sm">
              {['klaviyo', 'zoom', 'meta'].map((s) => (
                <label key={s} className="flex items-center gap-1">
                  <input type="checkbox" checked={bSources.includes(s)} onChange={(e) => { setBPrev(null); setBDone(null); setBSources(e.target.checked ? [...bSources, s] : bSources.filter((x) => x !== s)) }} /> {s}
                </label>
              ))}
            </div>
            {bSources.includes('klaviyo') && <FilePick name={bName} onPick={bChoose} />}
            <PreviewButton busy={busy === 'b-dry'} disabled={!orgId || !!busy || !bSources.length || (bSources.includes('klaviyo') && !bCsv)} onClick={() => bRun(false)} label="Dry run (saves nothing)" />
          </div>
          {bPrev && (
            <div className="bg-white border rounded-lg p-4 space-y-4">
              <h2 className="font-semibold text-gray-900">Dry run (counts only, nothing written)</h2>
              {bPrev.results.map((x: any) => (
                <div key={x.source} className="space-y-1">
                  <div className="text-sm font-semibold text-gray-800">{x.source}</div>
                  {x.problem && <div className="text-sm text-red-700">{x.problem}</div>}
                  <Blocked routes={x.blockedBy} />
                  <Tiles items={[['Read', x.read], ['Staff tests left out', x.staffTests], ['New contacts', x.newContacts], ['Matched contacts', x.matched], ['Registrations to write', x.registrations], ['Already recorded', x.alreadyRecorded], ['Records to fill', x.toFill ?? 0]]} />
                </div>
              ))}
              <WriteButton busy={busy === 'b-run'} disabled={!bCanRun || !!busy} onClick={() => bRun(true)} label={writeLabel('Run backfill')} />
            </div>
          )}
          {bDone?.results && (
            <div className="bg-white border rounded-lg p-4 space-y-2 text-sm">
              <h2 className="font-semibold text-gray-900 flex items-center gap-2"><CheckCircle2 className="w-4 h-4 text-green-600" /> Backfill finished, run id {bDone.run_id}</h2>
              {bDone.results.map((x: any) => (
                <div key={x.source}>{x.source}: {x.wrote ? `contacts created ${x.wrote.contacts}, first touches ${x.wrote.attribution}, registrations ${x.wrote.registrations}, records filled ${x.wrote.filled ?? 0}, tags ${x.wrote.tags}, consent grants ${x.wrote.consent}, cards ${x.wrote.cards}, errors ${x.wrote.errors}` : `not written (${x.problem ?? (x.blockedBy?.length ? 'a route listens' : 'nothing to do')})`}</div>
              ))}
              <div className="text-xs text-gray-500">Keep the run id: the rollback removes exactly what this run added, by that id.</div>
            </div>
          )}
        </>
      )}

      {tab === 'attendance' && (
        <>
          {aPrev && as && (
            <div className="bg-white border rounded-lg p-4">
              <Tiles items={[
                ['Participants', as.people], ['Matched', as.people - as.unmatched], ['Suggested', Object.keys(aPrev.suggestions ?? {}).length],
                ['Unmatched', as.unmatched], ['Eligible', aElig?.eligible?.length ?? aPrev.eligible_now ?? 0],
              ]} />
            </div>
          )}
          <div className="bg-white border rounded-lg p-4 space-y-3">
            <h2 className="font-semibold text-gray-900">1. Run participant import</h2>
            <p className="text-sm text-gray-600">After the meeting ends: Zoom makes the participant report only once the meeting is over (before that it answers 404), so run this after the meeting ends. It marks who attended (10 minutes or more), who stayed to the end and who is giveaway eligible. Unmatched people are listed, never guessed and never created.</p>
            <div className="flex gap-4 text-sm">
              <label className="flex items-center gap-2"><input type="radio" checked={aSource === 'zoom'} onChange={() => { setASource('zoom'); setAPrev(null); setADone(null) }} /> Pull from Zoom</label>
              <label className="flex items-center gap-2"><input type="radio" checked={aSource === 'csv'} onChange={() => { setASource('csv'); setAPrev(null); setADone(null) }} /> Upload the Zoom participant CSV</label>
            </div>
            {aSource === 'csv' && <FilePick name={aName} onPick={aChoose} />}
            {env?.kind === 'nonprod' && (
              <label className="block text-xs text-gray-600">Test on a past meeting (nonprod only, optional): meeting id
                <input value={aMeeting} onChange={(e) => { setAMeeting(e.target.value.replace(/\D/g, '')); setAPrev(null); setADone(null) }} className="ml-2 border rounded px-2 py-1 text-xs w-40" placeholder="hub_cyy.meeting_id" />
              </label>
            )}
            <PreviewButton busy={busy === 'a-preview'} disabled={!orgId || !!busy || (aSource === 'csv' && !aCsv)} onClick={() => aRun(false)} />
          </div>
          {aPrev && (
            <div className="bg-white border rounded-lg p-4 space-y-4">
              <h2 className="font-semibold text-gray-900">Preview (meeting {aPrev.meeting_id})</h2>
              {aPrev.problem_text && <div className="text-sm text-red-700">{aPrev.problem_text}</div>}
              {aPrev.warnings?.includes('no_klaviyo_rows') && <div className="text-sm text-red-700">No Klaviyo rows are in the Hub yet. Run the Klaviyo list import first, or more people will be unmatched.</div>}
              {aPrev.warnings?.includes('no_registrant_ids') && <div className="text-sm text-red-700">No Zoom registrant ids are in the Hub yet. Run the Zoom registrant sync first, or more people will be unmatched.</div>}
              {aPrev.warnings?.includes('no_leave_times') && <div className="text-sm text-red-700">The report has no leave times, so minutes are counted to the latest join only. Use a report taken after the meeting ended.</div>}
              {aPrev.headers?.unrecognised?.length > 0 && <div className="text-sm text-gray-700">Columns not recognised (ignored): {aPrev.headers.unrecognised.join(', ')}</div>}
              <Blocked routes={aPrev.blocked_by} />
              <SalesLine s={aPrev.sales} />
              <CallTasksLine c={aPrev.call_tasks} />
              {aPrev.notetakers?.length > 0 && <div className="text-sm text-gray-700">Notetakers left out: {aPrev.notetakers.length} ({aPrev.notetakers.join(', ')}). They are not people, so they are in no count, not attended and not eligible.</div>}
              {aPrev.report_end && <div className="text-xs text-gray-500">Report end (open joins close here): {new Date(aPrev.report_end).toLocaleString()}. Drawing time: {aPrev.drawing_time ? new Date(aPrev.drawing_time).toLocaleString() : 'not set'}.</div>}
              {as && (
                <Tiles items={[
                  ['Participants read', as.participantsRead], ['People', as.people], ['By email', as.matchedByEmail], ['By registrant', as.matchedByRegistrant],
                  ['By name', as.matchedByName], ['Confirmed by staff', as.matchedByConfirmed ?? 0], ['Unmatched', as.unmatched], ['Attended', as.attended],
                  ['Stayed to end', as.stayedToEnd], ['Giveaway eligible', as.eligible], ['Rows upgraded', as.upgrades], ['Already done', as.alreadyDone],
                  ['To Sales New Lead', as.salesToPlace ?? 0], ['Notetakers left out', as.notetakers ?? 0],
                ]} />
              )}
              {as && as.attended > 0 && as.alreadyDone === as.attended && <div className="text-sm text-gray-700">Every attendee is already recorded. Writing again would write nothing.</div>}
              <WriteButton busy={busy === 'a-write'} disabled={!aCanWrite || !!busy} onClick={() => aRun(true)} label={writeLabel('Write attendance')} />
              {aDone?.result && (
                <div className="space-y-1 text-sm border-t pt-3">
                  <div className="font-semibold text-gray-900 flex items-center gap-2"><CheckCircle2 className="w-4 h-4 text-green-600" /> Attendance written</div>
                  <div>Attended rows {aDone.result.attendedRows}, upgraded {aDone.result.upgraded}, giveaway tags {aDone.result.tagsAdded}, cards moved {aDone.result.cardsMoved}, already recorded {aDone.result.alreadyRecorded}, unchanged {aDone.result.unchanged}.</div>
                  <div>Placed in Sales at New Lead: {aDone.result.salesPlaced ?? 0}.</div>
                  <CallTasksDone c={aDone.call_tasks} />
                  {aDone.result.errors.length > 0 && <div className="text-red-700">Errors (run it again to retry): {aDone.result.errors.map((e: any) => `${e.step} (${e.code})`).join(', ')}</div>}
                </div>
              )}
            </div>
          )}
          {aPrev && (
            <div className="bg-white border rounded-lg p-4 space-y-2">
              <h2 className="font-semibold text-gray-900">2. Paste Zoom chat (optional)</h2>
              <p className="text-sm text-gray-600">Optional. Paste the text of Zoom&apos;s Save chat file: an email someone typed in the chat helps match their Zoom name. Typing an email is not a condition of the giveaway: the entry is presence at about 12:50 PM ET. The text is used for this preview only, never saved.</p>
              <textarea value={aChat} onChange={(e) => setAChat(e.target.value)} rows={4} className="w-full border rounded p-2 text-xs font-mono" placeholder="12:41:07 From Ann L to Everyone: ann@example.com" />
              <PreviewButton busy={busy === 'a-preview'} disabled={!orgId || !!busy || !aChat.trim()} onClick={() => aRun(false)} label="Use the chat for suggestions" />
            </div>
          )}
          {aPrev && (
            <div className="bg-white border rounded-lg p-4 space-y-3">
              <h2 className="font-semibold text-gray-900">3. Review suggestions</h2>
              <p className="text-sm text-gray-600">Nothing is matched automatically. For each unmatched person, Confirm a suggestion, pick a candidate, or search for the registrant by name or email. Confirm writes what a matched person gets; Undo removes exactly that.</p>
              {aNote && <div className="text-sm text-green-800">{aNote}</div>}
              {!(aPrev.unmatched?.length) && <div className="text-sm text-gray-700">Nobody is unmatched.</div>}
              {aPrev.unmatched?.length > 0 && (
                <div className="flex items-center gap-2">
                  <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Unmatched ({aPrev.unmatched.length})</div>
                  <button onClick={downloadUnmatched} className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded border bg-gray-50 hover:bg-gray-100"><Download className="w-3 h-3" /> Download list</button>
                </div>
              )}
              <div className="space-y-2 max-h-[32rem] overflow-auto">
                {(aPrev.unmatched ?? []).slice(0, 300).map((u: any) => {
                  const sgs = (aPrev.suggestions?.[u.key] ?? []) as any[]
                  const pick = aPick[u.key] ?? (() => { const pre = sgs.find((g) => g.preselect); return pre ? { id: pre.preselect, rule: pre.rule } : null })()
                  return (
                    <div key={u.key} className="border rounded p-2 text-sm space-y-1">
                      <div className="font-medium text-gray-900">{u.name || '(no name)'} {u.email ? <span className="text-gray-500">&lt;{u.email}&gt;</span> : null} <span className="text-xs text-gray-500">{u.minutes} min</span></div>
                      {sgs.map((g) => (
                        <div key={g.rule} className="pl-2">
                          <div className="text-xs text-gray-500">Suggested by {g.rule}{g.candidates.length > 1 ? ' (more than one fits: pick one)' : ''}</div>
                          {g.candidates.map((c: any) => (
                            <label key={c.id} className="flex items-center gap-2 text-sm">
                              <input type="radio" name={`pick-${u.key}`} checked={pick?.id === c.id} onChange={() => setAPick({ ...aPick, [u.key]: { id: c.id, rule: g.rule } })} />
                              {c.name || '(no name)'} {c.email ? <span className="text-gray-500">&lt;{c.email}&gt;</span> : null}
                            </label>
                          ))}
                        </div>
                      ))}
                      <div className="pl-2 flex flex-wrap items-center gap-2">
                        <input value={aFind[u.key] ?? ''} onChange={(e) => setAFind({ ...aFind, [u.key]: e.target.value })} placeholder="Search a registrant by name or email" className="border rounded px-2 py-1 text-xs w-64" />
                        {found(u.key).map((r: any) => (
                          <label key={r.id} className="flex items-center gap-1 text-xs">
                            <input type="radio" name={`pick-${u.key}`} checked={pick?.id === r.id} onChange={() => setAPick({ ...aPick, [u.key]: { id: r.id, rule: ruleOfPick(u.key, r.id) } })} />
                            {r.name || '(no name)'} {r.email ? `<${r.email}>` : ''}
                          </label>
                        ))}
                      </div>
                      <div className="pl-2">
                        <WriteButton busy={busy === `a-confirm-${u.key}`} disabled={!pick || !!busy || !canWriteEnv} onClick={() => pick && aConfirm(u.key, pick)} label={writeLabel('Confirm')} />
                      </div>
                    </div>
                  )
                })}
              </div>
              {aPrev.confirmed?.length > 0 && (
                <div className="space-y-1">
                  <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Confirmed by staff ({aPrev.confirmed.length})</div>
                  {aPrev.confirmed.map((c: any) => (
                    <div key={`${c.key}-${c.contact_id}`} className="flex items-center gap-2 text-sm">
                      <span>{c.name || '(no name)'}</span><span className="text-xs text-gray-500">{c.rule}</span>
                      <button onClick={() => aUndo(c.key, c.contact_id)} disabled={!!busy || !canWriteEnv} className="text-xs px-2 py-0.5 rounded border bg-gray-50 hover:bg-gray-100 disabled:opacity-40">Undo</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          <div className="bg-white border rounded-lg p-4 space-y-2">
            <h2 className="font-semibold text-gray-900">4. Eligible list (download)</h2>
            <p className="text-sm text-gray-600">Everyone present at about 12:50 PM ET who attended, leaving out staff, test addresses, contractors and their families. A list only: it picks nobody.</p>
            <div className="flex items-center gap-2">
              <button onClick={aEligible} disabled={!orgId || !!busy} className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded border bg-gray-50 hover:bg-gray-100 disabled:opacity-40">{busy === 'a-eligible' ? <Loader2 className="w-3 h-3 animate-spin" /> : null} Refresh the list</button>
              <button onClick={downloadEligible} disabled={!aElig?.eligible?.length} className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded border bg-gray-50 hover:bg-gray-100 disabled:opacity-40"><Download className="w-3 h-3" /> Download eligible list</button>
              {aElig && <span className="text-xs text-gray-500">{aElig.eligible?.length ?? 0} giveaway eligible.</span>}
            </div>
            {aElig?.left_out && <div className="text-xs text-gray-600">Left out: staff or test addresses {aElig.left_out.staff_or_test}; contractors and family (hub_cyy.giveaway_excluded_emails) {aElig.left_out.giveaway_excluded}.</div>}
          </div>
        </>
      )}
    </div>
  )
}
