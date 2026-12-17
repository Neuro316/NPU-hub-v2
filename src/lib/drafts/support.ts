// src/lib/drafts/support.ts
// Reply drafts (Running List q10, Cameron's decision 2026-11-18; every email a person would answer, Shane 2026-11-23).
// Server only (service role). For each recent hub_mail_messages row triaged lead or participant_support (the default
// AUTO_DRAFT_CATEGORIES, Shane 2026-11-23; org_settings 'hub_drafts_mode' "auto": [...] replaces it for an org, [] meaning
// on demand only), in an org whose org_settings 'hub_drafts_mode' is 'on', and only when ALL hold
// (plan B2 and A1):
//   - no hub_drafts row for that message yet (one draft per message, ever)
//   - the sender is not ours (a connected mailbox, @neuroprogeny.com) and not an automated sender
//   - nobody has replied in that thread from that mailbox since it arrived (hub_mail_sent)
//   - triage did not mark it priority low ("no action needed")
//   - read from Gmail now, in memory only: not a thank-you with nothing to answer
// it composes a reply-all (ruling 14: To the Reply-To or the sender, Cc everyone else on the email except our own
// mailboxes), signed with the first name of the owner of the mailbox the email arrived in, and HOLDS IT IN THE HUB
// (ruling 15, hub_252): a hub_drafts row with status 'pending' and the draft's subject, body, To and Cc. No Gmail call is
// made here. Approve in the review pane (review.ts) saves it as a Gmail draft in the original thread. The Hub never sends.
// Ruling 13 (inbox learning, Cameron 2026-12-01): no topic rules. Any email from a real person that might need a reply is
// drafted, whatever it is about; the prompt carries one care line (rules.CAREFUL_LINE).
//
// draftOnDemand runs the SAME pipeline (draftMessage) for one message, from the review pane's Draft a reply: superadmin,
// the mailbox rule (loadVisible), drafting mode on, any category (the "auto" list and priority do not apply).
// Every draft keeps kind 'support'.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ModelClient } from '@/lib/agent/model'
import type { MessageForTriage } from '@/lib/mail/gmail'
import { listVisible, loadVisible } from '@/lib/mail/google'
import type { StaffContext } from '@/lib/api-guard'
import { compose, loadVoice, type Voice } from './compose'
import type { GmailCall } from './gmail-drafts'
import { replyAllRecipients, replyNames } from './recipients'
import { addressedTo, emailDone, loadCopies, type CopyRow } from '@/lib/mail/email-group'
import { DEFAULT_SIGNER, autoCategories, draftsOn, replySubject, senderSkip, shapeOf, type SkipReason } from './rules'

export const LOOKBACK_HOURS = 72
export const MAX_PER_RUN = 10
/** The ONLY columns read from hub_mail_messages: no subject, no summary, no body (the body is read from Gmail in memory). */
export const MESSAGE_COLUMNS = 'id, connection_id, gmail_message_id, gmail_thread_id, from_address, received_at, category'

export interface Mailbox { gmail: GmailCall; read: (gmailMessageId: string) => Promise<MessageForTriage> }
export interface SupportDeps {
  db: SupabaseClient
  orgId: string
  now: number
  model: ModelClient
  /** the Gmail access of ONE connection, by its id (its own token) */
  mailbox: (connectionId: string) => Promise<Mailbox>
}
export interface SupportOut { mode: 'on' | 'off'; drafted: number; needs_person: number; skipped: Record<string, number>; failed: number }

const fail = (what: string, e: { code?: string } | null) => new Error(`${what}: ${e?.code ?? 'unknown'}`)
const lower = (s: unknown) => String(s ?? '').trim().toLowerCase()
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** org_settings 'hub_drafts_mode', one query: whether drafting is on, and the categories the cron drafts (autoCategories). */
export async function draftsSetting(db: SupabaseClient, orgId: string): Promise<{ mode: 'on' | 'off'; auto: string[] }> {
  const { data, error } = await db.from('org_settings').select('setting_value').eq('org_id', orgId).eq('setting_key', 'hub_drafts_mode').maybeSingle()
  if (error) return { mode: 'off', auto: [] }
  const raw = (data as any)?.setting_value
  return { mode: draftsOn(raw) ? 'on' : 'off', auto: autoCategories(raw) }
}
export async function draftsMode(db: SupabaseClient, orgId: string): Promise<'on' | 'off'> {
  return (await draftsSetting(db, orgId)).mode
}

