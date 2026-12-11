// src/lib/marketing/approval.ts
// hub-ops inbox 005 Part B: what a person does with a held campaign step (held.ts). Server only.
//   sendHeld        Send, from the campaign page: the same checks a live step gets at send time (the person still on
//                   that step, the campaign active, the exit rules, the send gate, the provider switches), then the ONE
//                   send through the engine's providers, on the step's own message_sends row (its claim, its
//                   unsubscribe link, its idempotency key). The enrollment then moves to the next step.
//   skipHeld        Not needed: nothing is sent, the draft is skipped with one fixed lesson, the enrollment moves on.
//   closeHeldTexts  a person texted them from Conversations (/api/sms/send through touchpoints/text-state.textSent):
//                   their held text closes as sent, with whether it was changed, and the enrollment moves on.
// A step is sent at most once: the draft (pending to sent) and the send row (held to sending) are both claimed with
// conditional updates before the provider call. Never logs an address or a body.
import type { SupabaseClient } from '@supabase/supabase-js'
import { advance, emailIdempotencyKey, type EngineDeps } from './engine'
import { DRAFT_KIND, HELD, heldIsLive } from './held'
import { endAsExited, exitReason, isTestDrive, parseExitRules } from './exits'
import { getFlags } from './flags'
import { getSendPolicy, senderProblem } from './policy'
import { mintUnsubscribeToken } from './tokens'
import { reasonText } from './ui-logic'

export interface Result { status: number; body: Record<string, unknown> }
export interface Actor { userId: string; orgIds: string[] }

export const NOT_NEEDED = 'not_needed'
export const SENT_BY_PERSON = 'sent_by_person'
export const NOT_NEEDED_LESSON = 'A person marked this campaign step as not needed for this person.'
const DRAFT_COLS = 'id, org_id, contact_id, channel, subject, body, draft_shape, status, source_id'

const ok = (body: Record<string, unknown>): Result => ({ status: 200, body })
const no = (status: number, error: string, extra: Record<string, unknown> = {}): Result => ({ status, body: { error, ...extra } })

async function loadDraft(db: SupabaseClient, draftId: string, orgIds: string[]) {
  const { data } = await db.from('hub_drafts').select(DRAFT_COLS).eq('id', draftId).eq('kind', DRAFT_KIND).maybeSingle()
  return data && orgIds.includes((data as any).org_id) ? (data as any) : null
}

async function reject(db: SupabaseClient, id: string, at: string) {
  await db.from('hub_drafts').update({ status: 'rejected', updated_at: at }).eq('id', id).eq('status', 'pending')
}

