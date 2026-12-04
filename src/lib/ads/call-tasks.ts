// src/lib/ads/call-tasks.ts
// Speed-to-lead call tasks for Choose Your Year Dec 15 (inbox 006 section 4).
//
// THE OFF SWITCH: hub_cyy.call_assignee_email. Empty, or not an active team member of the org (case ignored), means no
// call task is created anywhere, and every preview says so in one line.
//
// ONE TASK PER CONTACT PER CAMPAIGN, EVER: public.tasks has no unique rule a call task can use (the only one,
// tasks_hub_followup_one_open from hub_237, covers sources starting hub_followup: and open rows only). The key is
// (contact_id, source = 'campaign', source_id = the Choose Your Year pipeline's uuid), read before every insert, any
// status. The imports call this one after another, never at once, so a read-then-insert is enough.
//
// WHAT A TASK INSERT FIRES (live triggers on public.tasks, copied in supabase/branch-bootstrap/hub_213_dependencies.sql):
// trg_sync_task_to_kanban adds the staff board card, trg_task_timeline adds a contact timeline entry. Neither sends to
// anyone; on live, only messages and message_reactions have triggers that write notifications or hub_sms_outbox.
//
// EVERY DECISION IS A PURE FUNCTION (resolveAssignee, callTaskBlock, sortQueue, taskPriority, taskFields,
// outcomeEffects) so scripts/ads/ingest-tamper.cjs tests them with no database.
//
// Logs carry counts and codes only: never a name or a phone.
import type { SupabaseClient } from '@supabase/supabase-js'
import { last10 } from '@/lib/contacts/same-person'
import {
  CALL_TASK_SOURCE, CALL_EVENT_SOURCE, CALL_TASK_DUE_HOURS, CALL_PRIORITY_Q1, TAGS, q2Rank, slugPart,
  type CallOutcome, type HubCyySettings, type PipelineStageName,
} from '@/lib/ads/contract'
import { cyyPipeline, forwardMove, moveForward, stageRank } from '@/lib/pipelines/live-show'
import { loadPipelines, type PipelineRef } from '@/lib/pipelines/positions'
import { chunks } from '@/lib/ads/klaviyo-import'

/** Tables the call outcomes write, and RPCs they call. Nothing else. The imports add only 'tasks' to their own lists. */
export const CALL_WRITE_TABLES = ['tasks', 'ad_events', 'contacts'] as const
export const CALL_WRITE_RPCS = ['hub_pipeline_place', 'record_consent'] as const

const fail = (what: string, e: { code?: string } | null) => new Error(`${what} read: ${e?.code ?? 'unknown'}`)

export const NO_ASSIGNEE_TEXT = 'Call tasks are off: hub_cyy.call_assignee_email is empty or is not an active team member, so no call task is created.'

// ─── Assignee ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Member { id: string; user_id: string; email: string | null; is_active: boolean }

/** Pure: the active team member whose email is the setting, case ignored; null when the setting is empty or unknown. */
export function resolveAssignee(email: string | null | undefined, members: Member[]): Member | null {
  const want = String(email ?? '').trim().toLowerCase()
  if (!want) return null
  return members.find((m) => m.is_active && String(m.email ?? '').trim().toLowerCase() === want) ?? null
}

// ─── Who gets a task ─────────────────────────────────────────────────────────────────────────────────────────────

export interface CallCandidate {
  contactId: string
  phone: string | null
  tags: string[] | null
  doNotContact: boolean
  /** stage name of the contact's card in Choose Your Year Dec 15, or null */
  card: string | null
  /** the contact already has a call task for this campaign, any status */
  hasTask: boolean
}
export type CallBlock = 'no_phone' | 'existing_client' | 'do_not_call' | 'do_not_contact' | 'booked_or_later' | 'already_has_task'

/** Pure: why this contact gets no call task, or null when it gets one. */
export function callTaskBlock(c: CallCandidate): CallBlock | null {
  if (c.hasTask) return 'already_has_task'
  if (!last10(c.phone)) return 'no_phone'
  const tags = c.tags ?? []
  if (tags.includes(TAGS.existingClient)) return 'existing_client'
  if (tags.includes(TAGS.doNotCall)) return 'do_not_call'
  if (c.doNotContact) return 'do_not_contact'
  if (c.card && c.card !== 'Not Now' && stageRank(c.card) >= stageRank('Discovery Booked')) return 'booked_or_later'
  return null
}

