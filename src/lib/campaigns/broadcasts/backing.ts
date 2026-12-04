// src/lib/campaigns/broadcasts/backing.ts
// Server-side setup for a broadcast: its backing one-step funnel campaign, draft edits, and the audience lists.
//
// The backing campaign has the shape POST /api/marketing/smart-lists/broadcast already makes (a draft
// funnel_campaigns row, a sequences row with campaign_id, one email step through checkSteps), with two deliberate
// differences: funnel_campaigns.sequence_id and smart_list_id stay NULL. enroll() then never creates a sequence
// enrollment for it and enroll-list refuses it, so the generic engine can never send this copy a second time, even
// if someone set the campaign Active on the Campaigns page. Only the broadcast engine sends it.
import type { SupabaseClient } from '@supabase/supabase-js'
import { checkSteps } from '@/lib/marketing/validate/sequence'
import { teamMemberId } from '@/lib/marketing/team-member'
import { loadFacts } from '@/lib/marketing/smart-lists/load'
import { members, type Definition } from '@/lib/marketing/smart-lists/match'
import { bookingTagSpaced, hasLeadConnectorLink, unsupportedTags } from './rules'
import { stepIdFromRef, stepRef } from './supabase-store'
import type { Broadcast, BroadcastKind } from './types'

const EM_DASH = String.fromCharCode(0x2014)
export const BACKING_TAG = ' [hub_broadcast]'

export type Problem = { ok: false; message: string; status?: number }

export interface DraftInput {
  name?: unknown
  kind?: unknown
  smart_list_id?: unknown
  exclude_smart_list_id?: unknown
  subject?: unknown
  body?: unknown
  batch_size?: unknown
  preview_text?: unknown
}

/** The longest preview line kept: inboxes show roughly the first 90 to 140 characters. */
export const PREVIEW_MAX = 150

