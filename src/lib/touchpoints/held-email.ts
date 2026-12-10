// src/lib/touchpoints/held-email.ts
// hub-ops outbox 017 (Shane, Dec 5 2026, "do all"): every email follow-up draft is reviewed and sent from ONE place.
//   - there is an Inbox thread to reply in: the Inbox's Needs review tab (Shane's ruling in hub-ops inbox 010). The
//     draft is that thread's latest message's own Inbox draft (kind support, pending), exactly as followup.draftOne
//     writes one when it drafts on an Inbox message.
//   - there is none: the contact's page ("Waiting on us"), with Send and Not needed through the same send checks
//     (followup-send.ts actFollowup).
// A draft can be held in the Hub (a followup row) even though a thread exists, because the thread's message came in, or
// was drafted by the Inbox, after the follow-up was drafted. rehomeHeldEmails moves those on every run:
//   placeFor   where an open email follow-up belongs now: 'inbox' (the message has no Inbox draft and is not done: the
//              held text becomes its Inbox draft), 'covered' (the message already has an Inbox draft in review: the held
//              one would be a second draft for the same person), or 'contact' (no thread, a closed message, or a message
//              whose Inbox draft was already handled: Needs review cannot hold it)
//   rehomeHeldEmails   applies placeFor to the open held drafts; a moved or covered one becomes 'rejected' with
//              draft_shape.moved_to_inbox (the message id) and its situation links that Inbox message, so the
//              #np-follow-ups line opens it there
// A follow-up TYPE switched 'off' in org_settings hub_followup_modes is left alone (Shane, Dec 5 2026 2:23 PM CST): its
// drafts are never moved, shown or posted. An open held draft of an off type is retired by the run: status 'rejected',
// draft_shape.retired_type_off (the type) and draft_shape.retired_from_status (pending or needs_person), so a rollback
// puts back exactly those rows. Nothing is sent. Switched back to review later, new drafts follow the normal rules and
// the retired ones stay retired.
// Ids only in logs. Nothing is sent here. No Gmail or model code is reachable from this file (run.ts imports it).
import type { SupabaseClient } from '@supabase/supabase-js'
import { subjectFor } from '@/lib/comms/history'
import { REVIEW_STATUSES } from '@/lib/drafts/rules'
import { followupModes, typeOf, type FollowupMode, type FollowupType } from './rules'

const TABLE = 'hub_touchpoint_situations'
const OPEN = ['pending', 'needs_person']
export const MAX_REHOME_PER_RUN = 25
const lower = (s: unknown) => String(s ?? '').trim().toLowerCase()
const iso = (t: number) => new Date(t).toISOString()

export interface InboxMessage { id: string; connection_id: string; gmail_thread_id: string; status: string | null; owner_user_id: string | null }
export type DraftState = 'pending' | 'other' | null

/** The Inbox draft state of one message: 'pending' (held in the Hub, in Needs review), 'other' (any other status), null. */
async function draftOf(db: SupabaseClient, messageId: string): Promise<{ state: DraftState; status: string | null }> {
  const { data: d } = await db.from('hub_drafts').select('status').eq('source_table', 'hub_mail_messages').eq('source_id', messageId).eq('kind', 'support').limit(1)
  const st = ((d ?? []) as any[])[0]?.status ?? null
  return { state: st === null ? null : st === 'pending' ? 'pending' : 'other', status: st }
}

