// src/lib/drafts/review.ts
// The Mail section's Drafts tab (q10). Server only (service role behind withStaff). A draft is listed only to a
// viewer who may read its mailbox in full (mailView, the Communications rule): the owner, or a superadmin for a shared
// mailbox. A private mailbox's drafts are never listed, counted or acted on for anyone else. Nothing returned here is
// text: the contact's name, the mailbox address, times, status and a Gmail link.
// A draft HELD IN THE HUB (status 'pending', ruling 15, hub_252) has its text, subject, To and Cc in hub_drafts and no
// Gmail draft. On it:
//   approve          the ONLY path that writes it to Gmail: builds the reply-all MIME from the stored fields (In-Reply-To
//                    and References from the source message), drafts.create in the thread, then status 'approved'. If
//                    Gmail fails it stays 'pending' with its text
//   edit             saves the text (and To and Cc when given) in hub_drafts only; it stays 'pending'
//   reject           a reason chip and an optional line become the row's lesson; nothing goes to Gmail
//   redraft          compose again with an optional note; replaces the stored text only
// A draft already IN GMAIL (drafted, approved, edited) keeps the behavior it had:
//   approve          mark it approved and return its Gmail link (the person sends it from Gmail; the Hub never sends)
//   edit             "Approve my version": drafts.update with the person's text, To and Cc kept, mark it edited
//   reject           a reason chip and an optional line become the row's lesson; the Gmail draft is deleted
//   redraft          compose again with an optional note (no topic rules, ruling 13); with no usable reply the current
//                    draft is kept; the new reply-all Gmail draft replaces the old one (created first, then the old one deleted)
//   pin / unpin / retire / restore   the Learning tab's controls on a lesson (hub_247)
// Reached from the Inbox's review pane (feat/drafts-inbox-review).
import type { SupabaseClient } from '@supabase/supabase-js'
import { mailView, MAILBOX_COLUMNS, type Mailbox as Box, type Viewer } from '@/lib/comms/privacy'
import { withAlso } from '@/lib/mail/access'
import type { ModelClient } from '@/lib/agent/model'
import { compose, loadVoice } from './compose'
import { buildReplyMime, createDraft, deleteDraft, getDraft, updateDraft } from './gmail-drafts'
import { MESSAGE_COLUMNS, composeExtras, signerFor, type Mailbox } from './support'
import { STOP_TEXT, draftUrl, draftsOn, personLine, rejectLesson, replySubject, shapeOf, type ComposeOut, type StopClass } from './rules'
import { loadCopies } from '@/lib/mail/email-group'
import { closeHeldDrafts } from './inbox'
import { sendCopy } from './send-copy'
import { formatList, parseMailboxList, replyAllRecipients, replyNames } from './recipients'

export interface DraftView {
  id: string; kind: string; contact: string | null; contact_id: string | null; mailbox: string; created_at: string
  status: string; reason: string | null; reviewed_at: string | null; sent_at: string | null; url: string | null; has_lesson: boolean
}

export async function visibleBoxes(db: SupabaseClient, viewer: Viewer, orgIds: string[]): Promise<Map<string, Box>> {
  const { data, error } = await withAlso(MAILBOX_COLUMNS, (cols) => db.from('hub_mail_connections').select(cols).in('org_id', orgIds))
  if (error) throw new Error(`hub_mail_connections read: ${error.code ?? 'unknown'}`)
  return new Map(((data ?? []) as Box[]).filter((b) => mailView(viewer, b, null) === 'full').map((b) => [b.id, b]))
}

/** The Mail section's Drafts tab: inbox reply drafts (kind 'support') only. A q35 follow-up draft lives on its board card
 *  (src/lib/touchpoints/followup-send.ts) and is never listed here. */