/** Checks a draft's fields. Every message is for a person on the screen. */
export function checkDraft(i: DraftInput): { ok: true; v: { name: string; kind: BroadcastKind; subject: string; body: string; batch_size: number; preview_text: string | null } } | Problem {
  const name = typeof i.name === 'string' ? i.name.trim() : ''
  if (!name) return { ok: false, message: 'Give the broadcast a name.' }
  const kind: BroadcastKind = i.kind === 'newsletter' ? 'newsletter' : 'one_off'
  const subject = typeof i.subject === 'string' ? i.subject.trim() : ''
  const body = typeof i.body === 'string' ? i.body : ''
  const step = checkSteps([{ channel: 'email', subject, body, kind: 'marketing', delay_minutes: 0 }], new Set())
  if (!step.ok) return { ok: false, message: step.message.replace('Step 1', 'The broadcast') }
  const bad = unsupportedTags(subject, body)
  if (bad.length) return { ok: false, message: `A broadcast can only fill {{first_name}}, {{last_name}}, {{email}}, {{phone}}, {{org_name}} and {{discovery_booking_url}}. Remove ${bad.map((t) => `{{${t}}}`).join(', ')}.` }
  if (bookingTagSpaced(subject, body)) return { ok: false, message: 'Write {{discovery_booking_url}} with no spaces inside the braces.' }
  if (hasLeadConnectorLink(subject, body)) return { ok: false, message: 'Booking links come from the University. Remove the leadconnectorhq.com link and use {{discovery_booking_url}} instead.' }
  if (`${name}${subject}${body}`.includes(EM_DASH)) return { ok: false, message: 'Replace the long dash with a comma, a colon or a full stop.' }
  const n = Number(i.batch_size ?? 300)
  if (!Number.isInteger(n) || n < 1 || n > 500) return { ok: false, message: 'A batch is between 1 and 500 people.' }
  const preview = typeof i.preview_text === 'string' ? i.preview_text.trim() : ''
  if (preview.length > PREVIEW_MAX) return { ok: false, message: `Keep the preview text to ${PREVIEW_MAX} characters or fewer.` }
  if (/\{\{/.test(preview)) return { ok: false, message: 'The preview text cannot use merge tags. Write it as plain words.' }
  if (preview.includes(EM_DASH)) return { ok: false, message: 'Replace the long dash with a comma, a colon or a full stop.' }
  return { ok: true, v: { name, kind, subject, body, batch_size: n, preview_text: preview || null } }
}

async function listOk(db: SupabaseClient, orgId: string, id: unknown, what: string): Promise<string | null | Problem> {
  if (id === null || id === undefined || id === '') return null
  const { data } = await db.from('smart_lists').select('id, archived_at').eq('id', String(id)).eq('org_id', orgId).maybeSingle()
  if (!data || (data as any).archived_at) return { ok: false, message: `The ${what} was not found in this organization, or it is archived.` }
  return (data as any).id
}

/** True once hub_259 is applied: hub_broadcasts has its preview_text column. Until then preview text is refused. */
async function previewReady(db: SupabaseClient): Promise<boolean> {
  const { error } = await db.from('hub_broadcasts').select('preview_text').limit(1)
  return !error
}
const PREVIEW_NOT_READY: Problem = { ok: false, message: 'Preview text is not switched on yet (migration hub_259). Leave it empty for now.' }

/** Creates the backing campaign, its sequence and step, then the hub_broadcasts row pointing at them. */
export async function createBroadcast(db: SupabaseClient, orgId: string, userId: string, input: DraftInput): Promise<{ ok: true; id: string } | Problem> {
  const c = checkDraft(input)
  if (!c.ok) return c
  const list = await listOk(db, orgId, input.smart_list_id, 'smart list')
  if (list && typeof list === 'object') return list
  const ex = await listOk(db, orgId, input.exclude_smart_list_id, 'exclude list')
  if (ex && typeof ex === 'object') return ex
  if (!list) return { ok: false, message: 'Choose the smart list to send to.' }
  if (ex && ex === list) return { ok: false, message: 'The exclude list must be a different list.' }
  if (c.v.preview_text && !(await previewReady(db))) return PREVIEW_NOT_READY

  const fail: Problem = { ok: false, message: 'The broadcast could not be saved. Try again in a moment.', status: 500 }
  const { data: camp, error: cErr } = await db.from('funnel_campaigns').insert({
    org_id: orgId, name: `Broadcast: ${c.v.name}`, description: `Backs a Hub broadcast; sent only by the broadcast engine.${BACKING_TAG}`,
    status: 'draft', live_enabled: false, created_by: userId,
  }).select('id').single()
  if (cErr || !camp) return fail
  const { data: seq, error: sErr } = await db.from('sequences')
    .insert({ org_id: orgId, name: `Broadcast: ${c.v.name}`, campaign_id: camp.id, created_by: await teamMemberId(db, orgId, userId), is_active: false })
    .select('id').single()
  if (sErr || !seq) return fail
  const step = checkSteps([{ channel: 'email', subject: c.v.subject, body: c.v.body, kind: 'marketing', delay_minutes: 0 }], new Set())
  if (!step.ok) return fail
  const { data: st, error: stErr } = await db.from('sequence_steps').insert({ ...step.rows[0], sequence_id: seq.id }).select('id').single()
  if (stErr || !st) return fail
  const { data: b, error: bErr } = await db.from('hub_broadcasts').insert({
    org_id: orgId, name: c.v.name, kind: c.v.kind, smart_list_id: list, exclude_smart_list_id: ex ?? null,
    subject: c.v.subject, body_ref: stepRef(st.id), batch_size: c.v.batch_size, campaign_id: camp.id, created_by: userId,
    ...(c.v.preview_text ? { preview_text: c.v.preview_text } : {}),
  }).select('id').single()
  if (bErr || !b) return fail
  return { ok: true, id: b.id }
}

/**
 * Edits a draft (draft or dry_run). A completed dry run no longer describes the copy, so the broadcast goes back
 * to draft and its dry run is marked not complete.
 */
export async function updateDraft(db: SupabaseClient, b: Broadcast, input: DraftInput): Promise<{ ok: true } | Problem> {
  if (b.status !== 'draft' && b.status !== 'dry_run') return { ok: false, message: 'Only a draft can be edited.' }
  const c = checkDraft(input)
  if (!c.ok) return c
  const list = await listOk(db, b.org_id, input.smart_list_id, 'smart list')
  if (list && typeof list === 'object') return list
  const ex = await listOk(db, b.org_id, input.exclude_smart_list_id, 'exclude list')
  if (ex && typeof ex === 'object') return ex
  if (!list) return { ok: false, message: 'Choose the smart list to send to.' }
  if (ex && ex === list) return { ok: false, message: 'The exclude list must be a different list.' }
  // after hub_259 the field is always written, so it can be cleared; before it, only an empty preview is accepted
  const previewCol = await previewReady(db)
  if (c.v.preview_text && !previewCol) return PREVIEW_NOT_READY
  const stepId = stepIdFromRef(b.body_ref)
  if (!stepId) return { ok: false, message: 'This broadcast has lost its message. Make a new one.', status: 500 }
  const { error: stErr } = await db.from('sequence_steps').update({ subject: c.v.subject, body: c.v.body }).eq('id', stepId)
  if (stErr) return { ok: false, message: 'The message could not be saved. Try again in a moment.', status: 500 }
  const { data, error } = await db.from('hub_broadcasts').update({
    name: c.v.name, kind: c.v.kind, smart_list_id: list, exclude_smart_list_id: ex ?? null, subject: c.v.subject, batch_size: c.v.batch_size,
    ...(previewCol ? { preview_text: c.v.preview_text } : {}),
    status: 'draft', dry_run_result: b.dry_run_result ? { ...b.dry_run_result, completed_at: null } : null, updated_at: new Date().toISOString(),
  }).eq('id', b.id).in('status', ['draft', 'dry_run']).select('id')
  if (error || data?.length !== 1) return { ok: false, message: 'The broadcast changed meanwhile. Reload the page.', status: 409 }
  return { ok: true }
}

/** The list's members and the exclude list's members, with the existing loader and members(). */
export async function resolveLists(db: SupabaseClient, b: Broadcast): Promise<{ ok: true; members: Array<{ contact_id: string; email: string | null }>; excluded: Array<{ contact_id: string; email: string | null }> } | Problem> {
  if (!b.smart_list_id) return { ok: false, message: 'Choose the smart list to send to.' }
  const ids = [b.smart_list_id, b.exclude_smart_list_id].filter(Boolean) as string[]
  const { data: lists } = await db.from('smart_lists').select('id, definition, archived_at').eq('org_id', b.org_id).in('id', ids)
  const main = (lists ?? []).find((l: any) => l.id === b.smart_list_id)
  if (!main || (main as any).archived_at) return { ok: false, message: 'The list this broadcast targets is archived or gone. Choose another.' }
  const exl = b.exclude_smart_list_id ? (lists ?? []).find((l: any) => l.id === b.exclude_smart_list_id) : null
  if (b.exclude_smart_list_id && !exl) return { ok: false, message: 'The exclude list is gone. Choose another or clear it.' }
  const facts = await loadFacts(db, b.org_id)
  const now = Date.now()
  const pick = (d: Definition) => members(d, facts, now).map((f) => ({ contact_id: f.contact_id, email: f.email }))
  return { ok: true, members: pick((main as any).definition), excluded: exl ? pick((exl as any).definition) : [] }
}