/** The latest message the person sent to one of the org's active mailboxes, and whether it has an Inbox draft. */
export async function lastInboxMessage(db: SupabaseClient, orgId: string, contactId: string): Promise<{ m: InboxMessage; draft: DraftState; draftStatus: string | null } | null> {
  const s = await subjectFor(db, contactId)
  const emails = (s?.emails ?? []).map(lower).filter((e) => e.includes('@'))
  if (!emails.length) return null
  const { data: boxes } = await db.from('hub_mail_connections').select('id, owner_user_id').eq('org_id', orgId).eq('status', 'active')
  const owners = new Map(((boxes ?? []) as any[]).map((b) => [b.id as string, b.owner_user_id ?? null]))
  if (!owners.size) return null
  const { data: msgs } = await db.from('hub_mail_messages').select('id, connection_id, gmail_thread_id, received_at, status').in('connection_id', Array.from(owners.keys()))
    .in('from_address', emails).order('received_at', { ascending: false }).limit(1)
  const m = ((msgs ?? []) as any[])[0]
  if (!m) return null
  const d = await draftOf(db, m.id)
  return { m: { ...m, owner_user_id: owners.get(m.connection_id) ?? null }, draft: d.state, draftStatus: d.status }
}

/** The message an email follow-up replies on: for inbound_no_reply the waiting email itself, else their latest one. */
async function threadMessage(db: SupabaseClient, orgId: string, sit: { kind: string; contact_id: string; detail: any }) {
  if (sit.kind === 'inbound_no_reply' && sit.detail?.message_id) {
    const { data: m } = await db.from('hub_mail_messages').select('id, connection_id, gmail_thread_id, status').eq('id', String(sit.detail.message_id)).maybeSingle()
    if (!m) return null
    const { data: box } = await db.from('hub_mail_connections').select('owner_user_id, status').eq('id', (m as any).connection_id).maybeSingle()
    if ((box as any)?.status !== 'active') return null
    const d = await draftOf(db, (m as any).id)
    return { m: { ...(m as any), owner_user_id: (box as any)?.owner_user_id ?? null } as InboxMessage, draft: d.state, draftStatus: d.status }
  }
  return lastInboxMessage(db, orgId, sit.contact_id)
}

export type Place = { to: 'inbox'; m: InboxMessage } | { to: 'covered'; m: InboxMessage } | { to: 'contact'; why: 'no_thread' | 'message_closed' | 'inbox_draft_handled' }

/** Pure: where an email follow-up belongs, from its thread message (or none). */
export function placeOf(t: { m: InboxMessage; draft: DraftState; draftStatus: string | null } | null): Place {
  if (!t || !t.m.gmail_thread_id) return { to: 'contact', why: 'no_thread' }
  if (t.m.status === 'done') return { to: 'contact', why: 'message_closed' }
  if (t.draftStatus && (REVIEW_STATUSES as readonly string[]).includes(t.draftStatus)) return { to: 'covered', m: t.m }
  if (t.draft === null) return { to: 'inbox', m: t.m }
  return { to: 'contact', why: 'inbox_draft_handled' }
}

export async function placeFor(db: SupabaseClient, orgId: string, sit: { kind: string; contact_id: string; detail: any }): Promise<Place> {
  return placeOf(await threadMessage(db, orgId, sit))
}

async function linkInbox(db: SupabaseClient, sit: any, messageId: string, now: number) {
  await db.from(TABLE).update({ detail: { ...(sit.detail ?? {}), inbox_message_id: messageId }, updated_at: iso(now) }).eq('id', sit.id)
}

export interface RehomeOut { moved: number; covered: number; stay: number; failed: number; retired: number }

/** The org's follow-up modes (org_settings hub_followup_modes); unreadable means every type is 'review'. */
export async function modesOf(db: SupabaseClient, orgId: string): Promise<Record<FollowupType, FollowupMode>> {
  const { data, error } = await db.from('org_settings').select('setting_value').eq('org_id', orgId).eq('setting_key', 'hub_followup_modes').maybeSingle()
  return followupModes(error ? null : (data as any)?.setting_value ?? null).modes
}
/** Pure: the situation kind's follow-up type is switched off. */
export const isOffKind = (kind: string, modes: Record<FollowupType, FollowupMode>): boolean => { const t = typeOf(kind); return !!t && modes[t] === 'off' }

