// Team activity trail (inbox 018): what one team member did in the Hub. Read only. Calls, texts, notes, pipeline
// moves (call_logs, crm_messages, contact_notes, contact_pipeline_positions: all keyed by the auth user id) and pages
// visited (usage_events, written under RLS user_id = auth.uid()). No page content, no message or note text.
import type { SupabaseClient } from '@supabase/supabase-js'
import { readOrgSetting } from '@/lib/org-vault'

export const TRAIL_SETTING_KEY = 'team_activity_trail'
/** Kill switch: org_settings team_activity_trail { enabled: false } hides the view and stops page logging. Absent = on. */
export function trailEnabled(value: unknown): boolean {
  return !(value && typeof value === 'object' && (value as any).enabled === false)
}
export async function trailOn(db: SupabaseClient, orgId: string): Promise<boolean> {
  try { return trailEnabled(await readOrgSetting(db, orgId, TRAIL_SETTING_KEY)) } catch { return true }
}

export type TrailKind = 'call' | 'text' | 'note' | 'move' | 'page'
export interface TrailEntry {
  kind: TrailKind
  at: string
  what: string
  contact_id: string | null
  contact_name: string | null
  href: string | null
}

const PER_SOURCE = 300
const contactHref = (id: string | null) => (id ? `/crm/contacts?open=${id}` : null)

export async function loadTeamActivity(db: SupabaseClient, o: { orgId: string; userId: string; from: string; to: string }): Promise<{ entries: TrailEntry[]; truncated: boolean }> {
  const { orgId, userId, from, to } = o
  const [calls, msgs, notes, moves, pages] = await Promise.all([
    db.from('call_logs').select('contact_id, direction, status, started_at, duration_seconds').eq('org_id', orgId).eq('actor_user_id', userId)
      .gte('started_at', from).lt('started_at', to).order('started_at', { ascending: false }).limit(PER_SOURCE),
    db.from('crm_messages').select('direction, sent_at, created_at, conversation_id').eq('org_id', orgId).eq('sent_by', userId)
      .gte('created_at', from).lt('created_at', to).order('created_at', { ascending: false }).limit(PER_SOURCE),
    db.from('contact_notes').select('contact_id, type, created_at').eq('org_id', orgId).eq('actor_user_id', userId)
      .gte('created_at', from).lt('created_at', to).order('created_at', { ascending: false }).limit(PER_SOURCE),
    db.from('contact_pipeline_positions').select('contact_id, moved_at, pipeline_id, stage_id').eq('org_id', orgId).eq('moved_by', userId)
      .gte('moved_at', from).lt('moved_at', to).order('moved_at', { ascending: false }).limit(PER_SOURCE),
    db.from('usage_events').select('event_target, occurred_at').eq('org_id', orgId).eq('user_id', userId).eq('event_type', 'page_view')
      .gte('occurred_at', from).lt('occurred_at', to).order('occurred_at', { ascending: false }).limit(PER_SOURCE),
  ])
  for (const r of [calls, msgs, notes, moves, pages]) if (r.error) throw new Error(`team activity read failed: ${r.error.code ?? 'error'}`)

  const convIds = Array.from(new Set((msgs.data ?? []).map((m: any) => m.conversation_id).filter(Boolean)))
  const convs = convIds.length ? (await db.from('conversations').select('id, contact_id').in('id', convIds)).data ?? [] : []
  const convContact = new Map<string, string>(convs.map((c: any) => [c.id, c.contact_id]))

  const stageIds = Array.from(new Set((moves.data ?? []).map((m: any) => m.stage_id).filter(Boolean)))
  const stages = stageIds.length ? (await db.from('pipeline_stages').select('id, name').in('id', stageIds)).data ?? [] : []
  const stageName = new Map<string, string>(stages.map((s: any) => [s.id, s.name]))

  const entries: TrailEntry[] = []
  const push = (kind: TrailKind, at: string | null, what: string, contactId: string | null) => {
    if (at) entries.push({ kind, at, what, contact_id: contactId, contact_name: null, href: contactHref(contactId) })
  }
  for (const c of calls.data ?? []) {
    const secs = Number((c as any).duration_seconds) || 0
    push('call', (c as any).started_at, `${(c as any).direction === 'inbound' ? 'Took' : 'Made'} a call (${(c as any).status ?? 'unknown'}${secs ? `, ${Math.floor(secs / 60)}m ${secs % 60}s` : ''})`, (c as any).contact_id)
  }
  for (const m of msgs.data ?? []) push('text', (m as any).sent_at || (m as any).created_at, 'Sent a text', convContact.get((m as any).conversation_id) ?? null)
  for (const n of notes.data ?? []) push('note', (n as any).created_at, 'Saved a note', (n as any).contact_id)
  for (const v of moves.data ?? []) push('move', (v as any).moved_at, `Moved a card to ${stageName.get((v as any).stage_id) ?? 'a stage'}`, (v as any).contact_id)
  for (const p of pages.data ?? []) {
    entries.push({ kind: 'page', at: (p as any).occurred_at, what: `Visited ${(p as any).event_target}`, contact_id: null, contact_name: null, href: String((p as any).event_target).startsWith('/') ? (p as any).event_target : null })
  }

  const ids = Array.from(new Set(entries.map((e) => e.contact_id).filter(Boolean))) as string[]
  if (ids.length) {
    const { data: cs } = await db.from('contacts').select('id, first_name, last_name').eq('org_id', orgId).in('id', ids)
    const nm = new Map<string, string>((cs ?? []).map((c: any) => [c.id, `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim() || 'Unnamed contact']))
    for (const e of entries) if (e.contact_id) e.contact_name = nm.get(e.contact_id) ?? null
  }
  entries.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
  const truncated = [calls, msgs, notes, moves, pages].some((r) => (r.data?.length ?? 0) >= PER_SOURCE)
  return { entries, truncated }
}
