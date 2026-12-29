// GET /api/resources/signature?mailbox_id=   the sending mailbox's Gmail signature, for Send resources to prefill
//
// The caller must be able to see the mailbox (canSee: loadVisible), the same rule as sending from it. The read is
// readSignature in src/lib/mail/signature.ts (shared with Compose Email, inbox 033). Returns { html, reason }: the
// signature HTML and why it is absent. Never the mailbox's token or anything else about the connection.
import { NextRequest, NextResponse } from 'next/server'
import { withStaff, forbidden } from '@/lib/api-guard'
import { loadVisible } from '@/lib/mail/google'
import { readSignature } from '@/lib/mail/signature'
import { ONLY_SUPERADMIN, isUuid } from '@/lib/resources/common'

export const dynamic = 'force-dynamic'

export const GET = withStaff(async (req: NextRequest, ctx) => {
  if (!ctx.isSuperadmin) return forbidden(ONLY_SUPERADMIN)
  const id = req.nextUrl.searchParams.get('mailbox_id')
  if (!isUuid(id)) return NextResponse.json({ html: null, reason: 'no_connection' })
  const row = await loadVisible(ctx, id)
  if (!row) return forbidden('That mailbox is not one you can send from.')
  return NextResponse.json(await readSignature(ctx.db, row.org_id, row.email_address))
})
