'use client'

// Choose Your Year Dec 15: import the Klaviyo list (Ry8nWX) into the Hub. Staff only (POST /api/intake/klaviyo).
// Step one previews and writes nothing; step two writes after a click. Running the same file again writes nothing.
// Nothing here sends or enrolls: no email, no text, no campaign.
import { useState } from 'react'
import { Upload, Loader2, CheckCircle2, AlertTriangle, FileSpreadsheet } from 'lucide-react'
import { useWorkspace } from '@/lib/workspace-context'

interface Summary {
  rowsRead: number; newContacts: number; matchedContacts: number; skipped: Record<string, number>; hooks: Record<string, number>
  consent: { emailGrants: number; smsGrants: number; skipped: Record<string, number>; unrecognisedEmailState: number }
  attributionRows: number; leadEvents: number; cardsPlaced: number; tagsAdded: number; existingClients: number; nothingToWrite: number
}
interface Answer {
  ok?: boolean; error?: string; hash: string; problem: string | null; problem_text: string | null; blocked_by: string[]
  headers: { unrecognised: string[]; missing_required: string[]; missing_expected: string[]; has_email_state_column: boolean }
  summary: Summary; skipped: { line: number; reason: string }[]
  nothing_written?: boolean
  result?: { contactsCreated: number; attributionRows: number; tagsAdded: number; consentGrants: number; leadEvents: number; cardsPlaced: number
    alreadyRecorded: number; rowsUnchanged: number; errors: { line: number; step: string; code: string }[] }
}

