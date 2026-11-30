// src/lib/mail/priority.ts
// The Inbox priority control and what triage learns from it (inbox learning build 1, hub_251,
// docs/plans/hub-inbox-learning-rulings.md).
//   a correction   one hub_priority_feedback row, written when a person's save changes the priority or the category:
//                  the sender address and domain, what triage said and what the person chose (priority and category),
//                  a reason key, who and when. No subject, summary or body.
//   the lookup     before triage calls the model, up to MAX_CORRECTIONS corrections from the SAME connection only
//                  (a private mailbox's corrections never inform another mailbox): same sender address first, then
//                  same sender domain, then same agent category, newest first within each tier.
//   the block      they reach the model as data lines (sender, category, agent said X / owner chose Y, reason) in a
//                  fenced <past_corrections> block. The model's answer is stored as is: nothing overrides it after.
import type { SupabaseClient } from '@supabase/supabase-js'
import { CATEGORIES, type Category } from '@/lib/mail/triage'

export const PRIORITY_VALUES = ['urgent', 'normal', 'low'] as const
export type PriorityValue = (typeof PRIORITY_VALUES)[number]
export const PRIORITY_REASONS = ['key_relationship', 'revenue', 'time_sensitive', 'can_wait', 'not_for_me'] as const
export type PriorityReason = (typeof PRIORITY_REASONS)[number]
export const REASON_LABEL: Record<PriorityReason, string> = {
  key_relationship: 'Key relationship', revenue: 'Revenue at stake', time_sensitive: 'Time-sensitive', can_wait: 'Can wait', not_for_me: 'Not for me',
}
export const MAX_CORRECTIONS = 15

export interface Correction {
  id: string
  sender_address: string | null
  agent_priority: string | null
  user_priority: string
  agent_category: string | null
  user_category: string
  reason: string | null
  created_at: string
}

const COLS = 'id, sender_address, sender_domain, agent_priority, user_priority, agent_category, user_category, reason, created_at'
const isReason = (r: unknown): r is PriorityReason => (PRIORITY_REASONS as readonly unknown[]).includes(r)

/** The lower-case sender address and its domain, or nulls when the address is not usable. */
export function senderParts(from: unknown): { address: string | null; domain: string | null } {
  const address = String(from ?? '').trim().toLowerCase()
  const at = address.lastIndexOf('@')
  if (at < 1 || at === address.length - 1 || /\s/.test(address)) return { address: null, domain: null }
  return { address, domain: address.slice(at + 1) }
}

/** Up to MAX_CORRECTIONS corrections for new mail from fromAddress, from THIS connection only. [] on any read error. */
export async function loadCorrections(db: SupabaseClient, connectionId: string, fromAddress: string | null): Promise<Correction[]> {
  const { address, domain } = senderParts(fromAddress)
  // every read goes through this one query: the connection filter lives in one place
  const scoped = () => db.from('hub_priority_feedback').select(COLS).eq('connection_id', connectionId)
  const out: Correction[] = []
  const seen = new Set<string>()
  const take = (rows: any[] | null) => {
    for (const r of rows ?? []) {
      if (out.length >= MAX_CORRECTIONS || seen.has(r.id)) continue
      seen.add(r.id)
      out.push({ id: r.id, sender_address: r.sender_address ?? null, agent_priority: r.agent_priority ?? null, user_priority: r.user_priority,
        agent_category: r.agent_category ?? null, user_category: r.user_category, reason: r.reason ?? null, created_at: r.created_at })
    }
  }
  try {
    if (address) {
      const { data, error } = await scoped().eq('sender_address', address).order('created_at', { ascending: false }).limit(MAX_CORRECTIONS)
      if (error) return []
      take(data as any[])
    }
    if (domain && out.length < MAX_CORRECTIONS) {
      const { data, error } = await scoped().eq('sender_domain', domain).order('created_at', { ascending: false }).limit(MAX_CORRECTIONS)
      if (error) return []
      take(data as any[])
    }
    // tier 3: there is no category before the call, so the hint is the newest agent category already found
    const hint = out.find((c) => c.agent_category)?.agent_category
    if (hint && out.length < MAX_CORRECTIONS) {
      const { data, error } = await scoped().eq('agent_category', hint).order('created_at', { ascending: false }).limit(MAX_CORRECTIONS)
      if (error) return []
      take(data as any[])
    }
  } catch {
    return []
  }
  return out
}

/** The lines the model reads: sender, category and priority (agent vs owner), reason. Never a subject or body. */
export function correctionLines(cs: Correction[]): string[] {
  const clean = (s: string | null) => (s ?? 'unknown').replace(/[<>\r\n]/g, '').slice(0, 200)
  return cs.slice(0, MAX_CORRECTIONS).map((c) =>
    `- sender: ${clean(c.sender_address)}; category: agent said ${c.agent_category ?? 'unset'}, owner chose ${c.user_category}; ` +
    `priority: agent said ${c.agent_priority ?? 'unset'}, owner chose ${c.user_priority}; reason: ${isReason(c.reason) ? REASON_LABEL[c.reason] : 'none given'}`)
}

/** A PATCH body's priority, category and reason, checked against their lists. */
export function parseCorrection(body: any):
  | { ok: true; priority: PriorityValue | null; category: Category | null; reason: PriorityReason | null }
  | { ok: false; error: string } {
  const priority = body.priority === undefined ? null : PRIORITY_VALUES.find((p) => p === body.priority)
  if (priority === undefined) return { ok: false, error: 'Priority must be urgent, normal or low.' }
  const category = body.category === undefined ? null : CATEGORIES.find((c) => c === body.category)
  if (category === undefined) return { ok: false, error: 'Unknown category.' }
  const reason = body.reason == null ? null : PRIORITY_REASONS.find((r) => r === body.reason)
  if (reason === undefined) return { ok: false, error: 'Unknown reason.' }
  if (!priority && !category) return { ok: false, error: 'Choose a priority or a category.' }
  return { ok: true, priority, category, reason }
}

const MEANS: Record<PriorityValue, string> = {
  urgent: 'needs a reply or action today',
  normal: 'needs attention this week',
  low: 'no action needed',
}
/** "Why this priority" in the review pane: a person's choice, or triage's rule for that level. */
export function priorityWhy(priority: string | null, category: string | null, correction: { reason: string | null; byViewer: boolean } | null): string {
  const p = PRIORITY_VALUES.find((x) => x === priority)
  if (!p) return 'Not classified yet.'
  if (correction) {
    const why = isReason(correction.reason) ? `: ${REASON_LABEL[correction.reason]}` : ''
    return `Set to ${p} by ${correction.byViewer ? 'you' : 'a teammate'}${why}.`
  }
  return `Triage marked it ${p} (${MEANS[p]})${category ? ` as ${category.replace(/_/g, ' ')}` : ''}.`
}