/** Send, from the campaign page. */
export async function sendHeld(deps: EngineDeps, draftId: string, actor: Actor): Promise<Result> {
  const { db } = deps
  const now = deps.now()
  const at = now.toISOString()
  const d = await loadDraft(db, draftId, actor.orgIds)
  if (!d) return no(404, 'Not found.')
  if (d.status !== 'pending') return no(409, 'This step was already sent or closed.')
  const { live, se, ce } = await heldIsLive(db, d.draft_shape)
  if (!live) { await reject(db, d.id, at); return no(409, 'They are no longer on this step of the campaign. Nothing was sent.') }
  const testDrive = isTestDrive(ce.source_key)
  // a step switched off since it was held is never sent (live-show.ts): the draft closes and the person moves on
  const { data: step, error: stErr } = await db.from('sequence_steps').select('is_active').eq('id', d.draft_shape?.step_id).maybeSingle()
  if (stErr) return no(503, 'The campaign step could not be read. Nothing was sent; try again.')
  if ((step as any)?.is_active === false) {
    await reject(db, d.id, at)
    await db.from('message_sends').update({ skip_reason: 'step_inactive' }).eq('id', d.source_id).eq('status', 'skipped').eq('skip_reason', HELD)
    await advance(db, se, now, testDrive)
    return no(409, 'This step is switched off, so nothing was sent.')
  }

  const { data: camp, error: cErr } = await db.from('funnel_campaigns').select('id, status, goal, entry_pipeline_id, entry_stage_id').eq('id', ce.campaign_id).maybeSingle()
  if (cErr || !camp) return no(503, 'The campaign could not be read. Nothing was sent; try again.')
  if ((camp as any).status !== 'active') return no(409, 'The campaign is not active, so nothing was sent. The step stays here.')
  const flags = await getFlags(db, ce.org_id)
  if (!flags.engine) return no(409, reasonText('engine_off'))

  // the exit rules, as before every step: a person who paid, replied or moved on is never sent this
  const exit = testDrive ? null : await exitReason(db, { orgId: ce.org_id, contactId: se.contact_id, enrolledAt: ce.enrolled_at,
    entryPipelineId: (camp as any).entry_pipeline_id ?? null, entryStageId: (camp as any).entry_stage_id ?? null }, parseExitRules((camp as any).goal))
  if (exit) {
    await endAsExited(db, ce.id, exit, now)
    await reject(db, d.id, at)
    await db.from('sequence_enrollments').update({ status: 'completed', completed_at: at, next_step_at: null }).eq('id', se.id).eq('status', 'active')
    return no(409, 'They have left the campaign, so nothing was sent.', { exit })
  }

  const { data: send } = await db.from('message_sends').select('id, contact_id, channel, kind, dedupe_key, subject, rendered_body, status, skip_reason').eq('id', d.source_id).maybeSingle()
  const s = send as any
  if (!s || s.status !== 'skipped' || s.skip_reason !== HELD) return no(409, 'This step is no longer held. Nothing was sent.')
  const channel = s.channel as 'email' | 'sms'
  const kind = (s.kind as 'marketing' | 'service') ?? 'marketing'

  // the send gate at the moment of sending: consent, suppression, the cap and the send window
  const { data: gate, error: gErr } = await db.rpc('gate_check', { p_contact: se.contact_id, p_channel: channel, p_kind: kind, p_campaign: ce.campaign_id, p_now: at })
  if (gErr || !gate) return no(503, 'The send check could not run. Nothing was sent; try again.')
  const g = gate as any
  if (g.decision === 'defer') return no(409, `Not now: ${reasonText(g.reason)} The step stays here; send it later.`, { reason: g.reason })
  if (g.decision === 'deny') {
    await reject(db, d.id, at)
    await db.from('message_sends').update({ skip_reason: `deny_${g.reason}` }).eq('id', s.id).eq('status', 'skipped').eq('skip_reason', HELD)
    await advance(db, se, now, testDrive)
    return no(409, `Not sent: ${reasonText(g.reason)}`, { reason: g.reason })
  }
  if (g.mode !== 'live') return no(409, 'Live sending is off for this campaign, so nothing was sent. The step stays here.')

  let problem: string | null = null
  let policy: Awaited<ReturnType<typeof getSendPolicy>> = null
  const token = channel === 'email' && kind === 'marketing' ? mintUnsubscribeToken(s.id) : null
  const unsubscribeUrl = token ? `${deps.appUrl.replace(/\/+$/, '')}/api/email/unsubscribe?t=${token}` : null
  if (channel === 'email') {
    policy = await getSendPolicy(db, ce.org_id)
    problem = !flags.provider_email ? 'provider_email_off' : !policy ? 'policy_unreadable'
      : senderProblem(policy) ?? (kind === 'marketing' && !unsubscribeUrl ? 'unsubscribe_secret_missing' : null)
  } else if (!flags.provider_sms) problem = 'provider_sms_off'
  if (problem) return no(409, `Not sent: ${reasonText(problem)} The step stays here.`, { reason: problem })

  // claim the draft, then the send row; either one already taken means someone else sent it
  const { data: claimed } = await db.from('hub_drafts').update({ status: 'sent', sent_at: at, reviewed_at: at, reviewed_by: actor.userId, updated_at: at })
    .eq('id', d.id).eq('status', 'pending').select('id')
  if (!((claimed ?? []) as any[]).length) return no(409, 'This step was already sent or closed.')
  const unclaim = () => db.from('hub_drafts').update({ status: 'pending', sent_at: null, reviewed_at: null, reviewed_by: null, updated_at: at }).eq('id', d.id).eq('status', 'sent')
  const { data: sending, error: sErr } = await db.from('message_sends').update({ status: 'sending', skip_reason: null, claimed_at: at, to_address: g.to_address })
    .eq('id', s.id).eq('status', 'skipped').eq('skip_reason', HELD).select('id')
  if (sErr || !((sending ?? []) as any[]).length) { await unclaim(); return no(409, 'This step was already sent or closed.') }

  const text = String(d.body ?? '')
  let res
  try {
    res = channel === 'email'
      ? await deps.email.send({ orgId: ce.org_id, sendId: s.id, idempotencyKey: emailIdempotencyKey(s.contact_id, s.dedupe_key), from: policy!.from_address,
          replyTo: policy!.reply_to, to: g.to_address, subject: String(s.subject ?? d.subject ?? ''), html: String(s.rendered_body ?? ''), text, unsubscribeUrl: unsubscribeUrl ?? undefined, kind })
      : await deps.sms.send({ orgId: ce.org_id, sendId: s.id, to: g.to_address, body: text })
  } catch (e: any) {
    // the request may have reached the provider: recorded as outcome_unknown, never resent, and the enrollment moves on
    console.error(`[approval] send=${s.id} provider threw ${e?.name ?? 'Error'}`)
    await db.from('message_sends').update({ status: 'skipped', skip_reason: 'outcome_unknown' }).eq('id', s.id).eq('status', 'sending')
    await advance(db, se, now, testDrive)
    return no(502, 'The send may or may not have gone out. It is not sent again.')
  }
  if (res.ok) {
    await db.from('message_sends').update({ status: 'sent', provider: res.provider, external_message_id: res.externalId, sent_at: new Date().toISOString(), attempts: 1 })
      .eq('id', s.id).eq('status', 'sending')
    await advance(db, se, now, testDrive)
    return ok({ sent: true, channel })
  }
  if (res.ambiguous && channel === 'sms') {
    await db.from('message_sends').update({ status: 'skipped', skip_reason: 'outcome_unknown', provider: res.provider, error_code: res.code }).eq('id', s.id).eq('status', 'sending')
    await advance(db, se, now, testDrive)
    return no(502, 'The text may or may not have gone out. It is not sent again.')
  }
  if (res.permanent) {
    await db.from('message_sends').update({ status: 'failed', provider: res.provider, error_code: res.code, attempts: 1 }).eq('id', s.id).eq('status', 'sending')
    await db.from('hub_drafts').update({ status: 'rejected', updated_at: at }).eq('id', d.id)
    await advance(db, se, now, testDrive)
    return no(502, `The provider refused it (${res.code}). Nothing was sent.`)
  }
  // a passing failure: held again, so a person can press Send once more
  await db.from('message_sends').update({ status: 'skipped', skip_reason: HELD, provider: res.provider, error_code: res.code }).eq('id', s.id).eq('status', 'sending')
  await unclaim()
  return no(502, 'The send did not go through. Nothing was sent; try again.')
}

