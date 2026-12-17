import { NextRequest, NextResponse } from 'next/server';
import { createServerSupabase, createAdminSupabase } from '@/lib/supabase';
import { getOrCreateConversation, bumpConversation, logActivity } from '@/lib/crm-server';
import { toE164 } from '@/lib/phone';
import { ACTOR } from '@/lib/actor';
import { teamMemberId } from '@/lib/marketing/team-member';

// "Who answered" — posted by the browser that accepts an inbound call.
//
// The shared org identity (org-{orgId}) is what makes multi-staff ringing work
// without presence tracking, but it means the TOKEN can't tell us who picked up.
// So the accepting browser reports itself here.
//
// WHO ANSWERED is call_logs.actor_user_id (hub_268), from the session. team_member_id
// (FK team_members) is also set when this user has a row.

export async function POST(request: NextRequest) {
  try {
    const supabaseUser = createServerSupabase();
    const { data: { user } } = await supabaseUser.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    let body: any = {};
    try { body = await request.json(); } catch { /* fall through to validation */ }
    const callSid = String(body?.call_sid || '').trim();
    if (!callSid) return NextResponse.json({ error: 'call_sid required' }, { status: 400 });

    const admin = createAdminSupabase();

    const { data: callLog } = await admin
      .from('call_logs')
      .select('id, org_id, contact_id, status, to_number')
      .eq('external_call_sid', callSid)
      .maybeSingle();
    if (!callLog) {
      // The call is real (the browser is on it) but the row may not exist if the
      // inbound insert failed. Don't 500 the answering browser over bookkeeping.
      console.warn('[voice/answered] no call_log for CallSid', callSid);
      return NextResponse.json({ ok: true, matched: false });
    }

    // Membership check against the OWNING org — a staff user of another org must
    // not be able to stamp themselves onto this call.
    const { data: profile } = await admin
      .from('profiles').select('role').eq('id', user.id).maybeSingle();
    const role = profile?.role ?? '';
    if (role !== 'superadmin') {
      const { data: membership } = await admin
        .from('org_members').select('id')
        .eq('organization_id', callLog.org_id)
        .eq('user_id', user.id)
        .maybeSingle();
      if (!membership) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // First answer wins. Separate from the status write, so neither can lose the other.
    const { error: actorErr } = await admin
      .from('call_logs')
      .update({
        actor_user_id: user.id,
        actor_source: ACTOR.browser,
        team_member_id: await teamMemberId(admin, callLog.org_id, user.id),
      })
      .eq('id', callLog.id)
      .is('actor_user_id', null);
    if (actorErr) console.error('[voice/answered] actor not recorded:', actorErr.code ?? 'unknown');

    // 'in_progress', not 'answered': call_logs_status_check refuses 'answered', which failed this whole update.
    // Only a ringing row, so a late post never reopens a call ring-complete already closed.
    const { error: statusErr } = await admin
      .from('call_logs')
      .update({ status: 'in_progress' })
      .eq('id', callLog.id)
      .eq('status', 'ringing');
    if (statusErr) console.warn('[voice/answered] status not updated:', statusErr.code ?? 'unknown');

    if (callLog.contact_id) {
      try {
        const lineE164 = toE164(callLog.to_number || '') || null;
        const conversation = await getOrCreateConversation(
          admin, callLog.contact_id, 'voice', callLog.org_id, lineE164
        );
        await bumpConversation(admin, conversation.id, {
          preview: '\u{1F4DE} Call answered',
          direction: 'inbound',
          incrementUnread: false,   // answered in person — nothing left unread
          lineE164,
        });
        await logActivity(admin, {
          contact_id: callLog.contact_id,
          org_id: callLog.org_id,
          event_type: 'call_answered',
          event_data: { call_sid: callSid, answered_by: user.id },
          ref_table: 'call_logs',
          ref_id: callLog.id,
          actor_id: user.id,
        });
      } catch (e) {
        console.warn('[voice/answered] conversation/activity update skipped:', e);
      }
    }

    return NextResponse.json({ ok: true, matched: true });
  } catch (e: any) {
    console.error('[voice/answered] error:', e);
    return NextResponse.json({ error: e?.message || 'Internal error' }, { status: 500 });
  }
}
