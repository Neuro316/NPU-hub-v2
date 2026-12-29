'use client'

// Resources page › Saved emails (inbox 019): a named subject and body for Send resources, the link {link} stands
// for, and other resources to tick. {first_name} is the contact's first name ("there" when blank). Superadmins add,
// edit and retire them; retire keeps the row and takes it out of the Send resources dropdown. Stored in org_settings
// hub_saved_emails through /api/resources/saved-emails.
import { useCallback, useEffect, useState } from 'react'
import { Plus, Save, Archive, RotateCcw, Loader2 } from 'lucide-react'

interface Item { id: string; name: string; subject: string; body: string; link_resource_id: string | null; resource_ids: string[]; archived_at: string | null }
interface Res { id: string; name: string; is_link: boolean }
const field = 'px-2 py-1.5 text-[11px] border border-gray-100 rounded-lg bg-white'
const BLANK = { name: '', subject: '', body: '', link_resource_id: null as string | null, resource_ids: [] as string[] }

export function SavedEmails({ orgId }: { orgId: string }) {
  const [items, setItems] = useState<Item[]>([])
  const [res, setRes] = useState<Res[]>([])
  const [form, setForm] = useState(BLANK)
  const [edits, setEdits] = useState<Record<string, Partial<Item>>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [showRetired, setShowRetired] = useState(false)

  const load = useCallback(async () => {
    const r = await fetch(`/api/resources/saved-emails?org_id=${encodeURIComponent(orgId)}`, { cache: 'no-store' })
    const d = await r.json().catch(() => ({}))
    if (r.ok) { setItems(d.items ?? []); setRes(d.resources ?? []) } else setMsg({ ok: false, text: d.error || 'Saved emails could not be loaded.' })
  }, [orgId])
  useEffect(() => { load() }, [load])

  const send = async (method: 'POST' | 'PATCH', body: Record<string, unknown>, id: string, ok: string) => {
    setBusy(id); setMsg(null)
    try {
      const r = await fetch('/api/resources/saved-emails', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ org_id: orgId, ...body }) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) { setMsg({ ok: false, text: d.error || 'That did not work.' }); return false }
      setMsg({ ok: true, text: ok }); await load(); return true
    } finally { setBusy(null) }
  }
  const links = res.filter(r => r.is_link)
  const view = (it: Item) => ({ ...it, ...(edits[it.id] ?? {}) })
  const tickRow = (cur: string[], id: string, on: boolean) => (on ? Array.from(new Set([...cur, id])) : cur.filter(x => x !== id))

  // a plain function called in place (not a component), so typing never remounts the inputs
  const editor = (v: typeof BLANK, set: (p: Partial<typeof BLANK>) => void) => (
    <div className="space-y-2">
      <div className="grid sm:grid-cols-2 gap-2">
        <input value={v.name} onChange={e => set({ name: e.target.value })} placeholder="Name (shown in the dropdown)" maxLength={120} className={field} />
        <input value={v.subject} onChange={e => set({ subject: e.target.value })} placeholder="Subject" maxLength={250} className={field} />
      </div>
      <textarea value={v.body} onChange={e => set({ body: e.target.value })} rows={8} maxLength={5000} placeholder="Body. Use {first_name} and {link}." className={`${field} w-full`} />
      <label className="flex items-center gap-2 text-[11px] text-gray-500">
        <span className="flex-shrink-0">{'{link}'} is</span>
        <select value={v.link_resource_id ?? ''} onChange={e => set({ link_resource_id: e.target.value || null })} className={`${field} flex-1 min-w-0`}>
          <option value="">No link</option>
          {links.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
      </label>
      <details className="text-[11px] text-gray-500">
        <summary className="cursor-pointer">Also tick these resources ({v.resource_ids.length})</summary>
        <div className="pt-1 space-y-0.5 max-h-40 overflow-y-auto">
          {res.filter(r => r.id !== v.link_resource_id).map(r => (
            <label key={r.id} className="flex items-center gap-2">
              <input type="checkbox" className="rounded border-gray-300" checked={v.resource_ids.includes(r.id)} onChange={e => set({ resource_ids: tickRow(v.resource_ids, r.id, e.target.checked) })} />
              {r.name}
            </label>
          ))}
        </div>
      </details>
    </div>
  )

  const active = items.filter(i => !i.archived_at), retired = items.filter(i => i.archived_at)
  return (
    <div className="space-y-2" data-help-section="saved-emails">
      <h2 className="text-xs font-bold text-np-dark pt-1">Saved emails</h2>
      <p className="text-[11px] text-gray-400">Pick one in Send resources to fill the subject, the body and the ticked resources. {'{first_name}'} becomes the contact&apos;s first name; {'{link}'} becomes the tracked link for that contact. Anyone sending can still edit everything.</p>
      {msg && <p className={`text-[11px] ${msg.ok ? 'text-green-700' : 'text-red-600'}`}>{msg.text}</p>}

      {active.map(it => {
        const v = view(it)
        return (
          <div key={it.id} className="p-4 rounded-xl border border-gray-100 bg-white space-y-2">
            {editor(v, p => setEdits(e => ({ ...e, [it.id]: { ...(e[it.id] ?? {}), ...p } })))}
            <div className="flex items-center gap-2">
              <div className="flex-1" />
              {edits[it.id] && (
                <button disabled={busy === it.id} onClick={async () => { if (await send('PATCH', { id: it.id, ...edits[it.id] }, it.id, `${v.name} saved.`)) setEdits(e => { const n = { ...e }; delete n[it.id]; return n }) }}
                  className="flex items-center gap-1 px-2.5 py-1 text-[10px] font-medium bg-np-blue text-white rounded-lg disabled:opacity-40">
                  {busy === it.id ? <Loader2 size={10} className="animate-spin" /> : <Save size={10} />} Save
                </button>
              )}
              <button disabled={busy === it.id} onClick={() => send('PATCH', { id: it.id, archived: true }, it.id, `${it.name} retired.`)}
                className="flex items-center gap-1 px-2.5 py-1 text-[10px] font-medium text-gray-500 border border-gray-100 rounded-lg hover:bg-gray-50 disabled:opacity-40">
                <Archive size={10} /> Retire
              </button>
            </div>
          </div>
        )
      })}

      <div className="p-4 rounded-xl border border-gray-100 bg-white space-y-2">
        <h3 className="text-xs font-bold text-np-dark">Add a saved email</h3>
        {editor(form, p => setForm(f => ({ ...f, ...p })))}
        <div className="flex">
          <div className="flex-1" />
          <button disabled={busy === 'add' || !form.name.trim() || !form.subject.trim() || !form.body.trim()}
            onClick={async () => { if (await send('POST', form, 'add', `${form.name.trim()} added.`)) setForm(BLANK) }}
            className="flex items-center gap-1 px-2.5 py-1 text-[10px] font-medium bg-np-blue text-white rounded-lg disabled:opacity-40">
            {busy === 'add' ? <Loader2 size={10} className="animate-spin" /> : <Plus size={10} />} Add
          </button>
        </div>
      </div>

      {retired.length > 0 && (
        <div>
          <button onClick={() => setShowRetired(v => !v)} className="text-[11px] text-gray-400 hover:text-np-dark">{showRetired ? 'Hide retired saved emails' : 'Show retired saved emails'}</button>
          {showRetired && retired.map(it => (
            <div key={it.id} className="mt-1.5 px-3 py-2 rounded-lg border border-gray-100 flex items-center gap-3 text-[11px] text-gray-500">
              <span className="flex-1 min-w-0 truncate">{it.name}</span>
              <button disabled={busy === it.id} onClick={() => send('PATCH', { id: it.id, archived: false }, it.id, `${it.name} restored.`)}
                className="flex items-center gap-1 px-2.5 py-1 text-[10px] font-medium text-gray-500 border border-gray-100 rounded-lg hover:bg-gray-50 disabled:opacity-40">
                <RotateCcw size={10} /> Restore
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