async function record(db: SupabaseClient, row: Record<string, unknown>): Promise<boolean> {
  const { error } = await db.from('hub_drafts').insert(row)
  if (error?.code === '23505') return false
  if (error) throw fail('hub_drafts write', error)
  return true
}

/** The first name of a mailbox's owner: their team_profiles display_name in the org, else profiles full_name. */
export async function signerFor(db: SupabaseClient, orgId: string, ownerUserId: string | null | undefined): Promise<string> {
  if (!ownerUserId) return DEFAULT_SIGNER
  const first = (s: unknown) => String(s ?? '').trim().split(/\s+/)[0] ?? ''
  const { data: tp } = await db.from('team_profiles').select('display_name').eq('org_id', orgId).eq('user_id', ownerUserId).maybeSingle()
  const fromTeam = first((tp as any)?.display_name)
  if (fromTeam) return fromTeam
  const { data: p } = await db.from('profiles').select('full_name').eq('id', ownerUserId).maybeSingle()
  return first((p as any)?.full_name) || DEFAULT_SIGNER
}

/**
 * The facts a task may use, built by code: for a lead and for scheduling, the org's booking links (hub_resources, kind
 * booking_link); for scheduling, the mailbox owner's allowed windows from the Rules page (hub_sched_category_windows and
 * hub_sched_settings, the tables the scheduling route reads, owner_user_id = the owner).
 */
