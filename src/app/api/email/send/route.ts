import { NextRequest, NextResponse } from 'next/server';
import { withStaff, requireOrg } from '@/lib/api-guard';
import {
  isDNC, logActivity, updateLastContacted,
  getOrCreateConversation, resolveMergeTags
} from '@/lib/crm-server';
import { mergeStageFor } from '@/lib/pipelines/positions';
import { getOrgSender, sendViaStageScript } from '@/lib/email-sender';

// POST /api/email/send: a staff member sends one email to one contact from the Hub (Compose Email).
// Sent through the org's Gmail Apps Script (src/lib/email-sender.ts), from the sender saved in CRM Settings > Email.
// Staff of the contact's org only (withStaff + requireOrg); the contact's org_id is the authority, never a client-passed
// one. Service role, because email_sends has RLS that only admits campaign rows (inbox 024).
export const POST = withStaff(async (request: NextRequest, ctx) => {
  const admin = ctx.db;
  const { contact_id, subject, body_html } = await request.json();
  if (!contact_id || !String(subject ?? '').trim() || !String(body_html ?? '').trim()) {
    return NextResponse.json({ error: 'Subject and message are required' }, { status: 400 });
  }

  const { data: contact } = await admin
    .from('contacts')
    .select('*')
    .eq('id', contact_id)
    .single();

  if (!contact) return NextResponse.json({ error: 'Contact not found' }, { status: 404 });
  // Staff of the CONTACT's org only (service role bypasses RLS, so this is the boundary).
  const org_id = requireOrg(ctx, contact.org_id);
  if (org_id instanceof Response) return org_id;

  if (await isDNC(admin, org_id, contact)) {
    return NextResponse.json({ error: 'This contact is on the do not contact list. The email was not sent.' }, { status: 403 });
  }
  if (!contact.email) {
    return NextResponse.json({ error: 'This contact has no email address. The email was not sent.' }, { status: 403 });
  }
  if (!contact.email_consent) {
    return NextResponse.json({ error: 'This contact has not given email consent. The email was not sent.' }, { status: 403 });
  }

  const sender = await getOrgSender(admin, org_id);
  if (!sender) {
    return NextResponse.json({ error: 'No sender is saved. Set one in CRM Settings > Email.' }, { status: 400 });
  }

  const { data: org } = await admin.from('organizations').select('name').eq('id', org_id).single();

  // {{pipeline_stage}} comes from contact_pipeline_positions, not the legacy column.
  const mergeContact = { ...contact, stage_name: await mergeStageFor(admin, org_id, contact_id) };
  const resolvedSubject = resolveMergeTags(subject, mergeContact, org?.name);
  const resolvedBody = resolveMergeTags(body_html, mergeContact, org?.name);

  // Claim the log row first (columns that exist on email_sends), finalize after the send.
  const { data: emailSend, error: claimErr } = await admin
    .from('email_sends')
    .insert({ contact_id, status: 'sending' })
    .select('id')
    .single();
  if (claimErr) console.error(`[email/send] email_sends insert failed: ${claimErr.code ?? 'unknown'}`);

  const result = await sendViaStageScript(admin, org_id, {
    to: contact.email, subject: resolvedSubject, body_html: resolvedBody, sender,
  });

  if (emailSend?.id) {
    const { error: upErr } = await admin
      .from('email_sends')
      .update({
        status: result.success ? 'sent' : 'failed',
        external_message_id: result.provider_message_id || null,
        error_message: result.success ? null : (result.error || 'send failed'),
        sent_at: result.success ? new Date().toISOString() : null,
      })
      .eq('id', emailSend.id);
    if (upErr) console.error(`[email/send] email_sends update failed: ${upErr.code ?? 'unknown'}`);
  }

  if (result.success) {
    // Timeline: conversation + contact activity.
    try {
      const conversation = await getOrCreateConversation(admin, contact_id, 'email', org_id);
      await admin.from('conversations').update({ last_message_at: new Date().toISOString() }).eq('id', conversation.id);
    } catch (e) { console.error(`[email/send] conversation failed: ${(e as Error).message}`); }
    await updateLastContacted(admin, contact_id);
  }

  await logActivity(admin, {
    contact_id,
    org_id,
    event_type: 'email_sent',
    event_data: {
      status: result.success ? 'sent' : 'failed',
    },
    ref_table: 'email_sends',
    ref_id: emailSend?.id,
    actor_id: ctx.userId,
  });

  if (!result.success) {
    return NextResponse.json({ success: false, error: `The email was not sent: ${result.error || 'send failed'}`, send_id: emailSend?.id }, { status: 502 });
  }
  return NextResponse.json({ success: true, send_id: emailSend?.id });
});