// ─── The queue ───────────────────────────────────────────────────────────────────────────────────────────────────

export interface QueueItem {
  taskId: string
  contactId: string
  name: string
  phone: string | null
  q1: string | null
  q2: string | null
  hook: string | null
  firstTouchAt: string | null
  dueAt: string | null
  attempts: number
}

const isPriorityQ1 = (q1: string | null | undefined) => !!q1 && slugPart(q1) === slugPart(CALL_PRIORITY_Q1)

/** Pure: Q2 readiness (Ready now first), then Q1 = Trusting my own decisions, then the newest first touch. */
export function sortQueue<T extends Pick<QueueItem, 'q1' | 'q2' | 'firstTouchAt' | 'taskId'>>(items: T[]): T[] {
  const t = (s: string | null) => (s ? Date.parse(s) || 0 : 0)
  return items.slice().sort((a, b) => q2Rank(a.q2) - q2Rank(b.q2)
    || Number(isPriorityQ1(b.q1)) - Number(isPriorityQ1(a.q1))
    || t(b.firstTouchAt) - t(a.firstTouchAt)
    || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0))
}

/** Pure: the task's priority from the queue order: Ready now is urgent, the next few months high, anything else medium. */
export function taskPriority(q2: string | null | undefined): 'urgent' | 'high' | 'medium' {
  const r = q2Rank(q2)
  return r === 0 ? 'urgent' : r === 1 ? 'high' : 'medium'
}

export interface TaskPerson { contactId: string; firstName: string | null; lastName: string | null; phone: string | null; q1: string | null; q2: string | null; hook: string | null }

/** Pure: the public.tasks row for one contact. */
export function taskFields(orgId: string, p: TaskPerson, assigneeId: string, pipelineId: string, now: Date): Record<string, unknown> {
  const name = [p.firstName, p.lastName].map((s) => String(s ?? '').trim()).filter((s) => s && s !== 'Unknown').join(' ') || 'Registrant'
  return {
    org_id: orgId, contact_id: p.contactId, assigned_to: assigneeId,
    title: `${name}: Choose Your Year call`,
    description: [`Phone: ${p.phone ?? ''}`, `Q1: ${p.q1 ?? 'not answered'}`, `Q2: ${p.q2 ?? 'not answered'}`, `Hook: ${p.hook ?? 'organic'}`,
      'Log the outcome on /ads/calls.'].join('\n'),
    priority: taskPriority(p.q2), status: 'todo', source: CALL_TASK_SOURCE, source_id: pipelineId,
    due_date: new Date(now.getTime() + CALL_TASK_DUE_HOURS * 3_600_000).toISOString(),
  }
}

// ─── Outcomes ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface OutcomeState {
  taskId: string
  /** stage name of the card, or null */
  card: string | null
  /** this task's contacted row, or null before the first attempt */
  contacted: { id: string; metadata: Record<string, unknown> } | null
}

export interface OutcomeEffects {
  taskDone: boolean
  /** close every open call task of this contact for the campaign (do not call) */
  closeAllOpen: boolean
  /** first attempt: the contacted row (its `at` is the first-call time and never changes) */
  contactedInsert: Record<string, unknown> | null
  /** later attempts: the contacted row's whole new metadata */
  contactedPatch: { id: string; metadata: Record<string, unknown> } | null
  /** connected, not now: the not_now row */
  notNowInsert: Record<string, unknown> | null
  moveTo: PipelineStageName | null
  addTag: string | null
  /** do not call: revoke SMS consent, both kinds */
  revokeSms: boolean
}

