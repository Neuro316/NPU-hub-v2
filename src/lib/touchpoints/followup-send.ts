// src/lib/touchpoints/followup-send.ts
// q35 Part 2: the follow-up draft on a Follow-ups to review card, and the three things a person can do with it:
//   Approve and send   THE ONLY SEND. The gates first, exactly those of the one-to-one send paths (decision 4, no
//                      marketing cap): do not contact (contact flag or the org's list), then for a text a phone and SMS
//                      consent (/api/sms/send), for an email an address, email consent and a mailbox the person may use.
//                      A reply to someone who wrote to us (text_no_reply by text, inbound_no_reply by email) skips the
//                      consent check only (REPLY_CHANNEL, hub-ops inbox 003); do not contact and the rest still apply
//                      under the mailbox rule, active and connected with send access (Send resources). A refused gate
//                      says why and changes nothing; there is no fallback to the other channel (decision 3). Then the row
//                      is claimed (pending -> sent, so two presses never send twice), the message goes out through the
//                      Hub's send path, and the card clears ("Cleared: the follow-up was sent from this card"). A failed
//                      send puts the row back to pending. An edited draft leaves one lesson sentence (learn.lessonFrom),
//                      read by every later draft, inbox and follow-up alike.
//   Edit               saves the text (and an email's subject) in the Hub only; nothing is sent
//   Skip               nothing is sent; the draft is skipped and the card clears ("Cleared: the follow-up was skipped")
// The senders are passed in (followup-live.ts), so this file reaches no network on its own. No text is logged.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ModelClient } from '@/lib/agent/model'
import { lessonFrom } from '@/lib/drafts/learn'
import { shapeOf, TEXT_MAX } from '@/lib/drafts/rules'
import { clearSituation, columnId, FOLLOWUP_SENT, FOLLOWUP_SKIPPED, TABLE } from './run'
import { textSent } from './text-state'

export const DRAFT_COLS = 'id, org_id, contact_id, source_id, channel, status, reason, subject, body, to_header, connection_id, gmail_thread_id, draft_shape'
export interface Mailbox { id: string; email_address: string; status: string; scopes: string[] }
export const SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send'

export interface SendDeps {
  db: SupabaseClient
  userId: string
  orgIds: string[]
  now: Date
  /** the mailbox when the person may use it under the mailbox rule (loadVisible), else null */
  visibleMailbox: (connectionId: string) => Promise<Mailbox | null>
  isDnc: (orgId: string, contact: { id: string; phone: string | null; email: string | null; do_not_contact: boolean | null }) => Promise<boolean>
  sendSms: (a: { draftId: string; orgId: string; contactId: string; phone: string; text: string; userId: string }) => Promise<void>
  sendEmail: (a: { draftId: string; orgId: string; contactId: string; connectionId: string; from: string; to: string; subject: string; text: string; threadId: string | null; userId: string }) => Promise<void>
  /** for the lesson from an edited draft; without it no lesson is kept */
  model?: ModelClient
}
export interface Result { status: number; body: Record<string, unknown> }

/** The draft for one situation, and whether the viewer may read and send it. */
async function load(d: SendDeps, situationId: string) {
  const { data: sit } = await d.db.from(TABLE).select('id, org_id, contact_id, kind, task_id, cleared_at').eq('id', situationId).maybeSingle()
  if (!sit || !d.orgIds.includes((sit as any).org_id)) return null
  const { data: row } = await d.db.from('hub_drafts').select(DRAFT_COLS).eq('source_table', 'hub_touchpoint_situations').eq('source_id', situationId).eq('kind', 'followup').maybeSingle()
  // an email from a mailbox: only a person who may use that mailbox reads or sends it (a private mailbox stays owner-only)
  const box = row && (row as any).channel === 'email' && (row as any).connection_id ? await d.visibleMailbox((row as any).connection_id) : null
  const hidden = !!row && (row as any).channel === 'email' && !!(row as any).connection_id && !box
  return { sit: sit as any, row: row as any, box, hidden }
}

/** The card kinds where the person wrote to us first, and the channel they wrote on. A reply on that same channel needs
 *  no marketing consent (Shane, 2026-12-04, hub-ops inbox 003: "If they texted us, then of course we have permission to
 *  text them back. If they emailed us, then of course we have permission to email them back."). Do not contact still
 *  blocks, and a phone, an address and the mailbox rule still apply. Every other kind keeps every gate (decision 3). */
