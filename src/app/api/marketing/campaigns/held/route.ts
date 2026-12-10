// POST /api/marketing/campaigns/held {draft_id, action}   (staff of the step's org)
// hub-ops 005 Part B: a step a campaign in review held for a person (src/lib/marketing/held.ts).
//   action 'send'   Send: the checks a live step gets at send time, then the ONE send through the engine's providers
//   action 'skip'   Not needed: nothing is sent; the person moves to the next step
// src/lib/marketing/approval.ts does both. A text can also be sent from Conversations, which closes it the same way.
import { NextRequest, NextResponse } from 'next/server'
import { withStaff, bad } from '@/lib/api-guard'
import { sendHeld, skipHeld } from '@/lib/marketing/approval'
import { resendProvider } from '@/lib/marketing/providers/resend'
import { twilioSmsProvider } from '@/lib/marketing/providers/twilio-sms'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const POST = withStaff(async (req: NextRequest, ctx) => {
  const body = await req.json().catch(() => null)
  const id = String(body?.draft_id ?? '')
  if (!UUID.test(id)) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
  const actor = { userId: ctx.userId, orgIds: ctx.orgIds }
  if (body?.action === 'skip') {
    const r = await skipHeld(ctx.db, id, actor, new Date())
    return NextResponse.json(r.body, { status: r.status })
  }
  if (body?.action !== 'send') return bad('Unknown action.')
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || ''
  if (!appUrl) return NextResponse.json({ error: 'The Hub address is not set, so links cannot be built. Nothing was sent.' }, { status: 503 })
  const r = await sendHeld({ db: ctx.db, email: resendProvider, sms: twilioSmsProvider, now: () => new Date(), appUrl }, id, actor)
  return NextResponse.json(r.body, { status: r.status })
})
