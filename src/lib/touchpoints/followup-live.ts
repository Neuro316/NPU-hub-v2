// src/lib/touchpoints/followup-live.ts
// q35 Part 2: the live pieces followup-send.ts and the touchpoint run are given. Server only (service role).
//   sendSms     the Hub SMS path, as /api/sms/send does it for a person: the org's Twilio line picked by the contact's
//               stage (sendOrgSms), then the crm_messages row (sent_by the person), the conversation, last contacted
//               and the sms_sent timeline entry. The gates ran before this (followup-send.sendBlock).
//   sendEmail   one email through the mailbox's own Gmail (messages.send), in the thread they wrote in when there is
//               one (In-Reply-To and References from their message), then the email_sent timeline entry. It lands in
//               the mailbox's Sent folder, so the sent-mail sync sees it as our reply.
//   followupDeps  the drafting core's model and mailbox access for the run.
// No text, token or address is logged; a failure throws a fixed message (publicMessage).
import type { SupabaseClient } from '@supabase/supabase-js'
import { liveClient } from '@/lib/agent/model'
import { liveMailboxes } from '@/lib/drafts/live'
import { buildReplyMime } from '@/lib/drafts/gmail-drafts'
import { replySubject } from '@/lib/drafts/rules'
import { accessTokenFor, refreshTokenFor } from '@/lib/mail/google'
import { getMessageForTriage } from '@/lib/mail/gmail'
import { getOrgTwilioConfig, sendOrgSms, CLIENT_STAGES } from '@/lib/twilio-org'
import { isLapsedStage, loadPositions } from '@/lib/pipelines/positions'
import { getOrCreateConversation, logActivity, updateLastContacted } from '@/lib/crm-server'
import type { SendDeps } from './followup-send'
import { draftFollowups, learnSentTexts, type DraftCtx, type FollowupRunOut } from './followup'

class SendFailed extends Error { constructor(public publicMessage: string) { super(publicMessage) } }

/** The drafting step the touchpoint run is given (RunDeps.followups). Server routes only. */
export function followupDeps(db: SupabaseClient): { draft: (ctx: DraftCtx) => Promise<FollowupRunOut> } {
  const deps = { model: liveClient(), mailbox: liveMailboxes(db) }
  // the drafts, then the lessons from texts a person changed before sending them from Conversations (hub-ops inbox 004)
  return { draft: async (ctx) => { const r = await draftFollowups(ctx, deps); await learnSentTexts(ctx, deps).catch(() => 0); return r } }
}

export function liveSmsSender(db: SupabaseClient): SendDeps['sendSms'] {
  return async ({ draftId, orgId, contactId, phone, text, userId }) => {
    const config = await getOrgTwilioConfig(db, orgId)
    if (!config.account_sid) throw new SendFailed('Twilio is not set up for this organization. Nothing was sent.')
    let routeStage: string | null = null
    try {
      const stages = (await loadPositions(db, orgId, { contactIds: [contactId] })).map((p) => p.stage_name)
      routeStage = stages.find((s) => CLIENT_STAGES.includes(s)) ?? stages.find((s) => !isLapsedStage(s)) ?? stages[0] ?? null
    } catch { /* the general line */ }
    let sid: string, from: string | null
    try {
      const msg = await sendOrgSms(config, phone, text, 'manual', routeStage)
      sid = msg.sid; from = (msg as any).from ?? null
    } catch {
      throw new SendFailed('Twilio did not accept the text. Nothing was sent; try again.')
    }
    // the record, as /api/sms/send keeps it; the text already went out, so a logging failure does not fail the send
    try {
      const at = new Date().toISOString()
      const conversation = await getOrCreateConversation(db, contactId, 'sms')
      const { data: m } = await db.from('crm_messages').insert({ conversation_id: conversation.id, direction: 'outbound', body: text, status: 'queued',
        twilio_sid: sid, sent_by: userId, to_e164: phone, from_e164: from, sent_at: at }).select('id').single()
      await db.from('conversations').update({ last_message_at: at }).eq('id', conversation.id)
      await updateLastContacted(db, contactId)
      await logActivity(db, { contact_id: contactId, org_id: orgId, event_type: 'sms_sent', event_data: { twilio_sid: sid, source: 'followup', draft_id: draftId },
        ref_table: 'crm_messages', ref_id: (m as any)?.id ?? undefined, actor_id: userId })
    } catch (e: any) {
      console.error(`[touchpoints/followup] text sent, record failed: ${String(e?.code ?? 'error').slice(0, 20)}`)
    }
  }
}

export function liveEmailSender(db: SupabaseClient): SendDeps['sendEmail'] {
  return async ({ draftId, orgId, contactId, connectionId, from, to, subject, text, threadId, userId }) => {
    let token: string
    try { token = await accessTokenFor(await refreshTokenFor(db, connectionId)) } catch {
      throw new SendFailed('The mailbox sign-in could not be used. Nothing was sent; reconnect it in Settings, Mailboxes.')
    }
    // in their thread: In-Reply-To and References from the latest message they sent us there (headers in memory only)
    let inReplyTo: string | null = null, references: string | null = null
    if (threadId) {
      const { data: m } = await db.from('hub_mail_messages').select('gmail_message_id').eq('connection_id', connectionId).eq('gmail_thread_id', threadId)
        .order('received_at', { ascending: false }).limit(1)
      const id = ((m ?? []) as any[])[0]?.gmail_message_id
      if (id) {
        try { const orig = await getMessageForTriage(token, id); inReplyTo = orig.rfcMessageId ?? null; references = orig.references ?? null } catch { /* a new thread then */ }
      }
    }
    const raw = buildReplyMime({ from, to, subject: inReplyTo ? replySubject(subject) : subject, text, inReplyTo, references })
    let res: Response
    try {
      res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST', cache: 'no-store',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(inReplyTo && threadId ? { raw, threadId } : { raw }),
      })
    } catch {
      throw new SendFailed('Gmail could not be reached. Nothing was sent; try again.')
    }
    if (!res.ok) throw new SendFailed(`Gmail refused the email (HTTP ${res.status}). Nothing was sent.`)
    await updateLastContacted(db, contactId).catch(() => undefined)
    await logActivity(db, { contact_id: contactId, org_id: orgId, event_type: 'email_sent', event_data: { status: 'sent', source: 'followup', draft_id: draftId },
      ref_table: 'hub_drafts', ref_id: draftId, actor_id: userId }).catch(() => undefined)
  }
}
