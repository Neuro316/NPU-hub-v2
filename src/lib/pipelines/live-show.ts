// src/lib/pipelines/live-show.ts
// The Choose Your Year Dec 15 pipeline (hub_255): its stages, and the ONE forward-only move every writer uses
// (the Klaviyo import now; the Zoom import, the University events and the Meta webhook later).
//
// FORWARD ONLY: a card is added at the target stage when the contact has none in this pipeline; a card already there
// moves only to a stage that comes later in PIPELINE_STAGES order. Enrolled is final: a card at Enrolled never moves
// again. Not Now is the last stage, but it is not a dead end for a call (inbox 006 section 3 item 4): a card at Not Now
// moves to Discovery Booked, Discovery Held or Enrolled when that event arrives, and to nothing else. Other pipelines
// are never touched (hub_pipeline_place).
import type { SupabaseClient } from '@supabase/supabase-js'
import { PIPELINE_ID, PIPELINE_STAGES, type PipelineStageName } from '@/lib/ads/contract'
import { loadPipelines, placeContact, type PipelineRef, type StageRef } from '@/lib/pipelines/positions'
import { activePipelineKey } from '@/lib/campaigns/active'

export const STAGE_ORDER: readonly PipelineStageName[] = PIPELINE_STAGES.map((s) => s.name)
const FINAL: readonly PipelineStageName[] = ['Enrolled']
/** The stages a card at Not Now may still move to. */
export const REOPEN_FROM_NOT_NOW: readonly PipelineStageName[] = ['Discovery Booked', 'Discovery Held', 'Enrolled']

export const stageRank = (name: string | null | undefined): number => STAGE_ORDER.indexOf(name as PipelineStageName)

/**
 * Pure: whether a card at `current` (null: no card in this pipeline) may go to `target`.
 * 'add' when there is no card, 'move' when the target is later and the current stage is not final, else null.
 */
export function forwardMove(current: string | null, target: PipelineStageName): 'add' | 'move' | null {
  if (stageRank(target) === -1) return null
  if (current === null) return 'add'
  if (FINAL.includes(current as PipelineStageName)) return null
  if (current === 'Not Now') return REOPEN_FROM_NOT_NOW.includes(target) ? 'move' : null
  const from = stageRank(current)
  if (from === -1) return null
  return stageRank(target) > from ? 'move' : null
}

/**
 * The pipeline and its stages by name, from the tables; null when hub_255 has not been applied to this org. The pipeline
 * is the active campaign's (campaigns/active.ts), pipeline-cyy-dec15 outside a campaign. Dec 15's stages are found by
 * their legacy key, as always; another campaign's pipeline holds the same eight stages, found by name when its keys differ.
 */
export function cyyPipeline(pipelines: PipelineRef[], pipelineKey: string = activePipelineKey()): { pipeline: PipelineRef; stages: Map<PipelineStageName, StageRef> } | null {
  const pipeline = pipelines.find((p) => p.key === pipelineKey)
  if (!pipeline) return null
  const stages = new Map<PipelineStageName, StageRef>()
  for (const def of PIPELINE_STAGES) {
    const st = pipeline.stages.find((s) => s.key === def.id) ?? (pipelineKey === PIPELINE_ID ? undefined : pipeline.stages.find((s) => s.name.trim().toLowerCase() === def.name.toLowerCase()))
    if (!st) return null
    stages.set(def.name, st)
  }
  return { pipeline, stages }
}

export type MoveResult = { done: 'added' | 'moved' | 'unchanged'; reason?: string }

/**
 * Moves one contact forward to `target` in Choose Your Year Dec 15. Reads the contact's current card, decides with
 * forwardMove, and writes through hub_pipeline_place only when there is something to do: with only_forward, except for a
 * reopen from Not Now, which sits last on the board, so the database's position check would refuse it.
 */
export async function moveForward(db: SupabaseClient, orgId: string, contactId: string, target: PipelineStageName, source: string,
  pipelines?: PipelineRef[]): Promise<MoveResult> {
  const cyy = cyyPipeline(pipelines ?? await loadPipelines(db, orgId))
  if (!cyy) return { done: 'unchanged', reason: 'pipeline_missing' }
  const { data, error } = await db.from('contact_pipeline_positions').select('stage_id')
    .eq('contact_id', contactId).eq('pipeline_id', cyy.pipeline.id).maybeSingle()
  if (error) throw new Error(`positions read: ${error.code ?? 'unknown'}`)
  const curId = (data as { stage_id?: string } | null)?.stage_id ?? null
  const current = curId ? (cyy.pipeline.stages.find((s) => s.id === curId)?.name ?? '?') : null
  const move = forwardMove(current, target)
  if (!move) return { done: 'unchanged', reason: current === null ? 'unknown_target' : 'not_forward' }
  const r = await placeContact(db, contactId, cyy.stages.get(target)!.id, current !== 'Not Now', source)
  if (!r.placed) return { done: 'unchanged', reason: r.reason ?? 'not_placed' }
  return { done: move === 'add' ? 'added' : 'moved' }
}
