// src/lib/touchpoints/text-state.ts
// The Conversations end of a drafted text follow-up (hub-ops inbox 004 step 3, Shane 2026-12-04). Server only.
//   pendingTextDraft   the contact's pending text follow-up (hub_drafts kind followup, channel sms): the conversation's
//                      reply box shows it, ready to send as is or to edit
//   replyToTheirText   true when that draft answers a text they sent us (the alert's text_waiting_1h row is open): a
//                      reply to someone who texted us needs no SMS consent (hub-ops inbox 003, Shane: "If they texted
//                      us, then of course we have permission to text them back"). Do not contact still blocks
//   textSent           after /api/sms/send sent a text: every pending text follow-up for that contact becomes sent,
//                      with the sent message's id and whether the text was changed (or written from scratch), which
//                      the run's learning reads (followup.learnSentTexts); the waiting row clears at once
//                      ("answered from Conversations"); any other situation the draft was for clears as sent; a held
//                      campaign text closes as sent and its enrollment moves on (marketing/approval.closeHeldTexts)
//                      hub-ops 005 Part B: a held campaign text (marketing/held.ts) is shown the same way when no
//                      follow-up is pending; it never counts as a reply to their text, so the SMS consent rule holds
//   textNotNeeded      No reply needed on the thread (resolve scope text_waiting): the waiting text's pending drafted
//                      reply becomes skipped, with one fixed lesson naming the reason (the learning from "not needed")
// Nothing is sent from here. No text is logged.
import type { SupabaseClient } from '@supabase/supabase-js'
import { clearSituation, columnId, FOLLOWUP_SENT } from './run'
import { TABLE } from './board'
import { TEXT_WAIT_KIND } from './text-alerts'
import { pendingCampaignText } from '@/lib/marketing/held'
import { closeHeldTexts } from '@/lib/marketing/approval'

const OPEN = ['pending', 'needs_person']
export const ANSWERED_IN_CONVERSATIONS = 'answered from Conversations'

export async function pendingTextDraft(db: SupabaseClient, orgIds: string[], contactId: string): Promise<{ id: string; situation_id: string; text: string; kind: string | null } | null> {
  const { data } = await db.from('hub_drafts').select('id, org_id, source_id, body, status, created_at').eq('contact_id', contactId).eq('kind', 'followup')
    .eq('channel', 'sms').eq('status', 'pending').order('created_at', { ascending: false }).limit(1)
  const d = ((data ?? []) as any[]).find((x) => orgIds.includes(x.org_id))
  const { data: sit } = d ? await db.from(TABLE).select('kind, cleared_at').eq('id', d.source_id).maybeSingle() : { data: null }
  if (d && sit && !(sit as any).cleared_at) return { id: d.id, situation_id: d.source_id, text: String(d.body ?? ''), kind: (sit as any).kind ?? null }
  const held = await pendingCampaignText(db, orgIds, contactId)
  return held ? { id: held.id, situation_id: '', text: held.text, kind: 'campaign_step' } : null
}

export async function replyToTheirText(db: SupabaseClient, orgId: string, contactId: string): Promise<boolean> {
  const d = await pendingTextDraft(db, [orgId], contactId)
  return d?.kind === TEXT_WAIT_KIND
}

export const notNeededLesson = (reason: string) => `A person marked a text like this as needing no reply (${reason.slice(0, 80)}).`

export async function textNotNeeded(db: SupabaseClient, situationIds: string[], reason: string, now: number): Promise<number> {
  if (!situationIds.length) return 0
  const at = new Date(now).toISOString()
  const { data } = await db.from('hub_drafts').update({ status: 'skipped', reviewed_at: at, lesson: notNeededLesson(reason), updated_at: at })
    .eq('source_table', TABLE).eq('kind', 'followup').in('source_id', situationIds).in('status', OPEN).select('id')
  return ((data ?? []) as any[]).length
}

export async function textSent(db: SupabaseClient, orgId: string, contactId: string, now: number, sent: { messageId: string | null; text: string }): Promise<{ closed: number; waiting: number; held: number }> {
  const at = new Date(now).toISOString()
  const out = { closed: 0, waiting: 0, held: 0 }
  try {
    const { data } = await db.from('hub_drafts').select('id, source_id, body, draft_shape, status').eq('org_id', orgId).eq('contact_id', contactId)
      .eq('kind', 'followup').eq('channel', 'sms').in('status', OPEN)
    for (const d of (data ?? []) as any[]) {
      const same = String(d.body ?? '').trim() === sent.text.trim()
      const shape = { ...(d.draft_shape ?? {}), edited: !same, sent_message_id: sent.messageId, ...(d.status === 'needs_person' ? { written: true } : {}) }
      const { data: upd } = await db.from('hub_drafts').update({ status: 'sent', sent_at: at, reviewed_at: at, draft_shape: shape, updated_at: at })
        .eq('id', d.id).in('status', OPEN).select('id')
      if (!((upd ?? []) as any[]).length) continue
      out.closed++
      const { data: sit } = await db.from(TABLE).select('id, kind, task_id, cleared_at').eq('id', d.source_id).maybeSingle()
      if (sit && !(sit as any).cleared_at && (sit as any).kind !== TEXT_WAIT_KIND) {
        const [doneCol, trashCol] = await Promise.all([columnId(db, orgId, 'Done'), columnId(db, orgId, 'Trash')])
        await clearSituation(db, now, sit, FOLLOWUP_SENT, doneCol, trashCol)
      }
    }
    const { data: w } = await db.from(TABLE).update({ cleared_at: at, cleared_reason: ANSWERED_IN_CONVERSATIONS, updated_at: at })
      .eq('org_id', orgId).eq('contact_id', contactId).eq('kind', TEXT_WAIT_KIND).is('cleared_at', null).select('id')
    out.waiting = ((w ?? []) as any[]).length
  } catch (e: any) {
    console.error(`[touchpoints] text sent bookkeeping failed: ${String(e?.message ?? 'error').slice(0, 60)}`)
  }
  out.held = await closeHeldTexts(db, orgId, contactId, now, sent)
  return out
}