export async function composeExtras(db: SupabaseClient, orgId: string, category: string | null, ownerUserId: string | null): Promise<string | null> {
  if (category !== 'lead' && category !== 'scheduling') return null
  const parts: string[] = []
  const { data: links } = await db.from('hub_resources').select('name, url').eq('org_id', orgId).eq('kind', 'booking_link').is('archived_at', null).limit(5)
  const ls = ((links ?? []) as any[]).filter((l) => typeof l.url === 'string' && /^https:\/\//.test(l.url))
  parts.push(ls.length ? 'Booking links (offer the discovery call link to a lead):\n' + ls.map((l) => `- ${String(l.name ?? 'Booking link').slice(0, 80)}: ${l.url}`).join('\n')
    : 'No booking link is set up: say the calendar link will follow, never invent one.')
  if (category === 'scheduling' && ownerUserId) {
    const [{ data: wins }, { data: st }] = await Promise.all([
      db.from('hub_sched_category_windows').select('category, day_kind, start_time, end_time').eq('owner_user_id', ownerUserId).order('category'),
      db.from('hub_sched_settings').select('timezone').eq('owner_user_id', ownerUserId).maybeSingle(),
    ])
    const tz = String((st as any)?.timezone ?? 'America/New_York')
    const hm = (t: unknown) => String(t ?? '').slice(0, 5)
    const ws = ((wins ?? []) as any[]).map((w) => `- ${String(w.category).replace(/_/g, ' ')}, ${String(w.day_kind).replace(/_/g, ' ')} days: ${hm(w.start_time)} to ${hm(w.end_time)}`)
    parts.push(ws.length ? `Allowed meeting windows from the Rules page (times in ${tz}; offer two or three times inside the window for that kind of meeting, never more than three):\n${ws.join('\n')}`
      : 'No meeting windows are set on the Rules page: offer the booking link instead of times.')
  }
  return parts.join('\n\n')
}

interface Box { id: string; email_address: string; owner_user_id: string | null; status: string }
/** One org's mailboxes, our addresses, and the voice and signers, loaded once and shared by every message. */
export interface Env { orgId: string; boxes: Map<string, Box>; ours: string[]; voice: Voice | null; signers: Map<string, string> }
export async function orgEnv(db: SupabaseClient, orgId: string): Promise<Env> {
  const { data: boxes, error } = await db.from('hub_mail_connections').select('id, email_address, status, owner_user_id').eq('org_id', orgId)
  if (error) throw fail('hub_mail_connections', error)
  const all = (boxes ?? []) as Box[]
  return { orgId, boxes: new Map(all.filter((b) => b.status === 'active').map((b) => [b.id, b])), ours: all.map((b) => lower(b.email_address)), voice: null, signers: new Map() }
}

/** Why this message gets no draft before any Gmail or model call, or null. */
export async function screen(db: SupabaseClient, m: any, env: Env): Promise<SkipReason | null> {
  const who = senderSkip(m.from_address, env.ours)
  if (who) return who
  const { data: replied } = await db.from('hub_mail_sent').select('id').eq('connection_id', m.connection_id).eq('gmail_thread_id', m.gmail_thread_id)
    .gt('sent_at', m.received_at).limit(1)
  return replied?.length ? 'already_replied' : null
}

export interface OneOut { status: 'pending' | 'skipped'; reason: string | null }

/** The pipeline for ONE message (cron and Draft a reply alike). The thanks-only skip runs in compose, before any model
 *  call. The draft is held in the Hub (status 'pending'): Gmail is read (the email) but never written here. Throws a
 *  short code on a Gmail read or model failure. pre.existing: the id of this message's needs_person row (Draft a reply on
 *  an email flagged by the old topic rules): it is updated in place, not inserted. */
export async function draftMessage(d: SupportDeps, m: any, env: Env, pre: { mb: Mailbox; msg: MessageForTriage; existing?: string | null; sendBox?: string | null } | null = null): Promise<OneOut> {
  const { db } = d
  const box = env.boxes.get(m.connection_id)!
  const base = { org_id: env.orgId, connection_id: m.connection_id, gmail_thread_id: m.gmail_thread_id, kind: 'support', source_table: 'hub_mail_messages', source_id: m.id }
  const mb = pre?.mb ?? await d.mailbox(m.connection_id)
  const msg = pre?.msg ?? await mb.read(m.gmail_message_id)   // body in memory only
  const { data: c } = await db.from('contacts').select('id, first_name').eq('org_id', env.orgId).ilike('email', lower(m.from_address).replace(/[\\%_]/g, (x) => '\\' + x)).is('merged_into_id', null).limit(1)
  const contact = (c as any[] | null)?.[0] ?? null
  env.voice = env.voice ?? await loadVoice(db, env.orgId)
  const ownerKey = box.owner_user_id ?? ''
  if (!env.signers.has(ownerKey)) env.signers.set(ownerKey, await signerFor(db, env.orgId, box.owner_user_id))
  const signer = env.signers.get(ownerKey)!
  const category = m.category ?? null
  const extra = await composeExtras(db, env.orgId, category, box.owner_user_id)
  const rcpt = replyAllRecipients({ ...msg, fromAddress: msg.fromAddress ?? m.from_address }, env.ours)
  const r = await compose(d.model, 'support', { fromName: msg.fromName, fromAddress: msg.fromAddress, subject: msg.subject, body: msg.body, firstName: contact?.first_name ?? null,
    category, signer, extra, recipients: replyNames(rcpt.to, rcpt.cc) }, env.voice)
  const existing = pre?.existing ?? null
  if (!r.ok) {
    if (existing) return { status: 'skipped', reason: r.skip }   // the old needs_person row stays as it is
    await record(db, { ...base, contact_id: contact?.id ?? null, status: 'skipped', reason: r.skip })
    return { status: 'skipped', reason: r.skip }
  }
  // held in the Hub until Approve (ruling 15): no Gmail draft yet
  const held = { status: 'pending', gmail_draft_id: null, gmail_draft_message_id: null, reason: null,
    subject: replySubject(msg.subject).slice(0, 998), body: r.draft.body, to_header: rcpt.toHeader, cc_header: rcpt.ccHeader || null,
    draft_shape: { ...shapeOf(r.draft.body, contact?.first_name ?? null, signer), ...(pre?.sendBox ? { send_box: pre.sendBox } : {}) } }
  let ok: boolean
  if (existing) {
    // only while it is still needs_person: a concurrent action wins
    const { data: upd, error } = await db.from('hub_drafts').update({ ...held, contact_id: contact?.id ?? null, updated_at: new Date(d.now).toISOString() })
      .eq('id', existing).eq('status', 'needs_person').select('id')
    if (error) throw fail('hub_drafts write', error)
    ok = ((upd ?? []) as any[]).length > 0
  } else {
    ok = await record(db, { ...base, contact_id: contact?.id ?? null, ...held })
  }
  if (!ok) return { status: 'skipped', reason: 'already_drafted' }
  return { status: 'pending', reason: null }
}

/** Why no copy of this email gets a draft: answered from any mailbox that got it, or the sender rule. */
async function screenEmail(db: SupabaseClient, copies: any[], env: Env): Promise<SkipReason | null> {
  for (const c of copies) {
    const why = await screen(db, c, env)
    if (why) return why
  }
  return null
}

/**
 * The email's one draft goes on the copy in the mailbox it was addressed to (To before Cc). send_box is kept on the
 * draft: that mailbox, or 'any' when two of ours were addressed (the reviewer's own mailbox is used then).
 */
async function draftEmail(d: SupportDeps, m: any, copies: any[], env: Env, existing: string | null = null): Promise<OneOut> {
  let mb = await d.mailbox(m.connection_id)
  const msg = await mb.read(m.gmail_message_id)   // body in memory only; the same email in every copy
  const sendBox = addressedTo(msg.to, msg.cc, Array.from(env.boxes.values()))
  const target = (existing ? null : copies.find((c) => c.connection_id === sendBox)) ?? m
  if (target.connection_id !== m.connection_id) mb = await d.mailbox(target.connection_id)
  return draftMessage(d, target, env, { mb, msg, existing, sendBox })
}

export async function runSupportDrafts(d: SupportDeps): Promise<SupportOut> {
  const { db, orgId, now } = d
  const setting = await draftsSetting(db, orgId)
  const out: SupportOut = { mode: setting.mode, drafted: 0, needs_person: 0, skipped: {}, failed: 0 }
  if (out.mode !== 'on') return out
  const skip = (r: SkipReason | string) => { out.skipped[r] = (out.skipped[r] ?? 0) + 1 }

  const env = await orgEnv(db, orgId)
  if (!env.boxes.size) return out
  const boxIds = Array.from(env.boxes.keys())
  const since = new Date(now - LOOKBACK_HOURS * 3_600_000).toISOString()
  if (!setting.auto.length) return out // on demand only
  // the auto list, minus what triage marked priority low ("no action needed", ruling 13)
  const { data: msgs, error: mErr } = await db.from('hub_mail_messages').select(MESSAGE_COLUMNS).in('connection_id', boxIds).in('category', setting.auto)
    .neq('priority', 'low').gte('received_at', since).order('received_at', { ascending: true }).limit(200)
  if (mErr) throw fail('hub_mail_messages', mErr)
  const list = (msgs ?? []) as any[]
  if (!list.length) return out
  const copiesOf = await loadCopies(db, list.map((m) => m.id), boxIds)
  const emailOf = (m: any): CopyRow[] => copiesOf.get(m.id) ?? [m]
  const allIds = Array.from(new Set(list.flatMap((m) => emailOf(m).map((c) => c.id))))
  const { data: done, error: dErr } = await db.from('hub_drafts').select('source_id').eq('source_table', 'hub_mail_messages').in('source_id', allIds)
  if (dErr) throw fail('hub_drafts read', dErr)
  const seen = new Set(((done ?? []) as any[]).map((r) => r.source_id as string))

  let worked = 0
  for (const m of list) {
    if (worked >= MAX_PER_RUN) break
    const copies = emailOf(m)
    // one draft per EMAIL, however many mailboxes it reached
    if (copies.some((c) => seen.has(c.id))) { skip('already_drafted'); continue }
    if (copies.length > 1 && emailDone(copies)) { skip('already_replied'); continue }
    const why = await screenEmail(db, copies, env)
    if (why) { skip(why); continue }
    worked++
    for (const c of copies) seen.add(c.id)
    try {
      const r = await draftEmail(d, m, copies, env)
      if (r.status === 'pending') out.drafted++
      else skip(r.reason ?? 'skipped')
    } catch (e: any) {
      out.failed++
      console.error(`[drafts] message ${m.id} failed: ${String(e?.code ?? e?.message ?? 'error').slice(0, 40)}`)
    }
  }
  return out
}

const SKIP_TEXT: Record<string, string> = {
  own_sender: 'This email came from one of our own addresses, so no draft was written.',
  automated_sender: 'This email came from an automated sender, so no draft was written.',
  no_sender: 'This email has no sender address to reply to.',
  already_replied: 'Someone has already replied in this thread from this mailbox.',
  already_drafted: 'This email already has a draft.',
  thanks_only: 'This reads as a thank-you with nothing to answer, so no draft was written.',
  invalid: 'The draft did not pass the checks, so it was not saved. Try again or reply in Gmail.',
}

/**
 * Draft a reply, from the review pane: the cron's pipeline for one message. Superadmin only; the mailbox rule decides
 * (a message the caller may not see is 404); drafting mode must be on (409); any category (ruling 13).
 */
export async function draftOnDemand(ctx: Pick<StaffContext, 'db' | 'userId' | 'isSuperadmin' | 'orgIds'>, messageId: unknown, deps: { model: ModelClient; mailbox: SupportDeps['mailbox']; now: number }):
  Promise<{ status: number; body: Record<string, unknown> }> {
  const { db } = ctx
  if (!ctx.isSuperadmin) return { status: 403, body: { error: 'Drafts are for superadmins.' } }
  if (typeof messageId !== 'string' || !UUID.test(messageId)) return { status: 404, body: { error: 'Not found.' } }
  const { data: m } = await db.from('hub_mail_messages').select(MESSAGE_COLUMNS).eq('id', messageId).maybeSingle()
  const box = m ? await loadVisible(ctx as StaffContext, (m as any).connection_id) : null
  if (!m || !box) return { status: 404, body: { error: 'Not found.' } }
  if ((await draftsMode(db, box.org_id)) !== 'on') return { status: 409, body: { error: 'Drafting is off for this organization, so no draft was written.' } }
  // one draft per message, ever; a needs_person row left by the old topic rules may be drafted, in place
  const env = await orgEnv(db, box.org_id)
  const visible = ((await listVisible(ctx as StaffContext)) ?? []).map((b) => b.id).filter((id) => env.boxes.has(id))
  const copies: any[] = (await loadCopies(db, [messageId], visible)).get(messageId) ?? [m]
  const { data: had } = await db.from('hub_drafts').select('id, status, source_id').eq('source_table', 'hub_mail_messages').in('source_id', copies.map((c) => c.id))
  const rows = ((had as any[] | null) ?? []).filter((r) => copies.some((c) => c.id === r.source_id))
  const prior = rows.find((r) => r.status !== 'needs_person') ?? rows[0] ?? null
  if (prior && prior.status !== 'needs_person') return { status: 409, body: { error: SKIP_TEXT.already_drafted } }
  if (!env.boxes.has((m as any).connection_id)) return { status: 409, body: { error: 'This mailbox is not connected right now. Reconnect it in Settings, Mailboxes.' } }
  // a person asked for this one: only our own address, no sender and an existing reply refuse it (a machine-looking
  // sender does not, ruling 13; that skip is for the automatic drafting)
  const why = await screenEmail(db, copies.map((c) => (c.id === messageId ? m : c)), env)
  if (why && why !== 'automated_sender') return { status: 422, body: { error: SKIP_TEXT[why] ?? 'No draft was written.' } }
  // a needs_person row is updated in place, on the copy that holds it
  const on = prior ? copies.find((c) => c.id === prior.source_id) ?? m : m
  const r = await draftEmail({ db, orgId: box.org_id, now: deps.now, model: deps.model, mailbox: deps.mailbox }, on, copies, env, prior?.id ?? null)
  if (r.status === 'pending') return { status: 200, body: { status: 'pending' } }
  return { status: 200, body: { status: null, message: SKIP_TEXT[r.reason ?? ''] ?? 'No draft was written.' } }
}