export const REPLY_CHANNEL: Record<string, 'sms' | 'email'> = { text_no_reply: 'sms', inbound_no_reply: 'email' }
export const isReplyToThem = (kind: string | null | undefined, channel: string) => !!kind && REPLY_CHANNEL[kind] === channel

/** Why Approve and send is refused for this draft, or null when it may go. kind is the situation's kind. */
export async function sendBlock(d: SendDeps, row: any, box: Mailbox | null, kind: string | null): Promise<string | null> {
  const reply = isReplyToThem(kind, row.channel)
  const { data: c } = await d.db.from('contacts').select('id, email, phone, do_not_contact, sms_consent, email_consent').eq('id', row.contact_id).maybeSingle()
  if (!c) return 'The contact is no longer in the Hub.'
  const contact = c as any
  if (await d.isDnc(row.org_id, contact)) return 'This contact is on the do not contact list. Nothing can be sent.'
  if (row.channel === 'sms') {
    if (!contact.phone) return 'This contact has no phone number, so the text cannot be sent.'
    if (!reply && !contact.sms_consent) return 'This contact has not given SMS consent, so the text cannot be sent.'
    return null
  }
  if (!row.to_header && !contact.email) return 'This contact has no email address, so the email cannot be sent.'
  if (!reply && !contact.email_consent) return 'This contact has not given email consent, so the email cannot be sent.'
  if (!row.connection_id) return 'No mailbox is connected for the card owner. Connect one in Settings, Mailboxes.'
  if (!box) return 'You cannot send from the mailbox this email goes out from.'
  if (box.status !== 'active') return `${box.email_address} needs reconnecting in Settings, Mailboxes.`
  if (!(box.scopes ?? []).includes(SEND_SCOPE)) return `${box.email_address} was connected without send access.`
  return null
}

/** GET: the card's draft. The text only for a viewer who may see it. */
export async function viewFollowup(d: SendDeps, situationId: string): Promise<Result> {
  const l = await load(d, situationId)
  if (!l) return { status: 404, body: { error: 'Not found.' } }
  if (!l.row) return { status: 200, body: { draft: null } }
  const r = l.row
  if (l.hidden) return { status: 200, body: { draft: { id: r.id, channel: r.channel, status: r.status, hidden: true } } }
  const block = r.status === 'pending' ? await sendBlock(d, r, l.box, l.sit.kind) : null
  return { status: 200, body: { draft: {
    id: r.id, channel: r.channel, status: r.status, subject: r.channel === 'email' ? r.subject ?? '' : null, text: r.body ?? '',
    to: r.channel === 'email' ? r.to_header ?? null : null, from: l.box?.email_address ?? null, needs_person: r.status === 'needs_person', block,
  } } }
}

const cleanText = (raw: unknown) => (typeof raw === 'string' ? raw.replace(/\r\n/g, '\n').replace(/[\u2013\u2014]/g, ',').trim() : '')

