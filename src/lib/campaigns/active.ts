// src/lib/campaigns/active.ts
// The campaign a unit of intake work belongs to, carried down the call chain (hub_271, hub-analytics inbox 016).
// The intake writers (Klaviyo, Meta, Zoom, bookings, call tasks, text enrolment) read "the Choose Your Year settings"
// and "the Choose Your Year pipeline" in ~20 places. Instead of threading a campaign through every signature of live
// lead code, a route resolves the campaign once (campaigns.ts resolveCampaign) and runs its work inside
// runInCampaign(); the two readers below answer for that campaign. OUTSIDE runInCampaign they answer with today's
// constants (hub_cyy, pipeline-cyy-dec15), so every path that does not opt in, and every fallback, behaves exactly as
// before. Server code only (AsyncLocalStorage).
import { AsyncLocalStorage } from 'node:async_hooks'
import { PIPELINE_ID, SETTINGS_KEY } from '@/lib/ads/contract'

export interface CampaignRef { key: string; settingsKey: string; pipelineKey: string }

const store = new AsyncLocalStorage<CampaignRef>()

/** Runs fn with this campaign as the active one for everything it awaits. */
export function runInCampaign<T>(c: CampaignRef, fn: () => T): T {
  return store.run({ key: c.key, settingsKey: c.settingsKey, pipelineKey: c.pipelineKey }, fn)
}

/** The org_settings key of the active campaign's settings: hub_cyy outside runInCampaign. */
export const activeSettingsKey = (): string => store.getStore()?.settingsKey ?? SETTINGS_KEY
/** The pipelines.legacy_key of the active campaign's pipeline: pipeline-cyy-dec15 outside runInCampaign. */
export const activePipelineKey = (): string => store.getStore()?.pipelineKey ?? PIPELINE_ID
/** The active campaign's key, or null outside runInCampaign. */
export const activeCampaignKey = (): string | null => store.getStore()?.key ?? null
