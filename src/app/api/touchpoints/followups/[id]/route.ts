// GET  /api/touchpoints/followups/<situation id>                      the card's follow-up draft (q35 Part 2)
// POST /api/touchpoints/followups/<situation id> {action, text?, subject?}
//        action 'send'   Approve and send: the gates, then the Hub's SMS or mailbox send (the ONLY send)
//        action 'edit'   save the text (and an email's subject) in the Hub; nothing is sent
//        action 'skip'   nothing is sent; the card clears
// Staff of the situation's org (withStaff). An email from a mailbox is readable and sendable only by a person who may
// use that mailbox under the mailbox rule (loadVisible); anyone else gets a 404 for it. src/lib/touchpoints/followup-send.ts.
import { NextRequest, NextResponse } from 'next/server'
import { withStaff, bad, type StaffContext } from '@/lib/api-guard'
import { loadVisible } from '@/lib/mail/google'
import { liveClient } from '@/lib/agent/model'
import { isDNC } from '@/lib/crm-server'
import { actFollowup, viewFollowup, type FollowupAction, type SendDeps } from '@/lib/touchpoints/followup-send'
import { liveEmailSender, liveSmsSender } from '@/lib/touchpoints/followup-live'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ACTIONS: FollowupAction[] = ['send', 'edit', 'skip']

function deps(ctx: StaffContext): SendDeps {
  return {
    db: ctx.db, userId: ctx.userId, orgIds: ctx.orgIds, now: new Date(),
    visibleMailbox: async (id) => {
      const row = await loadVisible(ctx, id)
      return row ? { id: row.id, email_address: row.email_address, status: row.status, scopes: row.scopes ?? [] } : null
    },
    isDnc: (orgId, contact) => isDNC(ctx.db, orgId, contact as any),
    sendSms: liveSmsSender(ctx.db),
    sendEmail: liveEmailSender(ctx.db),
    model: liveClient(),
  }
}

export const GET = withStaff<{ id: string }>(async (_req: NextRequest, ctx, params) => {
  if (!UUID.test(String(params.id ?? ''))) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
  const r = await viewFollowup(deps(ctx), params.id)
  return NextResponse.json(r.body, { status: r.status, headers: { 'Cache-Control': 'no-store' } })
})

export const POST = withStaff<{ id: string }>(async (req: NextRequest, ctx, params) => {
  if (!UUID.test(String(params.id ?? ''))) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
  const body = await req.json().catch(() => null)
  const action = ACTIONS.find((a) => a === body?.action)
  if (!action) return bad('Unknown action.')
  const r = await actFollowup(deps(ctx), params.id, action, { text: body?.text, subject: body?.subject })
  return NextResponse.json(r.body, { status: r.status })
})