export type FollowupAction = 'send' | 'edit' | 'skip'
export async function actFollowup(d: SendDeps, situationId: string, action: FollowupAction, input: { text?: unknown; subject?: unknown } = {}): Promise<Result> {
  const l = await load(d, situationId)
  if (!l || !l.row || l.hidden) return { status: 404, body: { error: 'Not found.' } }
  const { db, now } = d
  const r = l.row
  const at = now.toISOString()
  const reviewed = { reviewed_at: at, reviewed_by: d.userId, updated_at: at }
  const clear = async (reason: string) => {
    if (l.sit.cleared_at) return
    const [doneCol, trashCol] = await Promise.all([columnId(db, l.sit.org_id, 'Done'), columnId(db, l.sit.org_id, 'Trash')])
    await clearSituation(db, now.getTime(), l.sit, reason, doneCol, trashCol).catch(() => undefined)
  }

  if (action === 'edit') {
    if (r.status !== 'pending' && r.status !== 'needs_person') return { status: 409, body: { error: `This follow-up is already ${r.status}.` } }
    const text = cleanText(input.text)
    const max = r.channel === 'sms' ? TEXT_MAX : 8000
    if (text.length < 2 || text.length > max) return { status: 400, body: { error: `The text is empty or longer than ${max} characters.` } }
    const subject = r.channel === 'email' ? (cleanText(input.subject).replace(/[\r\n]+/g, ' ').slice(0, 200) || r.subject || 'Following up') : null
    // an edited draft keeps the DRAFT's counts (what the lesson compares against); text written where no draft came back
    // is the person's own, with nothing to learn from
    const hadDraft = r.status === 'pending' && !!String(r.body ?? '').trim()
    const shape = hadDraft ? { ...(r.draft_shape ?? {}), edited: true } : { ...shapeOf(text), written: true }
    const { data: upd, error } = await db.from('hub_drafts').update({ body: text, subject, status: 'pending', reason: null, draft_shape: shape, updated_at: at })
      .eq('id', r.id).in('status', ['pending', 'needs_person']).select('id')
    if (error || !((upd ?? []) as any[]).length) return { status: error ? 500 : 409, body: { error: 'Your changes could not be saved.' } }
    return { status: 200, body: { status: 'pending' } }
  }

  if (action === 'skip') {
    if (r.status !== 'pending' && r.status !== 'needs_person') return { status: 409, body: { error: `This follow-up is already ${r.status}.` } }
    const { data: upd, error } = await db.from('hub_drafts').update({ status: 'skipped', ...reviewed }).eq('id', r.id).in('status', ['pending', 'needs_person']).select('id')
    if (error || !((upd ?? []) as any[]).length) return { status: error ? 500 : 409, body: { error: 'The follow-up could not be skipped.' } }
    await clear(FOLLOWUP_SKIPPED)
    return { status: 200, body: { status: 'skipped' } }
  }

  // ── Approve and send ──
  if (r.status !== 'pending') return { status: 409, body: { error: r.status === 'needs_person' ? 'There is no draft to send yet. Edit it first.' : `This follow-up is already ${r.status}.` } }
  if (!String(r.body ?? '').trim()) return { status: 409, body: { error: 'There is no text to send. Edit it first.' } }
  const block = await sendBlock(d, r, l.box, l.sit.kind)
  if (block) return { status: 403, body: { error: block } }
  // claim first: a second press finds it sent and sends nothing
  const { data: claimed, error: cErr } = await db.from('hub_drafts').update({ status: 'sent', sent_at: at, ...reviewed }).eq('id', r.id).eq('status', 'pending').select('id')
  if (cErr || !((claimed ?? []) as any[]).length) return { status: cErr ? 500 : 409, body: { error: 'This follow-up changed while you were sending it. Nothing was sent; reload.' } }
  try {
    if (r.channel === 'sms') {
      const { data: c } = await db.from('contacts').select('phone').eq('id', r.contact_id).maybeSingle()
      await d.sendSms({ draftId: r.id, orgId: r.org_id, contactId: r.contact_id, phone: String((c as any)?.phone ?? ''), text: String(r.body), userId: d.userId })
    } else {
      const { data: c } = await db.from('contacts').select('email').eq('id', r.contact_id).maybeSingle()
      await d.sendEmail({ draftId: r.id, orgId: r.org_id, contactId: r.contact_id, connectionId: r.connection_id, from: l.box!.email_address, to: String(r.to_header || (c as any)?.email || ''),
        subject: String(r.subject || 'Following up'), text: String(r.body), threadId: r.gmail_thread_id ?? null, userId: d.userId })
    }
  } catch (e: any) {
    // not sent: the draft is pending again, with its text
    await db.from('hub_drafts').update({ status: 'pending', sent_at: null, reviewed_at: null, reviewed_by: null, updated_at: at }).eq('id', r.id).eq('status', 'sent')
    const msg = typeof e?.publicMessage === 'string' ? e.publicMessage : r.channel === 'sms' ? 'The text could not be sent. Nothing went out; try again.' : 'The email could not be sent. Nothing went out; try again.'
    return { status: 502, body: { error: msg } }
  }
  await clear(FOLLOWUP_SENT)
  // a text sent from a card left from before also answers their waiting text (its row clears, another open text draft closes)
  if (r.channel === 'sms') await textSent(db, l.sit.org_id, l.sit.contact_id, now.getTime(), { messageId: null, text: '' })
  // an edited draft leaves one lesson sentence (texts in memory only); a failure here never fails the send
  if (r.draft_shape?.edited && d.model) {
    try {
      const lesson = await lessonFrom(d.model, null, r.draft_shape, String(r.body))
      if (lesson) await db.from('hub_drafts').update({ lesson, updated_at: at }).eq('id', r.id)
    } catch { /* no lesson this time */ }
  }
  return { status: 200, body: { status: 'sent' } }
}
