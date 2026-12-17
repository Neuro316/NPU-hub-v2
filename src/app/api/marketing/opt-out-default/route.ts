// POST /api/marketing/opt-out-default   (staff)
// { contact_ids: string[], source: 'manual_create' | 'csv_import' }
// A contact staff just created by hand or by CSV import gets its email marketing grant on the opt-out basis, unless the
// person opted out (src/lib/marketing/opt-out-default.ts, Shane's ruling Dec 16 2026). The browser inserts the contact
// itself; this records the ledger row, which only the service role may write. Contacts outside the caller's orgs are skipped.
import { NextResponse } from 'next/server'
import { withStaff } from '@/lib/api-guard'
import { recordOptOutDefaultEmail } from '@/lib/marketing/opt-out-default'

export const dynamic = 'force-dynamic'
const SOURCES = new Set(['manual_create', 'csv_import'])

export const POST = withStaff(async (req, ctx) => {
  const b = await req.json().catch(() => ({}))
  const ids: string[] = Array.isArray(b?.contact_ids) ? b.contact_ids.filter((x: unknown) => typeof x === 'string').slice(0, 5000) : []
  if (!ids.length || !SOURCES.has(b?.source)) return NextResponse.json({ error: 'contact_ids and a valid source are required.' }, { status: 400 })
  const tally: Record<string, number> = {}
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await ctx.db.from('contacts').select('id, org_id').in('id', ids.slice(i, i + 200))
    for (const c of (data ?? []) as any[]) {
      if (!ctx.orgIds.includes(c.org_id)) continue
      const r = await recordOptOutDefaultEmail(ctx.db, c.id, b.source)
      tally[r] = (tally[r] ?? 0) + 1
    }
  }
  return NextResponse.json({ ok: true, results: tally })
})