export async function listDrafts(db: SupabaseClient, viewer: Viewer, orgIds: string[]): Promise<{ mode: 'on' | 'off'; drafts: DraftView[] }> {
  const { data: modes } = await db.from('org_settings').select('setting_value').in('org_id', orgIds).eq('setting_key', 'hub_drafts_mode')
  const mode = ((modes ?? []) as any[]).some((m) => draftsOn(m.setting_value)) ? 'on' : 'off'
  const boxes = await visibleBoxes(db, viewer, orgIds)
  if (!boxes.size) return { mode, drafts: [] }
  const { data, error } = await db.from('hub_drafts').select('id, kind, connection_id, gmail_thread_id, gmail_draft_message_id, contact_id, status, reason, created_at, reviewed_at, sent_at, lesson')
    .in('connection_id', Array.from(boxes.keys())).eq('kind', 'support').neq('status', 'skipped').order('created_at', { ascending: false }).limit(100)
  if (error) throw new Error(`hub_drafts read: ${error.code ?? 'unknown'}`)
  const rows = ((data ?? []) as any[]).filter((r) => boxes.has(r.connection_id))
  const ids = Array.from(new Set(rows.map((r) => r.contact_id).filter(Boolean)))
  const names = new Map<string, string>()
  if (ids.length) {
    const { data: cs } = await db.from('contacts').select('id, first_name, last_name').in('id', ids)
    for (const c of (cs ?? []) as any[]) names.set(c.id, [c.first_name, c.last_name].filter(Boolean).join(' ').trim())
  }
  return {
    mode,
    drafts: rows.map((r) => {
      const box = boxes.get(r.connection_id)!
      const open = ['drafted', 'approved', 'edited'].includes(r.status)
      return {
        id: r.id, kind: r.kind, contact: r.contact_id ? names.get(r.contact_id) || null : null, contact_id: r.contact_id ?? null, mailbox: box.email_address,
        created_at: r.created_at, status: r.status,
        reason: r.status === 'needs_person' ? `Needs a person: ${STOP_TEXT[r.reason as StopClass] ?? 'flagged'}` : null,
        reviewed_at: r.reviewed_at ?? null, sent_at: r.sent_at ?? null,
        url: open ? draftUrl(box.email_address, r.gmail_draft_message_id ?? null, r.gmail_thread_id) : null,
        has_lesson: !!r.lesson,
      }
    }),
  }
}

export type Action = 'approve' | 'edit' | 'reject' | 'redraft' | 'pin' | 'unpin' | 'retire' | 'restore'
export const ACTIONS: Action[] = ['approve', 'edit', 'reject', 'redraft', 'pin', 'unpin', 'retire', 'restore']
export interface ActInput {
  /** edit: the person's version of the draft (a held draft: saved in hub_drafts; a Gmail draft: sent to Gmail only) */
  text?: unknown
  /** edit of a held draft: the To and Cc lines, when the person changed them */
  to?: unknown
  cc?: unknown
  /** reject: one of REJECT_CHIPS, and an optional line */
  chip?: unknown
  line?: unknown
  /** redraft: an optional note for compose */
  note?: unknown
  /** redraft: the model */
  model?: ModelClient
}
const OPEN = ['drafted', 'approved', 'edited']
const EDIT_MIN = 1, EDIT_MAX = 8000
const ROW_COLS = 'id, org_id, connection_id, gmail_thread_id, gmail_draft_id, gmail_draft_message_id, status, source_table, source_id, contact_id, lesson'
const HELD_COLS = 'subject, body, to_header, cc_header'
const editText = (raw: unknown) => (typeof raw === 'string' ? raw.replace(/\r\n/g, '\n').trim() : '')

/** Our own addresses: every connected mailbox of the org (the Cc of a reply-all leaves them out, ruling 14). */
async function ownAddresses(db: SupabaseClient, orgId: string): Promise<string[]> {
  const { data } = await db.from('hub_mail_connections').select('email_address').eq('org_id', orgId)
  return ((data ?? []) as any[]).map((b) => String(b.email_address ?? '').toLowerCase()).filter(Boolean)
}

