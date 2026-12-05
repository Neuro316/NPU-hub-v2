// GET /api/touchpoints/text-draft?contact_id=<uuid>
// The contact's pending drafted text follow-up, for the Conversations reply box (hub-ops inbox 004 step 2). Staff of
// the contact's org (withStaff). Read only: sending stays with /api/sms/send, which closes the draft as sent.
import { NextRequest, NextResponse } from 'next/server'
import { withStaff } from '@/lib/api-guard'
import { pendingTextDraft } from '@/lib/touchpoints/text-state'

export const dynamic = 'force-dynamic'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const GET = withStaff(async (req: NextRequest, ctx) => {
  const id = req.nextUrl.searchParams.get('contact_id') ?? ''
  if (!UUID.test(id)) return NextResponse.json({ draft: null }, { headers: { 'Cache-Control': 'no-store' } })
  const d = await pendingTextDraft(ctx.db, ctx.orgIds, id).catch(() => null)
  return NextResponse.json({ draft: d ? { id: d.id, text: d.text } : null }, { headers: { 'Cache-Control': 'no-store' } })
})
