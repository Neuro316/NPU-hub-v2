// src/app/api/ads/registrations/route.ts
// The contact card's "Signed up more than once" note (inbox 016). STAFF ONLY (withStaff), pinned to the contact's org.
//
// GET ?contact_id=   { signups: [{ at, source, label, hook, credited }] }, empty unless the contact has two or more
//                    registration records (src/lib/ads/registrations.ts signupsOf)
//
// Read only: it changes no credit, first-touch row, stage or count. The answer names no email, phone, source id or
// consent text, and nothing here is logged. Never linked from a participant-facing path
// (scripts/ads/ingest-tamper.cjs other-signups-shown-to-participant).
import { NextRequest, NextResponse } from 'next/server'
import { withStaff, requireOrg } from '@/lib/api-guard'
import { signupsOf, REGISTRATION_EVENT, REGISTRATION_SOURCES, type RegistrationRow } from '@/lib/ads/registrations'

export const dynamic = 'force-dynamic'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const GET = withStaff(async (req: NextRequest, ctx) => {
  const contactId = req.nextUrl.searchParams.get('contact_id')
  if (!contactId || !UUID.test(contactId)) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
  const { data: contact } = await ctx.db.from('contacts').select('id, org_id').eq('id', contactId).maybeSingle()
  if (!contact) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
  const orgId = requireOrg(ctx, contact.org_id)
  if (orgId instanceof Response) return orgId
  const { data, error } = await ctx.db.from('ad_events').select('contact_id, event, source, at, external_id, metadata')
    .eq('contact_id', contactId).eq('org_id', orgId).eq('event', REGISTRATION_EVENT).in('source', [...REGISTRATION_SOURCES])
    .order('at').limit(50)
  if (error) return NextResponse.json({ error: 'The sign-ups could not be loaded.' }, { status: 500 })
  return NextResponse.json({ signups: signupsOf((data ?? []) as RegistrationRow[], contactId) })
})
