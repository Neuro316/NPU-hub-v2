// GET   /api/resources/saved-emails?org_id=   every saved email (retired too) and the resources one can use
// POST  /api/resources/saved-emails {org_id, name, subject, body, link_resource_id?, resource_ids?}   adds one
// PATCH /api/resources/saved-emails {org_id, id, name?, subject?, body?, link_resource_id?, resource_ids?, archived?}
//                                             edits one; archived: true retires it, false restores it. Never deleted.
//
// Saved emails for Send resources (inbox 019): stored in org_settings hub_saved_emails (no migration), read and
// written here with the service role. Platform superadmin and a member of the org, like the rest of the Resource
// Library. The link resource must be an active link resource of the org; other resources active ones of the org.
import { NextRequest, NextResponse } from 'next/server'
import { withStaff, requireOrg, forbidden, bad, type StaffContext } from '@/lib/api-guard'
import { ONLY_SUPERADMIN, isUuid } from '@/lib/resources/common'
import { cleanSavedEmail, readSavedEmails, MAX_SAVED, SAVED_EMAILS_KEY, type SavedEmail } from '@/lib/resources/saved-emails'
import type { SupabaseClient } from '@supabase/supabase-js'

export const dynamic = 'force-dynamic'

async function writeSavedEmails(db: SupabaseClient, orgId: string, items: SavedEmail[]): Promise<boolean> {
  const { error } = await db.from('org_settings').upsert(
    { org_id: orgId, setting_key: SAVED_EMAILS_KEY, setting_value: { items } }, { onConflict: 'org_id,setting_key' })
  if (error) console.error(`[saved-emails] write failed: ${error.code ?? 'unknown'}`)
  return !error
}

async function gate(ctx: StaffContext, orgId: unknown): Promise<string | Response> {
  if (!ctx.isSuperadmin) return forbidden(ONLY_SUPERADMIN)
  return requireOrg(ctx, orgId)
}

/** Every id must be an active resource of the org; the link one must be a link. Null when fine, else the message. */
async function checkResources(ctx: StaffContext, orgId: string, link: string | null, ids: string[]): Promise<string | null> {
  const all = Array.from(new Set([...(link ? [link] : []), ...ids]))
  if (!all.length) return null
  const { data, error } = await ctx.db.from('hub_resources').select('id, url').eq('org_id', orgId).is('archived_at', null).in('id', all)
  if (error) return 'Resources could not be checked. Try again.'
  const found = new Map((data ?? []).map((r: any) => [r.id as string, r.url as string | null]))
  if (all.some(id => !found.has(id))) return 'One of the chosen resources is retired or was not found.'
  if (link && !found.get(link)) return 'The link has to be a link resource, not a file.'
  return null
}

export const GET = withStaff(async (req: NextRequest, ctx) => {
  const orgId = await gate(ctx, req.nextUrl.searchParams.get('org_id'))
  if (typeof orgId !== 'string') return orgId
  const [items, res] = await Promise.all([
    readSavedEmails(ctx.db, orgId).catch(() => null),
    ctx.db.from('hub_resources').select('id, name, url').eq('org_id', orgId).is('archived_at', null).order('sort_order').order('created_at'),
  ])
  if (!items || res.error) return NextResponse.json({ error: 'Saved emails could not be loaded.' }, { status: 500 })
  return NextResponse.json({ items, resources: (res.data ?? []).map((r: any) => ({ id: r.id, name: r.name, is_link: !!r.url })) })
})

export const POST = withStaff(async (req: NextRequest, ctx) => {
  const body = await req.json().catch(() => ({} as any))
  const orgId = await gate(ctx, body?.org_id)
  if (typeof orgId !== 'string') return orgId
  const c = cleanSavedEmail(body)
  if (!c.ok) return bad(c.error)
  const bad2 = await checkResources(ctx, orgId, c.value.link_resource_id, c.value.resource_ids)
  if (bad2) return bad(bad2)
  const items = await readSavedEmails(ctx.db, orgId).catch(() => null)
  if (!items) return NextResponse.json({ error: 'Saved emails could not be loaded.' }, { status: 500 })
  if (items.length >= MAX_SAVED) return bad(`At most ${MAX_SAVED} saved emails. Retire one first.`)
  const row: SavedEmail = { id: crypto.randomUUID(), ...c.value, archived_at: null }
  if (!(await writeSavedEmails(ctx.db, orgId, [...items, row]))) return NextResponse.json({ error: 'The saved email could not be saved. Try again.' }, { status: 500 })
  return NextResponse.json({ ok: true, item: row })
})

export const PATCH = withStaff(async (req: NextRequest, ctx) => {
  const body = await req.json().catch(() => ({} as any))
  const orgId = await gate(ctx, body?.org_id)
  if (typeof orgId !== 'string') return orgId
  if (!isUuid(body?.id)) return bad('Choose a saved email.')
  const items = await readSavedEmails(ctx.db, orgId).catch(() => null)
  if (!items) return NextResponse.json({ error: 'Saved emails could not be loaded.' }, { status: 500 })
  const cur = items.find(s => s.id === body.id)
  if (!cur) return NextResponse.json({ error: 'That saved email was not found.' }, { status: 404 })
  const merged = { name: cur.name, subject: cur.subject, body: cur.body, link_resource_id: cur.link_resource_id, resource_ids: cur.resource_ids }
  for (const k of ['name', 'subject', 'body', 'link_resource_id', 'resource_ids'] as const) if (k in body) (merged as any)[k] = body[k]
  const c = cleanSavedEmail(merged)
  if (!c.ok) return bad(c.error)
  // a retired email may keep a link that was retired since; only an active one must pass the check
  const archivedAt = typeof body.archived === 'boolean' ? (body.archived ? new Date().toISOString() : null) : cur.archived_at
  if (!archivedAt) {
    const bad2 = await checkResources(ctx, orgId, c.value.link_resource_id, c.value.resource_ids)
    if (bad2) return bad(bad2)
  }
  const next = items.map(s => (s.id === cur.id ? { ...s, ...c.value, archived_at: archivedAt } : s))
  if (!(await writeSavedEmails(ctx.db, orgId, next))) return NextResponse.json({ error: 'The saved email could not be saved. Try again.' }, { status: 500 })
  return NextResponse.json({ ok: true })
})
