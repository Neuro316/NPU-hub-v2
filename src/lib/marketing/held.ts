// src/lib/marketing/held.ts
// hub-ops inbox 005 Part B (plan: hub-ops outbox 013): a funnel campaign in review (funnel_campaigns.send_mode
// 'review', the default from hub_262) does not send a live step. The engine (engine.ts) holds the step instead:
//   holdStep        ONE hub_drafts row (kind campaign_step, source the step's own message_sends row) with the person's
//                   rendered copy; the send row is recorded as skipped 'held_for_review'; the enrollment waits on the
//                   step (next_step_at null), so no later step runs before a person acts
//   sweepHeld       a held step whose campaign enrollment has ended (exit rules, a stop, a finished test drive) is
//                   rejected and its sequence enrollment completed, so nobody can send it any more
//   heldItems       the pending held steps, for the #np-follow-ups post and the campaign page
//   pendingCampaignText   the contact's pending held text, for the Conversations reply box
// approval.ts sends a held step (Send) or marks it not needed. This module imports nothing from the engine, so the
// engine can import it. Never logs an address or a body: ids and codes only.
import type { SupabaseClient } from '@supabase/supabase-js'

export const HELD = 'held_for_review'
export const DRAFT_KIND = 'campaign_step'
export const SOURCE_TABLE = 'message_sends'
export type SendMode = 'review' | 'auto'
/** Anything but 'auto' is review: a missing or unknown value never sends without a person. */
export const sendModeOf = (v: unknown): SendMode => (v === 'auto' ? 'auto' : 'review')

/** The campaign's send mode. A read error throws, so the engine retries the step and nothing is sent. */
export async function campaignSendMode(db: SupabaseClient, campaignId: string): Promise<SendMode> {
  const { data, error } = await db.from('funnel_campaigns').select('send_mode').eq('id', campaignId).maybeSingle()
  if (error) throw new Error(`send mode read: ${error.code ?? 'unknown'}`)
  return sendModeOf((data as any)?.send_mode)
}

async function only(q: PromiseLike<{ data: any; error: any }>, what: string): Promise<void> {
  const { data, error } = await q
  const n = Array.isArray(data) ? data.length : data ? 1 : 0
  if (error || n !== 1) throw new Error(`${what}: ${error ? `error ${error.code ?? 'unknown'}` : `matched ${n} rows`}`)
}

export interface Hold {
  orgId: string; contactId: string; sendId: string; channel: 'email' | 'sms'; kind: 'marketing' | 'service'
  subject: string | null; text: string
  sequenceEnrollmentId: string; campaignId: string; campaignEnrollmentId: string; stepId: string; stepOrder: number; testDrive: boolean
}

const words = (s: string) => (s.trim().match(/\S+/g) ?? []).length

/** Holds one live step for a person. Any failure after the draft is written removes the draft and throws, so the
 *  engine's retry starts clean; nothing is sent either way. Returns the draft id. */
export async function holdStep(db: SupabaseClient, h: Hold, now: Date): Promise<string> {
  const at = now.toISOString()
  const { data: d, error } = await db.from('hub_drafts').insert({
    org_id: h.orgId, kind: DRAFT_KIND, source_table: SOURCE_TABLE, source_id: h.sendId, contact_id: h.contactId,
    channel: h.channel, status: 'pending', subject: h.channel === 'email' ? h.subject : null, body: h.text,
    draft_shape: { sequence_enrollment_id: h.sequenceEnrollmentId, campaign_id: h.campaignId, campaign_enrollment_id: h.campaignEnrollmentId,
      step_id: h.stepId, step_order: h.stepOrder, message_kind: h.kind, test_drive: h.testDrive, words: words(h.text) },
    created_at: at, updated_at: at,
  }).select('id').single()
  if (error || !d) throw new Error(`hold draft: ${error?.code ?? 'no row'}`)
  try {
    await only(db.from('message_sends').update({ status: 'skipped', skip_reason: HELD }).eq('id', h.sendId).eq('status', 'sending').select('id'), 'hold send')
    await only(db.from('sequence_enrollments').update({ next_step_at: null }).eq('id', h.sequenceEnrollmentId).eq('status', 'active').select('id'), 'hold enrollment')
  } catch (e) {
    await db.from('hub_drafts').delete().eq('id', (d as any).id)
    throw e
  }
  return (d as any).id as string
}

/** A held step is live only while its sequence enrollment is active and still on that step, and its campaign
 *  enrollment is active. */