/** One review action. 404 for a draft the viewer may not see (a private mailbox's existence is not confirmed). */
export async function act(db: SupabaseClient, viewer: Viewer, orgIds: string[], id: string, action: Action, mailbox: (connectionId: string) => Promise<Mailbox>, now: Date, input: ActInput = {})
  : Promise<{ status: number; body: Record<string, unknown> }> {
  // the held-draft columns arrive with hub_252; before it, the row is read without them (no row is pending then)
  let { data: r, error: rErr } = await db.from('hub_drafts').select(`${ROW_COLS}, ${HELD_COLS}`).eq('id', id).maybeSingle()
  if (rErr) ({ data: r } = await db.from('hub_drafts').select(ROW_COLS).eq('id', id).maybeSingle())
  const row = r as any
  if (!row || !orgIds.includes(row.org_id)) return { status: 404, body: { error: 'Not found.' } }
  const boxes = await visibleBoxes(db, viewer, [row.org_id])
  let box = boxes.get(row.connection_id)
  if (!box) return { status: 404, body: { error: 'Not found.' } }
  const iso = now.toISOString()
  const reviewed = { reviewed_at: iso, reviewed_by: viewer.userId, updated_at: iso }
  const link = (msgId: string | null) => draftUrl(box!.email_address, msgId, row.gmail_thread_id)

  // ── Learning tab: pin and retire a lesson ──
  if (action === 'pin' || action === 'unpin' || action === 'retire' || action === 'restore') {
    if (!row.lesson) return { status: 409, body: { error: 'This draft has no lesson.' } }
    const patch = action === 'pin' ? { is_pinned: true, retired_at: null } : action === 'unpin' ? { is_pinned: false }
      : action === 'retire' ? { is_pinned: false, retired_at: iso } : { retired_at: null }
    const { error } = await db.from('hub_drafts').update({ ...patch, updated_at: iso }).eq('id', id)
    if (error) return { status: error.code === '42703' || error.code === 'PGRST204' ? 503 : 500, body: { error: error.code === '42703' || error.code === 'PGRST204' ? 'Pin and Retire need hub_247, which is not applied yet.' : 'The lesson could not be updated.' } }
    return { status: 200, body: { ok: true, ...patch } }
  }

  const allowed = action === 'reject' ? [...OPEN, 'pending', 'needs_person'] : [...OPEN, 'pending']
  if (!allowed.includes(row.status)) return { status: 409, body: { error: `This draft is already ${row.status}.` } }

  // one draft per email: acting on it closes any other held draft of the same email (older duplicates)
  const onMail = row.source_table === 'hub_mail_messages' && !!row.source_id
  const copies = onMail ? (await loadCopies(db, [row.source_id], Array.from(boxes.keys()))).get(row.source_id) ?? [] : []
  const closeOthers = () => closeHeldDrafts(db, copies.map((c) => c.id).filter((c) => c !== row.source_id), viewer.userId, now)

  // a held draft moves to the mailbox it will be sent from (send-copy.ts) before it is used
  if (row.status === 'pending' && (action === 'approve' || action === 'edit' || action === 'redraft') && copies.length > 1) {
    const { data: s } = await db.from('hub_drafts').select('draft_shape').eq('id', id).maybeSingle()
    const send = await sendCopy(db, { ...row, draft_shape: (s as any)?.draft_shape }, copies, Array.from(boxes.values()), viewer.userId, row.org_id)
    if (send.move) {
      const to = { connection_id: send.move.connection_id, source_id: send.move.id, gmail_thread_id: send.move.gmail_thread_id }
      const { data: upd, error } = await db.from('hub_drafts').update({ ...to, body: send.body, updated_at: iso }).eq('id', id).eq('status', 'pending').select('id')
      if (!error && ((upd ?? []) as any[]).length) {
        Object.assign(row, to, { body: send.body })
        box = boxes.get(row.connection_id)!
      }
    }
  }
  const sendBox = async () => {
    const { data: s } = await db.from('hub_drafts').select('draft_shape').eq('id', id).maybeSingle()
    const v = (s as any)?.draft_shape?.send_box
    return v ? { send_box: v } : {}
  }

  // ── a draft held in the Hub: Approve is the only path to Gmail ──
  if (row.status === 'pending' && action === 'approve') {
    const to = String(row.to_header ?? '').trim()
    if (!to || !row.body) return { status: 409, body: { error: 'This draft has no text or no recipient. Redraft it, or reply in Gmail.' } }
    if (row.source_table !== 'hub_mail_messages') return { status: 409, body: { error: 'This draft cannot be saved to Gmail.' } }
    const { data: m } = await db.from('hub_mail_messages').select(MESSAGE_COLUMNS).eq('id', row.source_id).maybeSingle()
    if (!m) return { status: 409, body: { error: 'The email for this draft is no longer in the Hub.' } }
    let made: { draftId: string; messageId: string | null }
    let gmail: Mailbox['gmail']
    try {
      const mb = await mailbox(row.connection_id)
      gmail = mb.gmail
      const orig = await mb.read((m as any).gmail_message_id)   // for In-Reply-To and References; the body stays in memory
      const mime = buildReplyMime({ from: box.email_address, to, cc: row.cc_header ?? null, subject: row.subject || replySubject(orig.subject), text: String(row.body),
        inReplyTo: orig.rfcMessageId ?? null, references: orig.references ?? null })
      made = await createDraft(gmail, mime, row.gmail_thread_id)
    } catch {
      return { status: 502, body: { error: 'Gmail did not save the draft. It is still held in the Hub with its text; try Approve again.' } }
    }
    const { data: upd, error } = await db.from('hub_drafts').update({ status: 'approved', gmail_draft_id: made.draftId, gmail_draft_message_id: made.messageId, ...reviewed })
      .eq('id', id).eq('status', 'pending').select('id')
    if (error || !((upd ?? []) as any[]).length) {
      await deleteDraft(gmail, made.draftId).catch(() => undefined)   // the Hub row did not move: no stray Gmail draft
      return { status: error ? 500 : 409, body: { error: 'The draft changed while you were approving it. Nothing was saved to Gmail; reload and try again.' } }
    }
    await closeOthers()
    return { status: 200, body: { status: 'approved', url: link(made.messageId) } }
  }

  if (row.status === 'pending' && action === 'edit') {
    // saved in the Hub only; Gmail is not called
    const text = editText(input.text)
    if (text.length < EDIT_MIN || text.length > EDIT_MAX) return { status: 400, body: { error: 'The draft text is empty or too long.' } }
    let toHeader: string = row.to_header, ccHeader: string | null = row.cc_header ?? null
    if (input.to !== undefined) {
      const l = parseMailboxList(typeof input.to === 'string' ? input.to : '')
      if (!l.length || l.length > 20) return { status: 400, body: { error: 'To needs at least one email address (at most 20).' } }
      toHeader = formatList(l)
    }
    if (input.cc !== undefined) {
      const l = parseMailboxList(typeof input.cc === 'string' ? input.cc : '')
      if (l.length > 50) return { status: 400, body: { error: 'Cc takes at most 50 addresses.' } }
      ccHeader = l.length ? formatList(l) : null
    }
    const { data: upd, error } = await db.from('hub_drafts').update({ body: text, to_header: toHeader, cc_header: ccHeader, draft_shape: { ...shapeOf(text), edited: true, ...(await sendBox()) }, updated_at: iso })
      .eq('id', id).eq('status', 'pending').select('id')
    if (error || !((upd ?? []) as any[]).length) return { status: error ? 500 : 409, body: { error: 'Your changes could not be saved.' } }
    return { status: 200, body: { status: 'pending' } }
  }

  if (action === 'approve') {
    const { error } = await db.from('hub_drafts').update({ status: 'approved', ...reviewed }).eq('id', id)
    if (error) return { status: 500, body: { error: 'The draft could not be updated.' } }
    await closeOthers()
    return { status: 200, body: { status: 'approved', url: link(row.gmail_draft_message_id ?? null) } }
  }

  if (action === 'reject') {
    // a draft needs a reason chip; dismissing a needs-a-person row may leave it out
    const lesson = input.chip === undefined && row.status === 'needs_person' ? null : rejectLesson(input.chip, input.line)
    if (lesson === null && !(input.chip === undefined && row.status === 'needs_person')) {
      return { status: 400, body: { error: 'Choose a reason. The optional line must be under 200 characters, on one line, with no @.' } }
    }
    // a held draft was never in Gmail: nothing to delete there
    if (row.status !== 'pending' && row.gmail_draft_id) await deleteDraft((await mailbox(row.connection_id)).gmail, row.gmail_draft_id)
    const { error } = await db.from('hub_drafts').update({ status: 'rejected', ...(lesson ? { lesson } : {}), ...reviewed }).eq('id', id)
    if (error) return { status: 500, body: { error: 'The draft could not be updated.' } }
    await closeOthers()
    return { status: 200, body: { status: 'rejected', url: null, lesson } }
  }

  if (action === 'edit') {
    // "Approve my version": the same Gmail draft gets the person's text (drafts.update). Never sent.
    const text = editText(input.text)
    if (text.length < EDIT_MIN || text.length > EDIT_MAX) return { status: 400, body: { error: 'The draft text is empty or too long.' } }
    const gmail = (await mailbox(row.connection_id)).gmail
    const live = await getDraft(gmail, row.gmail_draft_id)
    if (!live) return { status: 409, body: { error: 'This draft is no longer in Gmail. It was sent or deleted there.' } }
    const raw = buildReplyMime({ from: live.from || box.email_address, to: live.to, cc: live.cc, subject: live.subject || replySubject(null), text, inReplyTo: live.inReplyTo, references: live.references })
    const made = await updateDraft(gmail, row.gmail_draft_id, raw, live.threadId ?? row.gmail_thread_id)
    const msgId = made.messageId ?? row.gmail_draft_message_id ?? null
    const { error } = await db.from('hub_drafts').update({ status: 'edited', gmail_draft_message_id: msgId, draft_shape: { ...shapeOf(text), edited: true }, ...reviewed }).eq('id', id)
    if (error) return { status: 500, body: { error: 'Gmail has your version, but the Hub could not mark it edited.' } }
    return { status: 200, body: { status: 'edited', url: link(msgId) } }
  }

  // ── redraft: compose again for the same message, with the note ──
  const note = personLine(input.note)
  if (note === undefined) return { status: 400, body: { error: 'The note must be under 200 characters, on one line, with no @.' } }
  if (!input.model || row.source_table !== 'hub_mail_messages') return { status: 409, body: { error: 'This draft cannot be redrafted.' } }
  const { data: m } = await db.from('hub_mail_messages').select(MESSAGE_COLUMNS).eq('id', row.source_id).maybeSingle()
  if (!m) return { status: 409, body: { error: 'The email for this draft is no longer in the Hub.' } }
  const mb = await mailbox(row.connection_id)
  const msg = await mb.read((m as any).gmail_message_id)   // body in memory only
  const { data: c } = row.contact_id ? await db.from('contacts').select('first_name').eq('id', row.contact_id).maybeSingle() : { data: null }
  const firstName = (c as any)?.first_name ?? null
  const signer = await signerFor(db, row.org_id, box.owner_user_id ?? null)
  // the recipients: a held draft keeps its stored To and Cc; a Gmail draft is rebuilt as a reply-all (ruling 14)
  const held = row.status === 'pending'
  const rcpt = held ? null : replyAllRecipients({ ...msg, fromAddress: msg.fromAddress ?? (m as any).from_address }, await ownAddresses(db, row.org_id))
  const names = held ? replyNames(parseMailboxList(row.to_header), parseMailboxList(row.cc_header)) : replyNames(rcpt!.to, rcpt!.cc)
  const out: ComposeOut = await compose(input.model, 'support', { fromName: msg.fromName, fromAddress: msg.fromAddress, subject: msg.subject, body: msg.body, firstName, note,
      category: (m as any).category ?? null, signer, extra: await composeExtras(db, row.org_id, (m as any).category ?? null, box.owner_user_id ?? null), recipients: names }, await loadVoice(db, row.org_id))
  // no usable reply: the current draft is kept
  if (!out.ok) return { status: 422, body: { error: 'The redraft did not produce a usable reply. The current draft is unchanged.' } }
  if (held) {
    // replaces the stored text only; Gmail is not written
    const { data: upd, error } = await db.from('hub_drafts').update({ body: out.draft.body, draft_shape: { ...shapeOf(out.draft.body, firstName, signer), ...(await sendBox()) }, updated_at: iso })
      .eq('id', id).eq('status', 'pending').select('id')
    if (error || !((upd ?? []) as any[]).length) return { status: error ? 500 : 409, body: { error: 'The new draft could not be saved.' } }
    return { status: 200, body: { status: 'pending' } }
  }
  const raw = buildReplyMime({ from: box.email_address, to: rcpt!.toHeader, cc: rcpt!.ccHeader, subject: replySubject(msg.subject), text: out.draft.body,
    inReplyTo: msg.rfcMessageId ?? null, references: msg.references ?? null })
  const made = await createDraft(mb.gmail, raw, row.gmail_thread_id)
  if (row.gmail_draft_id) await deleteDraft(mb.gmail, row.gmail_draft_id)
  const { error } = await db.from('hub_drafts').update({ status: 'drafted', gmail_draft_id: made.draftId, gmail_draft_message_id: made.messageId, reason: null,
    draft_shape: shapeOf(out.draft.body, firstName, signer), reviewed_at: null, reviewed_by: null, updated_at: iso }).eq('id', id)
  if (error) return { status: 500, body: { error: 'Gmail has the new draft, but the Hub could not record it.' } }
  return { status: 200, body: { status: 'drafted', url: link(made.messageId) } }
}