/** Pure: what one outcome writes. `orgId` and `nowIso` stamp the rows; contact_id is added at write time. */
export function outcomeEffects(outcome: CallOutcome, s: OutcomeState, orgId: string, nowIso: string): OutcomeEffects {
  const external = `task:${s.taskId}`
  const extra = outcome === 'wrong_number' ? { wrong_number: true } : {}
  const first = !s.contacted
  const contactedInsert = first ? {
    org_id: orgId, event: 'contacted', at: nowIso, source: CALL_EVENT_SOURCE, external_id: external,
    metadata: { outcome, attempts: 1, last_outcome: outcome, last_attempt_at: nowIso, ...extra },
  } : null
  const contactedPatch = first ? null : {
    id: s.contacted!.id,
    metadata: { ...s.contacted!.metadata, attempts: (Number(s.contacted!.metadata.attempts) || 1) + 1, last_outcome: outcome, last_attempt_at: nowIso, ...extra },
  }
  let moveTo: PipelineStageName | null = null
  if (outcome === 'connected_booked') moveTo = forwardMove(s.card, 'Discovery Booked') ? 'Discovery Booked' : null
  else if (outcome === 'connected_not_now') {
    const beforeBooked = s.card === null || stageRank(s.card) < stageRank('Discovery Booked')
    moveTo = beforeBooked && forwardMove(s.card, 'Not Now') ? 'Not Now' : null
  }
  if (!moveTo && s.card === 'Registered') moveTo = 'Contacted'
  return {
    taskDone: !['voicemail', 'no_answer'].includes(outcome),
    closeAllOpen: outcome === 'do_not_call',
    contactedInsert, contactedPatch,
    notNowInsert: outcome === 'connected_not_now'
      ? { org_id: orgId, event: 'not_now', at: nowIso, source: CALL_EVENT_SOURCE, external_id: external, metadata: { outcome } } : null,
    moveTo,
    addTag: outcome === 'do_not_call' ? TAGS.doNotCall : null,
    revokeSms: outcome === 'do_not_call',
  }
}

/** The record_consent arguments for a do-not-call request: an SMS revocation, both kinds, taken by phone by staff. */
export function revokeArgs(contactId: string, taskId: string, staffUserId: string): Record<string, unknown> {
  return {
    p_contact: contactId, p_channel: 'sms', p_kind: 'all', p_action: 'revoked', p_basis: 'admin', p_source: CALL_EVENT_SOURCE,
    p_text_shown: null, p_evidence: { request: 'verbal', task_id: taskId, staff_user_id: staffUserId, outcome: 'do_not_call' }, p_actor: staffUserId,
  }
}

// ─── Database: the import step ───────────────────────────────────────────────────────────────────────────────────

export interface CallTaskPlan {
  /** the resolved assignee, or null: no task is created */
  assignee: Member | null
  /** the line every preview shows when tasks are off, else null */
  off: string | null
  pipelineId: string | null
  rows: Array<Record<string, unknown>>
  blocked: Record<string, number>
}

async function membersOf(db: SupabaseClient, orgId: string): Promise<Member[]> {
  const { data, error } = await db.from('team_members').select('id, user_id, email, is_active').eq('org_id', orgId)
  if (error) throw fail('team_members', error)
  return (data ?? []) as Member[]
}

/**
 * The call tasks to create for these contacts (the contacts an import has just written or matched). Reads only. With no
 * assignee it plans nothing and says so.
 */
