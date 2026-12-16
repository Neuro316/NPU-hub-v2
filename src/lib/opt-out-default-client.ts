// Browser: ask the server to record the opt-out-basis email grant for contacts staff just created
// (POST /api/marketing/opt-out-default). Never throws: a failure is logged and the create is unaffected.
export async function recordOptOutDefault(contactIds: string[], source: 'manual_create' | 'csv_import'): Promise<void> {
  if (!contactIds.length) return
  try {
    const r = await fetch('/api/marketing/opt-out-default', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contact_ids: contactIds, source }),
    })
    if (!r.ok) console.warn(`[opt-out-default] ${r.status}`)
  } catch (e) { console.warn('[opt-out-default] skipped:', (e as Error).message) }
}