/** Not needed: nothing is sent; one fixed lesson; the enrollment moves to its next step. */
export async function skipHeld(db: SupabaseClient, draftId: string, actor: Actor, now: Date): Promise<Result> {
  const at = now.toISOString()
  const d = await loadDraft(db, draftId, actor.orgIds)
  if (!d) return no(404, 'Not found.')
  const { data: upd } = await db.from('hub_drafts').update({ status: 'skipped', reviewed_at: at, reviewed_by: actor.userId, lesson: NOT_NEEDED_LESSON, updated_at: at })
    .eq('id', d.id).eq('status', 'pending').select('id')
  if (!((upd ?? []) as any[]).length) return no(409, 'This step was already sent or closed.')
  await db.from('message_sends').update({ skip_reason: NOT_NEEDED }).eq('id', d.source_id).eq('status', 'skipped').eq('skip_reason', HELD)
  const { live, se, ce } = await heldIsLive(db, d.draft_shape)
  if (live) await advance(db, se, now, isTestDrive(ce.source_key))
  return ok({ skipped: true })
}

/** After /api/sms/send texted the contact: their held texts close as sent (as drafted, or changed), the enrollment
 *  moves on. Never fails the send; returns how many closed. */
export async function closeHeldTexts(db: SupabaseClient, orgId: string, contactId: string, now: number, sent: { messageId: string | null; text: string }): Promise<number> {
  const at = new Date(now).toISOString()
  let n = 0
  try {
    const { data } = await db.from('hub_drafts').select(DRAFT_COLS).eq('org_id', orgId).eq('contact_id', contactId).eq('kind', DRAFT_KIND)
      .eq('channel', 'sms').eq('status', 'pending')
    for (const d of (data ?? []) as any[]) {
      const shape = { ...(d.draft_shape ?? {}), edited: String(d.body ?? '').trim() !== sent.text.trim(), sent_message_id: sent.messageId }
      const { data: upd } = await db.from('hub_drafts').update({ status: 'sent', sent_at: at, reviewed_at: at, draft_shape: shape, updated_at: at })
        .eq('id', d.id).eq('status', 'pending').select('id')
      if (!((upd ?? []) as any[]).length) continue
      n++
      await db.from('message_sends').update({ skip_reason: SENT_BY_PERSON }).eq('id', d.source_id).eq('status', 'skipped').eq('skip_reason', HELD)
      const { live, se, ce } = await heldIsLive(db, d.draft_shape)
      if (live) await advance(db, se, new Date(now), isTestDrive(ce.source_key))
    }
  } catch (e: any) {
    console.error(`[approval] held text bookkeeping failed: ${String(e?.message ?? 'error').slice(0, 60)}`)
  }
  return n
}
