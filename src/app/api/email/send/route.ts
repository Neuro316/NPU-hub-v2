import { NextRequest, NextResponse } from 'next/server';
import { withStaff, requireOrg } from '@/lib/api-guard';
import {
  logActivity, updateLastContacted,
  getOrCreateConversation, resolveMergeTags
} from '@/lib/crm-server';
import { mergeStageFor } from '@/lib/pipelines/positions';
import { getOrgSender, sendViaStageScript } from '@/lib/email-sender';
import { composeEmailDecision } from '@/lib/email-consent';
import { claimComposeSend, finishComposeSend } from '@/lib/email-send-log';
import { recordSentBody, senderName } from '@/lib/mail/sent-record';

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

  // Consent comes from the ledger (src/lib/email-consent.ts), not contacts.email_consent (inbox 025).
  const decision = await composeEmailDecision(admin, org_id, contact_id, contact.email);
  if (!decision.allowed) {
    return NextResponse.json({ error: decision.message, reason: decision.reason }, { status: decision.reason === 'ledger_unreadable' ? 503 : 403 });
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

  // One send record per send (src/lib/email-send-log.ts): claimed before the send as 'queued' (the table default; the production status
  // check refuses 'sending'), finished sent or failed after, a failure included.
  const info = { contact_id, to: contact.email as string, subject: resolvedSubject };
  const claimedId = await claimComposeSend(admin, info);

  const result = await sendViaStageScript(admin, org_id, {
    to: contact.email, subject: resolvedSubject, body_html: resolvedBody, sender,
  });

  const sendId = await finishComposeSend(admin, claimedId, info, result);
  // inbox 033: the full body as sent (signature included), the from address and who pressed Send, kept on the send record so the
  // Hub can show it. Only a successful send stores a body.
  await recordSentBody(admin, sendId, {
    from_email: sender.sending_email, body_html: resolvedBody, sent_by: ctx.userId, sent_by_name: await senderName(admin, org_id, ctx.userId),
  }, result.success);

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
    ref_id: sendId ?? undefined,
    actor_id: ctx.userId,
  });

  if (!result.success) {
    return NextResponse.json({ success: false, error: `The email was not sent: ${result.error || 'send failed'}`, send_id: sendId }, { status: 502 });
  }
  return NextResponse.json({ success: true, send_id: sendId });
});
