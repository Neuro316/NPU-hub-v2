// The Unassigned row (inbox 019 point 4): sign-ups nobody could place, and putting one into a campaign. Assigning files
// the same record under the campaign, adds its tag and places the card at Registered. It enrolls in nothing and sends
// nothing. Service-role client only.
import type { SupabaseClient } from '@supabase/supabase-js'
import { runInCampaign, scopedExternalId, campaignMeta, activeCampaignTag, UNASSIGNED_KEY } from '@/lib/campaigns/active'
import { loadCampaigns } from '@/lib/campaigns/campaigns'
import { addMissingTags, listeningRoutes } from '@/lib/ads/klaviyo-import'
import { cyyPipeline } from '@/lib/pipelines/live-show'
import { loadPipelines, placeContact } from '@/lib/pipelines/positions'

export interface UnassignedSignup { id: string; contact_id: string; at: string; source: string; reason: string; workshop: string | null; utm_campaign: string | null }

/** Never throws: a read failure is an empty list with failed true, so the dashboard says so instead of showing zero. */
export async function unassignedSignups(db: SupabaseClient, orgId: string): Promise<{ rows: UnassignedSignup[]; failed: boolean }> {
  const { data, error } = await db.from('ad_events').select('id, contact_id, at, source, metadata').eq('org_id', orgId).eq('event', 'lead')
    .eq('metadata->>campaign', UNASSIGNED_KEY).order('at', { ascending: false }).limit(500)
  if (error) return { rows: [], failed: true }
  return { failed: false, rows: ((data ?? []) as any[]).map((r) => ({ id: r.id, contact_id: r.contact_id, at: r.at, source: r.source,
    reason: String(r.metadata?.unassigned_reason ?? 'unknown'), workshop: r.metadata?.workshop ?? null, utm_campaign: r.metadata?.utm_campaign ?? null })) }
}

export type AssignResult = { ok: true; outcome: 'assigned' | 'already_there'; card: boolean } | { ok: false; error: string }

export async function assignSignup(db: SupabaseClient, orgId: string, eventId: string, key: string, by: string | null, now = new Date()): Promise<AssignResult> {
  const c = (await loadCampaigns(db, orgId)).campaigns.find((x) => x.key === key)
  if (!c) return { ok: false, error: 'No such campaign.' }
  const { data, error } = await db.from('ad_events').select('id, contact_id, external_id, metadata').eq('org_id', orgId).eq('id', eventId).eq('event', 'lead').maybeSingle()
  const row = data as { id: string; contact_id: string; external_id: string; metadata: Record<string, unknown> } | null
  if (error || !row || row.metadata?.campaign !== UNASSIGNED_KEY) return { ok: false, error: 'That sign-up is not waiting to be assigned.' }
  return runInCampaign(c, async (): Promise<AssignResult> => {
    const cyy = cyyPipeline(await loadPipelines(db, orgId))
    if (!cyy) return { ok: false, error: `The pipeline ${c.pipelineKey} is missing or lacks a stage.` }
    const tag = activeCampaignTag()!, stage = cyy.stages.get('Registered')!.id
    const routes = await db.from('campaign_routes').select('source_key').eq('org_id', orgId).eq('active', true)
    if (routes.error) return { ok: false, error: 'The campaign routes could not be read. Nothing was changed.' }
    if (listeningRoutes(((routes.data ?? []) as any[]).map((r) => String(r.source_key)), [tag], [stage]).length) return { ok: false, error: 'An active campaign route listens on this tag or stage, so nothing was changed.' }
    const { campaign: _c, unassigned_reason: why, ...kept } = row.metadata
    const metadata = { ...kept, ...campaignMeta(), assigned_from: why ?? null, assigned_by: by, assigned_at: now.toISOString() }
    const up = await db.from('ad_events').update({ metadata, external_id: scopedExternalId(row.external_id.replace(`:${UNASSIGNED_KEY}:`, ':')) }).eq('id', row.id)
    if (up.error?.code === '23505') {
      // they are already registered in that campaign: this copy stops waiting
      const done = await db.from('ad_events').update({ metadata: { ...row.metadata, campaign: 'assigned_duplicate', assigned_at: now.toISOString() } }).eq('id', row.id)
      return done.error ? { ok: false, error: 'The sign-up could not be updated.' } : { ok: true, outcome: 'already_there', card: false }
    }
    if (up.error) return { ok: false, error: 'The sign-up could not be updated.' }
    const tagged = await addMissingTags(db, row.contact_id, [tag])
    let card = false
    try { card = !!(await placeContact(db, row.contact_id, stage, true, 'campaign_assign')).placed } catch { return { ok: false, error: 'Assigned, but the card could not be placed. Place it by hand.' } }
    if (tagged.code) return { ok: false, error: 'Assigned, but the campaign tag could not be added. Add it by hand.' }
    return { ok: true, outcome: 'assigned', card }
  })
}
