import { NextRequest, NextResponse } from 'next/server'
import { withStaff, requireOrg } from '@/lib/api-guard'
import { loadSentEmails } from '@/lib/mail/sent-record'

export const dynamic = 'force-dynamic'

// GET /api/email/sent?contact_id=...   (staff of the contact's org)
// The Compose Emails sent to one contact, with the full body as sent (sanitized) and who pressed Send. email_sends is not
// browser-readable for one-off rows, so this is the only way a body reaches a screen.
export const GET = withStaff(async (request: NextRequest, ctx) => {
  const contactId = request.nextUrl.searchParams.get('contact_id') ?? ''
  if (!/^[0-9a-f-]{36}$/i.test(contactId)) return NextResponse.json({ error: 'contact_id is required' }, { status: 400 })
  const { data: contact } = await ctx.db.from('contacts').select('org_id').eq('id', contactId).maybeSingle()
  if (!contact) return NextResponse.json({ error: 'Contact not found' }, { status: 404 })
  const org = requireOrg(ctx, (contact as any).org_id)
  if (org instanceof Response) return org
  return NextResponse.json({ emails: await loadSentEmails(ctx.db, contactId) })
})
