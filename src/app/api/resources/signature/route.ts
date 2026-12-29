// GET /api/resources/signature?mailbox_id=   the sending mailbox's Gmail signature as editable plain text
//
// Send resources asks for it when the panel opens and whenever "Send from" changes (inbox 019). The caller must be
// able to see the mailbox (canSee: loadVisible), the same rule as sending from it. Read through the connected
// mailbox with src/lib/mail/signature.ts; { signature: null } when there is none or it could not be read, and the
// email then goes without one. The signature is never stored or logged.
import { NextRequest, NextResponse } from 'next/server'
import { withStaff, forbidden } from '@/lib/api-guard'
import { loadVisible, accessTokenFor, refreshTokenFor } from '@/lib/mail/google'
import { gmailSignature } from '@/lib/mail/signature'
import { ONLY_SUPERADMIN, isUuid } from '@/lib/resources/common'

export const dynamic = 'force-dynamic'

export const GET = withStaff(async (req: NextRequest, ctx) => {
  if (!ctx.isSuperadmin) return forbidden(ONLY_SUPERADMIN)
  const id = req.nextUrl.searchParams.get('mailbox_id')
  if (!isUuid(id)) return NextResponse.json({ signature: null })
  const row = await loadVisible(ctx, id)
  if (!row) return forbidden('That mailbox is not one you can send from.')
  if (row.status !== 'active') return NextResponse.json({ signature: null })
  try {
    const token = await accessTokenFor(await refreshTokenFor(ctx.db, row.id))
    return NextResponse.json({ signature: await gmailSignature(token, row.email_address) })
  } catch {
    return NextResponse.json({ signature: null })
  }
})
