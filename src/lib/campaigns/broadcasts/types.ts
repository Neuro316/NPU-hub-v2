// src/lib/campaigns/broadcasts/types.ts
// Shapes for the broadcast engine (hub_253 revision 2: hub_broadcasts, hub_broadcast_sends). No I/O here.
//
// A broadcast is one email to a snapshotted audience. It is backed by a one-step funnel_campaigns row (campaign_id),
// so every send goes through public.gate_check and public.claim_send with that campaign, exactly as
// src/lib/marketing/engine.ts calls them, and lands in message_sends and send_log like any campaign send.
import type { Flags } from '@/lib/marketing/flags'
import type { SendPolicy } from '@/lib/marketing/policy'

/** One invocation processes at most this many rows: the engine's own per-run limit (processCampaignSteps limit 25). */
export const CHUNK_SIZE = 25

/**
 * One invocation stops starting new rows once this much time has passed, and returns what remains. A route has 60 s;
 * a gate check measured about 1 s per contact on nonprod (report 008), so 25 rows may not fit. Rows it does not reach
 * stay released and unclaimed for the next invocation.
 */
export const TIME_BUDGET_MS = 40_000

export type BroadcastStatus = 'draft' | 'dry_run' | 'scheduled' | 'sending' | 'paused' | 'sent'
export type BroadcastKind = 'one_off' | 'newsletter'
export type RowStatus = 'pending' | 'denied' | 'deferred' | 'dry_run' | 'sending' | 'sent' | 'skipped' | 'failed' | 'suppressed' | 'bounced'
/** dry: batch 0, every allowed message is recorded as a dry run whatever the gate's mode. send: batches 1 and up. */
export type Phase = 'dry' | 'send'

export interface ResumeEntry { at: string; by: string; complained: number; sent_count: number }

export interface DryRunResult {
  run: number
  started_at: string
  completed_at: string | null
  counts?: DryRunCounts
}

export interface DryRunCounts {
  audience: number
  would_send: number
  deferred: number
  skipped: number
  /** gate reason (as send_log records it) to the number of people denied for it */
  denied: Record<string, number>
}

export interface Broadcast {
  id: string
  org_id: string
  name: string
  kind: BroadcastKind
  smart_list_id: string | null
  exclude_smart_list_id: string | null
  subject: string | null
  body_ref: string | null
  status: BroadcastStatus
  scheduled_for: string | null
  sent_count: number
  delivered: number
  opened: number
  clicked: number
  replied: number
  unsubscribed: number
  complained: number
  batch_size: number
  complaint_threshold: number
  paused_at: string | null
  pause_reason: string | null
  resume_log: ResumeEntry[]
  dry_run_result: DryRunResult | null
  campaign_id: string | null
  /** the inbox preview line (hub_259); absent until that migration is applied */
  preview_text?: string | null
  created_by: string | null
  created_at: string
  updated_at: string
}

export interface SendRow {
  id: string
  broadcast_id: string
  contact_id: string
  message_send_id: string | null
  status: RowStatus
  batch_number: number | null
  retry_at: string | null
}

/** The backing campaign's one step: where claim_send's caller and the renderer read the copy. */
export interface StepCopy { id: string; subject: string | null; body: string | null }

export type Gate = {
  decision: 'allow' | 'deny' | 'defer'
  mode: 'live' | 'dry_run'
  reason: string
  step: string
  to_address: string | null
  consent_event_id: string | null
  contact_id?: string
  retry_at?: string
}

export interface ClaimArgs {
  contactId: string
  dedupeKey: string
  campaignId: string
  stepId: string
  mode: 'live' | 'dry_run'
  to: string | null
  consentEventId: string | null
  snapshot: Record<string, unknown>
}

export interface PriorSend { id: string; status: string; skip_reason: string | null; error_code?: string | null }

/** A message_sends row linked to the broadcast through hub_broadcast_sends.message_send_id. */
export interface LinkedSend {
  id: string
  contact_id: string | null
  to_address: string | null
  status: string
  dry_run: boolean
  sent_at: string | null
  delivered_at: string | null
  opened_at: string | null
  clicked_at: string | null
  complained_at: string | null
}

