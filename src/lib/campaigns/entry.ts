// src/lib/campaigns/entry.ts
// One campaign's scorecard entry for the dashboards: live from the database, or the frozen snapshot of a completed
// campaign (so later data changes cannot move its numbers). Also the freeze itself (inbox 016 item 4).
import type { SupabaseClient } from '@supabase/supabase-js'
import { webinarEntry, type ScorecardEntry } from '@/lib/ads/webinar-entry'
import type { HubAds, Webinar } from '@/lib/ads/roi'
import { NP_ORG } from '@/lib/ads/spend'
import { rowToCampaign, loadCampaigns, type Campaign } from '@/lib/campaigns/campaigns'

/** The Webinar the scorecard code reads, from a campaign. */
export const campaignWebinar = (c: Campaign): Webinar => ({
  key: c.key, label: c.label, pipelineKey: c.pipelineKey, settingsKey: c.settingsKey, showRateTarget: c.showRateTarget,
  adStart: c.adStart, adEnd: c.adEnd,
})

export type CampaignEntry = ScorecardEntry & {
  status: Campaign['status']
  /** when the snapshot was frozen; null while the entry is live */
  frozen_at: string | null
  /** completed with no snapshot (a status set by hand): shown live */
  not_frozen?: boolean
}

const isEntry = (v: unknown): v is ScorecardEntry => !!v && typeof v === 'object' && typeof (v as any).key === 'string' && typeof (v as any).state === 'string'

/** The other campaigns' Zoom meeting ids. A read failure is none: the scorecard is then as it was with one campaign. */
async function otherMeetings(db: SupabaseClient, orgId: string, key: string): Promise<string[]> {
  try {
    const others = (await loadCampaigns(db, orgId)).campaigns.filter((c) => c.key !== key)
    if (!others.length) return []
    const { data } = await db.from('org_settings').select('setting_key, setting_value').eq('org_id', orgId).in('setting_key', others.map((c) => c.settingsKey))
    return ((data ?? []) as any[]).map((r) => String(r.setting_value?.meeting_id ?? '')).filter(Boolean)
  } catch { return [] }
}

/** A completed campaign with a snapshot shows the snapshot; every other campaign is read live. Never throws. */
export async function campaignEntry(db: SupabaseClient, c: Campaign, ads: HubAds): Promise<CampaignEntry> {
  if (c.status === 'completed' && c.frozenAt && isEntry(c.snapshot)) {
    return { ...(c.snapshot as ScorecardEntry), key: c.key, label: c.label, status: c.status, frozen_at: c.frozenAt }
  }
  const live = await webinarEntry(db, { ...campaignWebinar(c), otherMeetings: await otherMeetings(db, NP_ORG, c.key) }, ads)
  return { ...live, status: c.status, frozen_at: null, ...(c.status === 'completed' ? { not_frozen: true } : {}) }
}

export type FreezeResult = { ok: true; frozen_at: string } | { ok: false; error: 'not_found' | 'unavailable' | 'already_completed' | 'write_failed'; detail?: string }

/**
 * Marks a campaign completed and freezes its scorecard in ONE update: the live entry is built first; a campaign whose
 * scorecard is unavailable is never frozen (a failure would be saved as its numbers). Service-role client only.
 */
export async function completeCampaign(db: SupabaseClient, orgId: string, key: string, ads: HubAds, now = new Date()): Promise<FreezeResult> {
  const { data, error } = await db.from('hub_campaigns').select('*').eq('org_id', orgId).eq('key', key).maybeSingle()
  if (error || !data) return { ok: false, error: 'not_found' }
  if ((data as any).status === 'completed' && (data as any).snapshot) return { ok: false, error: 'already_completed' }
  const c = rowToCampaign(data)
  if (!c) return { ok: false, error: 'not_found' }
  const entry = await webinarEntry(db, { ...campaignWebinar({ ...c, status: 'active' }), otherMeetings: await otherMeetings(db, orgId, key) }, ads)
  if (entry.state === 'unavailable') return { ok: false, error: 'unavailable', detail: entry.reason }
  const iso = now.toISOString()
  const { error: wErr } = await db.from('hub_campaigns').update({ status: 'completed', snapshot: entry, frozen_at: iso, completed_at: iso, updated_at: iso })
    .eq('org_id', orgId).eq('key', key)
  if (wErr) return { ok: false, error: 'write_failed', detail: wErr.code ?? 'unknown' }
  return { ok: true, frozen_at: iso }
}

/** Reopens a completed campaign: active again, snapshot cleared (its numbers are live again). */
export async function reopenCampaign(db: SupabaseClient, orgId: string, key: string, now = new Date()): Promise<{ ok: boolean }> {
  const iso = now.toISOString()
  const { error } = await db.from('hub_campaigns').update({ status: 'active', snapshot: null, frozen_at: null, completed_at: null, updated_at: iso })
    .eq('org_id', orgId).eq('key', key)
  return { ok: !error }
}