/** Moves the open held email follow-up drafts that have an Inbox thread into Needs review (see the header). */
export async function rehomeHeldEmails(db: SupabaseClient, orgId: string, now: number, modes?: Record<FollowupType, FollowupMode>): Promise<RehomeOut> {
  const out: RehomeOut = { moved: 0, covered: 0, stay: 0, failed: 0, retired: 0 }
  const m = modes ?? await modesOf(db, orgId)
  const { data } = await db.from('hub_drafts').select('id, source_id, contact_id, status, subject, body, to_header, draft_shape')
    .eq('org_id', orgId).eq('kind', 'followup').eq('source_table', TABLE).eq('channel', 'email').in('status', OPEN)
    .order('created_at', { ascending: true }).limit(MAX_REHOME_PER_RUN)
  for (const d of (data ?? []) as any[]) {
    try {
      const { data: sit } = await db.from(TABLE).select('id, kind, contact_id, detail, cleared_at').eq('id', d.source_id).maybeSingle()
      if (!sit || (sit as any).cleared_at) { out.stay++; continue }
      // a type switched off: retired, never moved, shown or posted
      if (isOffKind((sit as any).kind, m)) {
        const { data: ret } = await db.from('hub_drafts').update({ status: 'rejected', updated_at: iso(now),
          draft_shape: { ...(d.draft_shape ?? {}), retired_type_off: typeOf((sit as any).kind), retired_from_status: d.status } }).eq('id', d.id).in('status', OPEN).select('id')
        if (((ret ?? []) as any[]).length) out.retired++
        continue
      }
      const p = await placeFor(db, orgId, sit as any)
      if (p.to === 'contact') { out.stay++; continue }
      if (p.to === 'inbox') {
        // the held text becomes the message's own Inbox draft; a needs_person row stays needs_person there too
        const { error } = await db.from('hub_drafts').insert({ org_id: orgId, kind: 'support', source_table: 'hub_mail_messages', source_id: p.m.id, contact_id: d.contact_id,
          connection_id: p.m.connection_id, gmail_thread_id: p.m.gmail_thread_id, status: d.status, reason: d.status === 'needs_person' ? 'invalid' : null,
          subject: d.subject ?? null, body: d.body ?? null, to_header: d.to_header ?? null, cc_header: null,
          draft_shape: { ...(d.draft_shape ?? {}), from_followup: d.id }, created_at: iso(now), updated_at: iso(now) })
        // 23505: the Inbox drafted it a moment ago; the held one is then covered
        if (error && error.code !== '23505') throw new Error(`inbox draft write: ${error.code ?? 'unknown'}`)
        if (!error) out.moved++
        else out.covered++
      } else out.covered++
      const { data: upd } = await db.from('hub_drafts').update({ status: 'rejected', draft_shape: { ...(d.draft_shape ?? {}), moved_to_inbox: p.m.id }, updated_at: iso(now) })
        .eq('id', d.id).in('status', OPEN).select('id')
      if (((upd ?? []) as any[]).length) await linkInbox(db, sit, p.m.id, now)
    } catch (e: any) {
      out.failed++
      console.error(`[touchpoints/held-email] ${String(d.id).slice(0, 8)}: ${String(e?.message ?? 'error').slice(0, 60)}`)
    }
  }
  return out
}

/** The situations (of these) whose email follow-up is held in the Hub and open: shown with Send and Not needed on the
 *  contact's page. Never a situation whose type is switched off. */
export async function heldEmailSituations(db: SupabaseClient, orgId: string, situations: Array<{ id: string; kind: string }>): Promise<Set<string>> {
  const modes = await modesOf(db, orgId)
  const situationIds = situations.filter((x) => !isOffKind(x.kind, modes)).map((x) => x.id)
  if (!situationIds.length) return new Set()
  const { data } = await db.from('hub_drafts').select('source_id').eq('kind', 'followup').eq('source_table', TABLE).eq('channel', 'email')
    .in('status', OPEN).in('source_id', situationIds)
  return new Set(((data ?? []) as any[]).map((r) => r.source_id as string))
}
