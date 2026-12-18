// The forwarded cell's answer on an inbound call (the <Number statusCallback> in appendRingDial). No person can be
// named from a cell, so the call is marked 'cell_forward'. A browser answer (actor_user_id set) is never overwritten.
// Signature always enforced, before any database access.
import { NextRequest, NextResponse } from 'next/server'
import { createAdminSupabase } from '@/lib/supabase'
import { verifyTwilioWebhook } from '@/lib/click-to-call/verify'
import { ACTOR } from '@/lib/actor'

export const dynamic = 'force-dynamic'

export async function POST(request: NextRequest) {
  const verified = await verifyTwilioWebhook(request, 'forward-answered')
  if (!verified) return new NextResponse('Forbidden', { status: 403 })
  const { params } = verified

  if (params.CallStatus === 'in-progress' && params.ParentCallSid) {
    const { error } = await createAdminSupabase().from('call_logs')
      .update({ actor_source: ACTOR.cellForward })
      .eq('external_call_sid', params.ParentCallSid)
      .eq('direction', 'inbound')
      .is('actor_user_id', null)
    if (error) console.error('[forward-answered] not recorded:', error.code ?? 'unknown')
  }
  return new NextResponse(null, { status: 204 })
}
