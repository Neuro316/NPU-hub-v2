// src/lib/campaigns/active.ts
// The campaign a unit of intake work belongs to, carried down the call chain (hub_271, hub-analytics inbox 016).
// The intake writers (Klaviyo, Meta, Zoom, bookings, call tasks, text enrolment) read "the Choose Your Year settings"
// and "the Choose Your Year pipeline" in ~20 places. Instead of threading a campaign through every signature of live
// lead code, a route resolves the campaign once (campaigns.ts resolveCampaign) and runs its work inside
// runInCampaign(); the two readers below answer for that campaign. OUTSIDE runInCampaign they answer with today's
// constants (hub_cyy, pipeline-cyy-dec15), so every path that does not opt in, and every fallback, behaves exactly as
// before. Server code only (AsyncLocalStorage).
import { AsyncLocalStorage } from 'node:async_hooks'
import { PIPELINE_ID, SETTINGS_KEY, TAGS } from '@/lib/ads/contract'

export interface CampaignRef { key: string; settingsKey: string; pipelineKey: string; label?: string; eventAt?: string | null }

/** Choose Your Year Dec 15: its records, tags and ids stay exactly as they were written before campaigns existed. */
export const FIRST_CAMPAIGN_KEY = 'cyy_dec15'
/** A sign-up nobody can place while campaigns run side by side (inbox 019 point 4). Never a hub_campaigns row. */
export const UNASSIGNED_KEY = 'unassigned'

const store = new AsyncLocalStorage<CampaignRef>()

/** Runs fn with this campaign as the active one for everything it awaits. */
export function runInCampaign<T>(c: CampaignRef, fn: () => T): T {
  return store.run({ key: c.key, settingsKey: c.settingsKey, pipelineKey: c.pipelineKey, label: c.label, eventAt: c.eventAt }, fn)
}

/** The org_settings key of the active campaign's settings: hub_cyy outside runInCampaign. */
export const activeSettingsKey = (): string => store.getStore()?.settingsKey ?? SETTINGS_KEY
/** The pipelines.legacy_key of the active campaign's pipeline: pipeline-cyy-dec15 outside runInCampaign. */
export const activePipelineKey = (): string => store.getStore()?.pipelineKey ?? PIPELINE_ID
/** The active campaign's key, or null outside runInCampaign. */
export const activeCampaignKey = (): string | null => store.getStore()?.key ?? null
/** The active campaign's event time, or null. */
export const activeEventAt = (): string | null => store.getStore()?.eventAt ?? null

/**
 * The campaign tag a sign-up gets: the campaign's label without its commas ("Choose Your Year, Dec 30" is tagged
 * "Choose Your Year Dec 30", the same shape as TAGS.campaign). null for an unassigned sign-up: no campaign tag at all.
 */
export function activeCampaignTag(): string | null {
  const c = store.getStore()
  if (!c || c.key === FIRST_CAMPAIGN_KEY) return TAGS.campaign
  if (c.key === UNASSIGNED_KEY) return null
  return String(c.label ?? c.key).replace(/,/g, '').replace(/\s+/g, ' ').trim()
}

/** A per-person registration id of this campaign: klaviyo:<id> is klaviyo:<key>:<id>; Dec 15 keeps its own ids. */
export function scopedExternalId(externalId: string): string {
  const k = activeCampaignKey()
  return !k || k === FIRST_CAMPAIGN_KEY ? externalId : externalId.replace(/^([a-z]+):/, `$1:${k}:`)
}

/** The metadata a registration record carries to say which campaign it is (none for Dec 15, as before). */
export function campaignMeta(): Record<string, string> {
  const k = activeCampaignKey()
  return !k || k === FIRST_CAMPAIGN_KEY ? {} : { campaign: k }
}
