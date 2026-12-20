// src/lib/campaigns/run.ts
// Resolve the campaign of a sign-up (or a scheduled pull) and run the intake work inside it (see active.ts).
// Never throws from resolution: any failure is the default campaign, so a sign-up is never dropped.
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadCampaigns, resolveCampaign, pullCampaigns, type CampaignHint, type Resolved, type Campaign } from '@/lib/campaigns/campaigns'
import { runInCampaign } from '@/lib/campaigns/active'
import { bookingOrg } from '@/lib/ads/booking-events'

/** Logs the decision without any person's data: the campaign key, where it came from and why. */
function note(tag: string, r: Resolved) {
  if (r.reason !== 'single' && r.reason !== 'no_hint') console.info(`${tag} campaign=${r.campaign.key} source=${r.source} reason=${r.reason}`)
}

/** Runs fn inside the campaign this hint names (or the default). The resolution is passed to fn. */
export async function inCampaign<T>(db: SupabaseClient, orgId: string, hint: CampaignHint, tag: string, fn: (r: Resolved) => Promise<T>): Promise<T> {
  const r = await resolveCampaign(db, orgId, hint)
  note(tag, r)
  return runInCampaign(r.campaign, () => fn(r))
}

/**
 * For the scheduled pulls (Zoom registrants, Meta leads, booking derivation): the default campaign first, then every
 * other campaign that is not completed, each run inside its own campaign. A failure of one never stops the next.
 * Returns each campaign's result (or its error name). With the table missing or off this is the default alone: today.
 */
export async function eachPullCampaign<T>(db: SupabaseClient, orgId: string, fn: (c: Campaign) => Promise<T>): Promise<{ key: string; ok: boolean; value?: T; error?: string }[]> {
  const list = await loadCampaigns(db, orgId)
  const out: { key: string; ok: boolean; value?: T; error?: string }[] = []
  for (const c of pullCampaigns(list.campaigns)) {
    try { out.push({ key: c.key, ok: true, value: await runInCampaign(c, () => fn(c)) }) }
    catch (e) { out.push({ key: c.key, ok: false, error: String((e as Error)?.name ?? 'Error') }) }
  }
  return out
}

/**
 * For the staff intake tools (CSV import, Zoom, backfill, Meta pull, calls): run inside the campaign named by the
 * request's `campaign` (JSON body field or query parameter, a campaign key). Absent: Dec 15, as before. A key that is
 * no campaign's is refused: a staff write never lands on a guess. The body is read from a clone.
 */
export async function withRequestCampaign(db: SupabaseClient, req: Request, fn: () => Promise<Response>): Promise<Response> {
  let key: string | null = null
  try {
    const body = await req.clone().json().catch(() => null)
    key = typeof body?.campaign === 'string' ? body.campaign : new URL(req.url).searchParams.get('campaign')
  } catch { key = null }
  if (!key) return fn()
  const org = await bookingOrg(db).catch(() => ({ orgId: null as string | null }))
  const c = org.orgId ? (await loadCampaigns(db, org.orgId)).campaigns.find((x) => x.key === key) : null
  if (!c) return Response.json({ error: `No campaign called ${key}. Nothing was written.` }, { status: 400 })
  return runInCampaign(c, fn)
}
