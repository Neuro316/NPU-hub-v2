// /api/marketing/broadcasts   (staff to read, org admin to create)
// GET  ?org_id=: every broadcast of the organization with its audience size, the smart lists to choose from, and
//      whether the gate is in dry-run mode (gate_live_sends off).
// POST { org_id, name, kind, smart_list_id, exclude_smart_list_id?, subject, body, batch_size? }: a new draft and
//      its backing one-step campaign (src/lib/campaigns/broadcasts/backing.ts).
import { NextResponse } from 'next/server'
import { withStaff, requireOrg, isOrgAdmin, forbidden, bad } from '@/lib/api-guard'
import { getFlags } from '@/lib/marketing/flags'
import { createBroadcast } from '@/lib/campaigns/broadcasts/backing'

export const dynamic = 'force-dynamic'

export const GET = withStaff(async (req, ctx) => {
  const org = requireOrg(ctx, new URL(req.url).searchParams.get('org_id'))
  if (typeof org !== 'string') return org
  const db = ctx.db
  const [{ data: rows, error }, { data: lists, error: lErr }, flags] = await Promise.all([
    db.from('hub_broadcasts').select('id, name, kind, status, smart_list_id, sent_count, complained, complaint_threshold, paused_at, updated_at')
      .eq('org_id', org).order('created_at', { ascending: false }),
    db.from('smart_lists').select('id, name').eq('org_id', org).is('archived_at', null).order('name'),
    getFlags(db, org),
  ])
  if (error || lErr) return NextResponse.json({ error: 'The broadcasts could not be loaded. Try again in a moment.' }, { status: 500 })
  const ids = (rows ?? []).map((r: any) => r.id)
  const audience: Record<string, number> = {}
  if (ids.length) {
    const counts = await Promise.all(ids.map((id: string) =>
      db.from('hub_broadcast_sends').select('id', { count: 'exact', head: true }).eq('broadcast_id', id)))
    ids.forEach((id: string, i: number) => { audience[id] = counts[i].count ?? 0 })
  }
  return NextResponse.json({
    broadcasts: (rows ?? []).map((r: any) => ({ ...r, audience: audience[r.id] ?? 0 })),
    lists: lists ?? [],
    gate_dry_run: !flags.gate_live_sends,
    can_edit: isOrgAdmin(ctx, org),
  })
})

export const POST = withStaff(async (req, ctx) => {
  const b = await req.json().catch(() => ({}))
  const org = requireOrg(ctx, b?.org_id)
  if (typeof org !== 'string') return org
  if (!isOrgAdmin(ctx, org)) return forbidden('Only an admin of this organization can make a broadcast.')
  const r = await createBroadcast(ctx.db, org, ctx.userId, b)
  if (!r.ok) return r.status ? NextResponse.json({ error: r.message }, { status: r.status }) : bad(r.message)
  return NextResponse.json({ id: r.id })
})