export async function planCallTasks(db: SupabaseClient, orgId: string, settings: Pick<HubCyySettings, 'call_assignee_email'> | null,
  contactIds: string[], pipelines?: PipelineRef[], now = new Date()): Promise<CallTaskPlan> {
  const assignee = resolveAssignee(settings?.call_assignee_email, await membersOf(db, orgId))
  const cyy = cyyPipeline(pipelines ?? await loadPipelines(db, orgId))
  const out: CallTaskPlan = { assignee, off: assignee ? null : NO_ASSIGNEE_TEXT, pipelineId: cyy?.pipeline.id ?? null, rows: [], blocked: {} }
  if (!assignee || !cyy) return out
  const ids = Array.from(new Set(contactIds.filter(Boolean)))
  for (const ch of chunks(ids, 200)) {
    const [c, pos, t, a] = await Promise.all([
      db.from('contacts').select('id, first_name, last_name, phone, tags, do_not_contact').in('id', ch),
      db.from('contact_pipeline_positions').select('contact_id, stage_id').eq('pipeline_id', cyy.pipeline.id).in('contact_id', ch),
      db.from('tasks').select('contact_id').eq('org_id', orgId).eq('source', CALL_TASK_SOURCE).eq('source_id', cyy.pipeline.id).in('contact_id', ch),
      db.from('contact_attribution').select('contact_id, q1, q2').in('contact_id', ch),
    ])
    if (c.error) throw fail('contacts', c.error)
    if (pos.error) throw fail('positions', pos.error)
    if (t.error) throw fail('tasks', t.error)
    if (a.error) throw fail('contact_attribution', a.error)
    const card = new Map(((pos.data ?? []) as any[]).map((r) => [r.contact_id, cyy.pipeline.stages.find((s) => s.id === r.stage_id)?.name ?? '?']))
    const has = new Set(((t.data ?? []) as any[]).map((r) => r.contact_id))
    const attr = new Map(((a.data ?? []) as any[]).map((r) => [r.contact_id, r]))
    for (const x of (c.data ?? []) as any[]) {
      const block = callTaskBlock({ contactId: x.id, phone: x.phone, tags: x.tags, doNotContact: !!x.do_not_contact, card: card.get(x.id) ?? null, hasTask: has.has(x.id) })
      if (block) { out.blocked[block] = (out.blocked[block] ?? 0) + 1; continue }
      const hook = ((x.tags ?? []) as string[]).find((g) => g.startsWith('hook:'))?.slice(5) ?? null
      const at = attr.get(x.id)
      out.rows.push(taskFields(orgId, { contactId: x.id, firstName: x.first_name, lastName: x.last_name, phone: x.phone,
        q1: at?.q1 ?? null, q2: at?.q2 ?? null, hook }, assignee.id, cyy.pipeline.id, now))
    }
  }
  return out
}

/** Inserts the planned tasks, re-checking the key just before each insert. */
export async function writeCallTasks(db: SupabaseClient, plan: CallTaskPlan): Promise<{ created: number; errors: string[] }> {
  const res = { created: 0, errors: [] as string[] }
  for (const row of plan.rows) {
    const { data: seen, error: sErr } = await db.from('tasks').select('id').eq('org_id', row.org_id as string).eq('source', CALL_TASK_SOURCE)
      .eq('source_id', row.source_id as string).eq('contact_id', row.contact_id as string).limit(1)
    if (sErr) { res.errors.push(sErr.code ?? 'unknown'); continue }
    if ((seen ?? []).length) continue
    const { error } = await db.from('tasks').insert(row)
    if (error) res.errors.push(error.code ?? 'unknown'); else res.created++
  }
  return res
}

// ─── Database: the queue and the outcomes (/ads/calls) ───────────────────────────────────────────────────────────

export interface QueueView { off: string | null; items: QueueItem[]; skipped: Array<{ contactId: string; name: string; event: string; route: string; at: string }> }