export interface Counters {
  sent_count: number
  delivered: number
  opened: number
  clicked: number
  complained: number
  unsubscribed: number
  replied: number
}

/** One group of rows: how many rows of a batch (null = not released) are in a status. */
export interface TallyRow { batch_number: number | null; status: RowStatus; n: number }

export interface MergeContactRow { first_name: string | null; last_name: string | null; email: string | null; phone: string | null }

/**
 * Everything the broadcast engine reads or writes. src/lib/campaigns/broadcasts/supabase-store.ts implements it with
 * the service role; scripts/campaigns/broadcast-tamper.cjs implements it in memory.
 */
export interface BroadcastStore {
  getBroadcast(id: string): Promise<Broadcast | null>
  listBroadcastIds(status: BroadcastStatus): Promise<string[]>
  /** Conditional update: applies only while the status is one of fromStatus. True when one row changed. */
  patchBroadcast(id: string, patch: Partial<Broadcast>, fromStatus: BroadcastStatus[]): Promise<boolean>
  getStep(b: Broadcast): Promise<StepCopy | null>
  /** the org's discovery booking link, through the function engine.ts uses (checkout-link.ts discoveryBookingUrl) */
  bookingUrl(orgId: string): Promise<string | null>

  /** One pending row per contact; an existing (broadcast_id, contact_id) is left alone. Returns rows added. */
  insertPending(broadcastId: string, orgId: string, contactIds: string[]): Promise<number>
  tally(broadcastId: string): Promise<TallyRow[]>
  /** Stamps batchNumber on at most `limit` pending, unreleased rows, in contact_id order. Returns rows stamped. */
  releaseRows(broadcastId: string, batchNumber: number, limit: number): Promise<number>
  /** Rows to work on now, in a stable order, never one that already has a message_send_id. */
  dueRows(broadcastId: string, phase: Phase, now: Date, limit: number): Promise<SendRow[]>
  /** Updates one row. With onlyIfUnsent the update applies only while message_send_id is null. */
  updateRow(rowId: string, patch: Partial<SendRow>, onlyIfUnsent: boolean): Promise<boolean>
  /**
   * A provider deferral: the row lets go of its failed message and waits for retryAt, as status deferred with no
   * message_send_id. Applies only while the row still holds that message. True when the row changed.
   */
  deferRow(rowId: string, sendId: string, retryAt: string): Promise<boolean>
  /** Every row back to pending, unreleased, no message (start of a dry run, and start of sending). */
  resetRows(broadcastId: string): Promise<void>
  /** Brings rows still 'sending' in line with their message_sends row (a crash or the engine's reaper). */
  syncSendingRows(broadcastId: string): Promise<void>

  gate(p: { contactId: string; campaignId: string; now: Date }): Promise<Gate>
  priorSends(contactId: string, dedupeKey: string): Promise<PriorSend[]>
  claim(p: ClaimArgs): Promise<string | null>
  claimedSend(contactId: string, dedupeKey: string): Promise<{ id: string; status: string } | null>
  storeRendered(sendId: string, subject: string | null, body: string): Promise<void>
  markSend(sendId: string, patch: Record<string, unknown>, onlyIfStatus?: string): Promise<void>

  contact(contactId: string): Promise<MergeContactRow | null>
  orgName(orgId: string): Promise<string>
  flags(orgId: string): Promise<Flags>
  policy(orgId: string): Promise<SendPolicy | null>

  linkedSends(broadcastId: string): Promise<LinkedSend[]>
  unsubscribedSendIds(sendIds: string[]): Promise<string[]>
  repliedSendIds(orgId: string, sends: LinkedSend[]): Promise<string[]>
  /** The latest gate decision per contact for a campaign since a time, as send_log records it. */
  gateDecisions(campaignId: string, since: string): Promise<Array<{ contact_id: string; decision: string; reason: string }>>
}
