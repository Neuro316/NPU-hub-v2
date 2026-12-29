import { NextRequest, NextResponse } from 'next/server'
import { withStaff, requireOrg } from '@/lib/api-guard'
import { getOrgSender } from '@/lib/email-sender'
import { readSignature } from '@/lib/mail/signature'

export const dynamic = 'force-dynamic'

// GET /api/email/signature?org_id=...   (staff of the org)
// The Gmail signature of the address Compose Email sends from (the org's saved sender), for the composer to prefill.
// Returns only the signature HTML and why it is absent, never the mailbox, a token or anything else about the connection.
export const GET = withStaff(async (request: NextRequest, ctx) => {
  const org = requireOrg(ctx, request.nextUrl.searchParams.get('org_id'))
  if (org instanceof Response) return org
  const sender = await getOrgSender(ctx.db, org)
  if (!sender) return NextResponse.json({ html: null, reason: 'no_sender' })
  const r = await readSignature(ctx.db, org, sender.sending_email)
  return NextResponse.json(r)
})