export async function loadQueue(db: SupabaseClient, orgId: string, settings: Pick<HubCyySettings, 'call_assignee_email'> | null): Promise<QueueView | null> {
  const cyy = cyyPipeline(await loadPipelines(db, orgId))
  if (!cyy) return null
  const assignee = resolveAssignee(settings?.call_assignee_email, await membersOf(db, orgId))
  const { data: tasks, error } = await db.from('tasks').select('id, contact_id, due_date').eq('org_id', orgId).eq('source', CALL_TASK_SOURCE)
    .eq('source_id', cyy.pipeline.id).in('status', ['todo', 'in_progress']).limit(2000)
  if (error) throw fail('tasks', error)
  const ts = (tasks ?? []) as Array<{ id: string; contact_id: string; due_date: string | null }>
  const ids = Array.from(new Set(ts.map((t) => t.contact_id).filter(Boolean)))
  const people = new Map<string, any>(), attr = new Map<string, any>(), tries = new Map<string, number>()
  for (const ch of chunks(ids, 200)) {
    const [c, a, e] = await Promise.all([
      db.from('contacts').select('id, first_name, last_name, phone, tags').in('id', ch),
      db.from('contact_attribution').select('contact_id, q1, q2, first_touch_at').in('contact_id', ch),
      db.from('ad_events').select('external_id, metadata').eq('event', 'contacted').eq('source', CALL_EVENT_SOURCE).in('contact_id', ch),
    ])
    if (c.error) throw fail('contacts', c.error)
    if (a.error) throw fail('contact_attribution', a.error)
    if (e.error) throw fail('ad_events', e.error)
    ;((c.data ?? []) as any[]).forEach((x) => people.set(x.id, x))
    ;((a.data ?? []) as any[]).forEach((x) => attr.set(x.contact_id, x))
    ;((e.data ?? []) as any[]).forEach((x) => tries.set(String(x.external_id), Number(x.metadata?.attempts) || 1))
  }
  const nameOf = (p: any) => [p?.first_name, p?.last_name].map((s) => String(s ?? '').trim()).filter((s) => s && s !== 'Unknown').join(' ') || 'Registrant'
  const items = sortQueue(ts.map((t) => {
    const p = people.get(t.contact_id), a = attr.get(t.contact_id)
    return { taskId: t.id, contactId: t.contact_id, name: nameOf(p), phone: p?.phone ?? null, q1: a?.q1 ?? null, q2: a?.q2 ?? null,
      hook: ((p?.tags ?? []) as string[]).find((g) => g.startsWith('hook:'))?.slice(5) ?? null,
      firstTouchAt: a?.first_touch_at ?? null, dueAt: t.due_date, attempts: tries.get(`task:${t.id}`) ?? 0 }
  }))
  const { data: sk, error: kErr } = await db.from('ad_events').select('contact_id, event, at, metadata').eq('org_id', orgId)
    .not('metadata->>stage_move_skipped', 'is', null).order('at', { ascending: false }).limit(100)
  if (kErr) throw fail('ad_events', kErr)
  const skIds = Array.from(new Set(((sk ?? []) as any[]).map((r) => r.contact_id).filter((id: string) => !people.has(id))))
  for (const ch of chunks(skIds, 200)) {
    const { data, error: cErr } = await db.from('contacts').select('id, first_name, last_name').in('id', ch)
    if (cErr) throw fail('contacts', cErr)
    ;((data ?? []) as any[]).forEach((x) => people.set(x.id, x))
  }
  const skipped = ((sk ?? []) as any[]).map((r) => ({ contactId: r.contact_id, name: nameOf(people.get(r.contact_id)), event: r.event,
    route: String(r.metadata?.stage_move_skipped ?? ''), at: r.at }))
  return { off: assignee ? null : NO_ASSIGNEE_TEXT, items, skipped }
}

export interface OutcomeResult { done: boolean; closed: number; contacted: 'first' | 'again'; moved: string | null; move_skipped: string | null; errors: string[] }