export async function heldIsLive(db: SupabaseClient, shape: any): Promise<{ live: boolean; se: any; ce: any }> {
  const seId = String(shape?.sequence_enrollment_id ?? ''), ceId = String(shape?.campaign_enrollment_id ?? '')
  const [{ data: se }, { data: ce }] = await Promise.all([
    db.from('sequence_enrollments').select('id, sequence_id, contact_id, current_step, status, next_step_at, campaign_enrollment_id').eq('id', seId).maybeSingle(),
    db.from('campaign_enrollments').select('id, status, campaign_id, org_id, enrolled_at, source_key').eq('id', ceId).maybeSingle(),
  ])
  const live = !!se && !!ce && (se as any).status === 'active' && (ce as any).status === 'active' && (se as any).current_step === shape?.step_order
  return { live, se, ce }
}

/** Rejects the held steps whose person has left the campaign (or whose enrollment moved on), and completes a sequence
 *  enrollment left waiting on one. At most `limit` per pass. Returns how many were rejected. */
export async function sweepHeld(db: SupabaseClient, now: Date, limit = 50): Promise<number> {
  const at = now.toISOString()
  const { data, error } = await db.from('hub_drafts').select('id, draft_shape').eq('kind', DRAFT_KIND).eq('status', 'pending')
    .order('created_at', { ascending: true }).limit(limit)
  if (error) { console.error(`[held] sweep read failed: ${error.code ?? 'unknown'}`); return 0 }
  let n = 0
  for (const d of (data ?? []) as any[]) {
    const { live, se } = await heldIsLive(db, d.draft_shape)
    if (live) continue
    const { data: upd } = await db.from('hub_drafts').update({ status: 'rejected', updated_at: at }).eq('id', d.id).eq('status', 'pending').select('id')
    if (!((upd ?? []) as any[]).length) continue
    n++
    if (se && (se as any).status === 'active' && (se as any).next_step_at === null && (se as any).current_step === d.draft_shape?.step_order) {
      await db.from('sequence_enrollments').update({ status: 'completed', completed_at: at, next_step_at: null }).eq('id', (se as any).id).eq('status', 'active')
    }
  }
  return n
}

export interface HeldItem {
  id: string; orgId: string; contactId: string; channel: 'email' | 'sms'; campaignId: string; stepOrder: number
  subject: string | null; text: string; createdAt: string; listed: boolean
}

/** The pending held steps of an org (optionally one campaign), oldest first. With copy: only for staff views. */
export async function heldItems(db: SupabaseClient, orgId: string, opts: { campaignId?: string; limit?: number } = {}): Promise<HeldItem[]> {
  let q = db.from('hub_drafts').select('id, org_id, contact_id, channel, subject, body, draft_shape, created_at').eq('org_id', orgId)
    .eq('kind', DRAFT_KIND).eq('status', 'pending')
  if (opts.campaignId) q = q.eq('draft_shape->>campaign_id', opts.campaignId)
  const { data, error } = await q.order('created_at', { ascending: true }).limit(opts.limit ?? 100)
  if (error) throw new Error(`held read: ${error.code ?? 'unknown'}`)
  return ((data ?? []) as any[]).map((d) => ({
    id: d.id, orgId: d.org_id, contactId: d.contact_id, channel: d.channel, campaignId: String(d.draft_shape?.campaign_id ?? ''),
    stepOrder: Number(d.draft_shape?.step_order ?? 0), subject: d.subject ?? null, text: String(d.body ?? ''), createdAt: d.created_at,
    listed: !!d.draft_shape?.alerted_at,
  }))
}

/** The contact's pending held text, for the Conversations reply box; null unless the person is still on that step. */
export async function pendingCampaignText(db: SupabaseClient, orgIds: string[], contactId: string): Promise<{ id: string; text: string } | null> {
  const { data } = await db.from('hub_drafts').select('id, org_id, body, draft_shape, created_at').eq('contact_id', contactId).eq('kind', DRAFT_KIND)
    .eq('channel', 'sms').eq('status', 'pending').order('created_at', { ascending: false }).limit(5)
  for (const d of ((data ?? []) as any[]).filter((x) => orgIds.includes(x.org_id))) {
    if ((await heldIsLive(db, d.draft_shape)).live) return { id: d.id, text: String(d.body ?? '') }
  }
  return null
}

/** Marks held steps listed in #np-follow-ups (draft_shape.alerted_at), so each is listed once. */
export async function markHeldListed(db: SupabaseClient, ids: string[], now: number): Promise<void> {
  for (const id of ids) {
    const { data: row } = await db.from('hub_drafts').select('draft_shape').eq('id', id).maybeSingle()
    const { error } = await db.from('hub_drafts').update({ draft_shape: { ...((row as any)?.draft_shape ?? {}), alerted_at: new Date(now).toISOString() } }).eq('id', id)
    if (error) console.error(`[held] list mark failed: ${error.code ?? 'unknown'}`)
  }
}