const post = async (body: unknown) => {
  const res = await fetch('/api/intake/klaviyo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const data = await res.json().catch(() => ({ error: 'The server did not answer. Try again.' }))
  return { ok: res.ok, data: data as Answer }
}

const Counts = ({ title, counts }: { title: string; counts: Record<string, number> }) => {
  const keys = Object.keys(counts).sort()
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

export default function KlaviyoImportPage() {
  const { currentOrg } = useWorkspace()
  const [fileName, setFileName] = useState('')
  const [csv, setCsv] = useState('')
  const [busy, setBusy] = useState<'' | 'preview' | 'write'>('')
  const [preview, setPreview] = useState<Answer | null>(null)
  const [written, setWritten] = useState<Answer | null>(null)
  const [error, setError] = useState('')

  const choose = async (f: File | undefined) => {
    setPreview(null); setWritten(null); setError('')
    if (!f) { setCsv(''); setFileName(''); return }
    setFileName(f.name)
    setCsv(await f.text())
  }

  const run = async (mode: 'preview' | 'write') => {
    if (!currentOrg || !csv) return
    setBusy(mode); setError('')
    const { ok, data } = await post({ org_id: currentOrg.id, csv, mode, preview_hash: preview?.hash })
    setBusy('')
    if (!ok) { setError(data.error || 'Something went wrong. Try again.'); if (data.summary) (mode === 'preview' ? setPreview : setWritten)(data); return }
    if (mode === 'preview') { setPreview(data); setWritten(null) } else setWritten(data)
  }

  const s = preview?.summary
  const canWrite = !!preview && !preview.problem && !preview.blocked_by.length && !!s && s.nothingToWrite < s.newContacts + s.matchedContacts && !written

  return (
    <div className="max-w-4xl mx-auto p-6 space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-gray-900 flex items-center gap-2"><FileSpreadsheet className="w-5 h-5" /> Import the Choose Your Year list from Klaviyo</h1>
        <p className="text-sm text-gray-600 mt-1">
          Upload the CSV export of the Klaviyo list &quot;Choose Your Year Dec 15 Webinar&quot;. Preview first; nothing is saved until you click Import.
          The Hub never emails or texts these contacts for this event, and this import enrolls no one in a campaign.
        </p>
      </div>

      <div className="bg-white border rounded-lg p-4 space-y-3">
        <label className="flex items-center gap-3 cursor-pointer">
          <span className="inline-flex items-center gap-2 px-3 py-2 text-sm rounded-md border bg-gray-50 hover:bg-gray-100"><Upload className="w-4 h-4" /> Choose CSV</span>
          <span className="text-sm text-gray-700">{fileName || 'No file chosen'}</span>
          <input type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => choose(e.target.files?.[0])} />
        </label>
        <button onClick={() => run('preview')} disabled={!csv || !currentOrg || !!busy}
          className="inline-flex items-center gap-2 px-4 py-2 text-sm rounded-md bg-gray-900 text-white disabled:opacity-40">
          {busy === 'preview' && <Loader2 className="w-4 h-4 animate-spin" />} Preview (saves nothing)
        </button>
      </div>

      {error && <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-md p-3"><AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />{error}</div>}

      {preview && (
        <div className="bg-white border rounded-lg p-4 space-y-4">
          <h2 className="font-semibold text-gray-900">Preview</h2>
          {preview.problem_text && <div className="text-sm text-red-700">{preview.problem_text}</div>}
          {preview.headers.missing_required.length > 0 && <div className="text-sm text-red-700">Required column not found: {preview.headers.missing_required.join(', ')}</div>}
          {preview.headers.missing_expected.length > 0 && <div className="text-sm text-gray-700">Expected columns not found (those values are left empty): {preview.headers.missing_expected.join(', ')}</div>}
          {preview.headers.unrecognised.length > 0 && <div className="text-sm text-gray-700">Columns not recognised (ignored): {preview.headers.unrecognised.join(', ')}</div>}
          {!preview.headers.has_email_state_column && <div className="text-sm text-gray-700">No email subscription column: every row on this list counts as subscribed to email.</div>}
          {preview.blocked_by.length > 0 && (
            <div className="text-sm text-red-700">Import is blocked: these active campaign routes would enroll people from what this import writes. Turn them off first: {preview.blocked_by.join(', ')}</div>
          )}
          {s && (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
                {[
                  ['Rows read', s.rowsRead], ['New contacts', s.newContacts], ['Matched contacts', s.matchedContacts], ['Already done', s.nothingToWrite],
                  ['Attribution rows', s.attributionRows], ['Lead events', s.leadEvents], ['Cards at Registered', s.cardsPlaced], ['Existing clients', s.existingClients],
                  ['Email grants', s.consent.emailGrants], ['SMS reminder grants', s.consent.smsGrants], ['Tags to add', s.tagsAdded], ['Unrecognised email states', s.consent.unrecognisedEmailState],
                ].map(([k, v]) => (
                  <div key={String(k)} className="border rounded-md p-2"><div className="text-xs text-gray-500">{k}</div><div className="text-lg font-semibold text-gray-900">{v}</div></div>
                ))}
              </div>
              <Counts title="Hooks" counts={s.hooks} />
              <Counts title="Rows skipped" counts={s.skipped} />
              <Counts title="Consent not recorded" counts={s.consent.skipped} />
              {preview.skipped.length > 0 && <div className="text-xs text-gray-500">Skipped lines: {preview.skipped.slice(0, 50).map((k) => `${k.line} (${k.reason})`).join(', ')}{preview.skipped.length > 50 ? ' ...' : ''}</div>}
              {s.nothingToWrite === s.newContacts + s.matchedContacts && s.newContacts + s.matchedContacts > 0 && (
                <div className="text-sm text-gray-700">Every row is already in the Hub. Importing again would write nothing.</div>
              )}
            </>
          )}
          <button onClick={() => run('write')} disabled={!canWrite || !!busy}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm rounded-md bg-blue-700 text-white disabled:opacity-40">
            {busy === 'write' && <Loader2 className="w-4 h-4 animate-spin" />} Import
          </button>
        </div>
      )}

      {written?.result && (
        <div className="bg-white border rounded-lg p-4 space-y-2 text-sm">
          <h2 className="font-semibold text-gray-900 flex items-center gap-2"><CheckCircle2 className="w-4 h-4 text-green-600" /> Import finished</h2>
          {written.nothing_written
            ? <div>Nothing was written: every row was already in the Hub.</div>
            : <div>Contacts created {written.result.contactsCreated}, attribution rows {written.result.attributionRows}, tags added {written.result.tagsAdded}, consent grants {written.result.consentGrants}, lead events {written.result.leadEvents}, cards placed {written.result.cardsPlaced}, already recorded {written.result.alreadyRecorded}, rows unchanged {written.result.rowsUnchanged}.</div>}
          {written.result.errors.length > 0 && (
            <div className="text-red-700">Rows with an error (run the same file again to retry them): {written.result.errors.map((e) => `line ${e.line} ${e.step} (${e.code})`).join(', ')}</div>
          )}
        </div>
      )}
    </div>
  )
}