/** Applies one staff outcome to one call task. */
export async function applyOutcome(db: SupabaseClient, orgId: string, taskId: string, outcome: CallOutcome, staffUserId: string,
  now = new Date()): Promise<OutcomeResult | { problem: 'task_not_found' | 'pipeline_missing' }> {
  const pipelines = await loadPipelines(db, orgId)
  const cyy = cyyPipeline(pipelines)
  if (!cyy) return { problem: 'pipeline_missing' }
  const { data: task, error } = await db.from('tasks').select('id, contact_id, status').eq('id', taskId).eq('org_id', orgId)
    .eq('source', CALL_TASK_SOURCE).eq('source_id', cyy.pipeline.id).maybeSingle()
  if (error) throw fail('tasks', error)
  const t = task as { id: string; contact_id: string; status: string } | null
  if (!t || !t.contact_id) return { problem: 'task_not_found' }
  const [pos, ev, routes] = await Promise.all([
    db.from('contact_pipeline_positions').select('stage_id').eq('contact_id', t.contact_id).eq('pipeline_id', cyy.pipeline.id).maybeSingle(),
    db.from('ad_events').select('id, metadata').eq('contact_id', t.contact_id).eq('event', 'contacted').eq('external_id', `task:${t.id}`).maybeSingle(),
    db.from('campaign_routes').select('source_key').eq('org_id', orgId).eq('active', true),
  ])
  if (pos.error) throw fail('positions', pos.error)
  if (ev.error) throw fail('ad_events', ev.error)
  if (routes.error) throw fail('campaign_routes', routes.error)
  const sid = (pos.data as any)?.stage_id as string | undefined
  const card = sid ? cyy.pipeline.stages.find((s) => s.id === sid)?.name ?? '?' : null
  const nowIso = now.toISOString()
  const fx = outcomeEffects(outcome, { taskId: t.id, card, contacted: ev.data ? { id: (ev.data as any).id, metadata: (ev.data as any).metadata ?? {} } : null }, orgId, nowIso)
  const res: OutcomeResult = { done: fx.taskDone, closed: 0, contacted: fx.contactedInsert ? 'first' : 'again', moved: null, move_skipped: null, errors: [] }
  const err = (step: string, e: { code?: string } | null) => res.errors.push(`${step}:${e?.code ?? 'unknown'}`)

  // the card first, so a skipped move can be written on the contacted row
  if (fx.moveTo) {
    const stageId = cyy.stages.get(fx.moveTo)!.id
    const keys = ((routes.data ?? []) as any[]).map((r) => String(r.source_key))
    const hit = keys.find((k) => k === `stage:${stageId}`) ?? null
    if (hit) res.move_skipped = hit
    else {
      try { const r = await moveForward(db, orgId, t.contact_id, fx.moveTo, 'call_task', pipelines); if (r.done !== 'unchanged') res.moved = fx.moveTo }
      catch (e) { err('pipeline', { code: (e as Error).message }) }
    }
  }
  const skipMeta = res.move_skipped ? { stage_move_skipped: res.move_skipped } : {}
  if (fx.contactedInsert) {
    const row = { ...fx.contactedInsert, contact_id: t.contact_id, metadata: { ...(fx.contactedInsert.metadata as object), ...skipMeta } }
    const { error: e } = await db.from('ad_events').insert(row)
    if (e && e.code !== '23505') err('contacted', e)
  } else if (fx.contactedPatch) {
    const { error: e } = await db.from('ad_events').update({ metadata: { ...fx.contactedPatch.metadata, ...skipMeta } }).eq('id', fx.contactedPatch.id)
    if (e) err('contacted', e)
  }
  if (fx.notNowInsert) {
    const { error: e } = await db.from('ad_events').insert({ ...fx.notNowInsert, contact_id: t.contact_id })
    if (e && e.code !== '23505') err('not_now', e)
  }
  if (fx.addTag) {
    const { data: cur, error: rErr } = await db.from('contacts').select('tags').eq('id', t.contact_id).maybeSingle()
    if (rErr) err('tags', rErr)
    else {
      const have = ((cur as any)?.tags ?? []) as string[]
      if (!have.includes(fx.addTag)) {
        const { error: e } = await db.from('contacts').update({ tags: [...have, fx.addTag] }).eq('id', t.contact_id)
        if (e) err('tags', e)
      }
    }
  }
  if (fx.revokeSms) {
    const { error: e } = await db.rpc('record_consent', revokeArgs(t.contact_id, t.id, staffUserId))
    if (e) err('consent', e)
  }
  if (fx.taskDone) {
    const q = db.from('tasks').update({ status: 'done', completed_at: nowIso, updated_at: nowIso }).eq('org_id', orgId)
    const { data: closed, error: e } = fx.closeAllOpen
      ? await q.eq('contact_id', t.contact_id).eq('source', CALL_TASK_SOURCE).eq('source_id', cyy.pipeline.id).in('status', ['todo', 'in_progress']).select('id')
      : await q.eq('id', t.id).select('id')
    if (e) err('task', e); else res.closed = (closed ?? []).length
  }
  return res
}

/** Pure: how many contacts an import is about to CREATE would get a call task (a usable phone, not an existing client). */
export function newContactTasks(rows: Array<{ phone: string | null; existingClient: boolean }>): number {
  return rows.filter((r) => !!last10(r.phone) && !r.existingClient).length
}
