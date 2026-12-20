// /api/campaigns (hub_271, hub-analytics inbox 016). Superadmins only, like the Ads page. The campaign setup form.
//   GET    the campaigns (with their routing settings) and the pipelines a new campaign may use.
//   POST   create a campaign (planned): a hub_campaigns row and its own org_settings key hub_cmp_<key>. Never edits
//          hub_cyy and never touches another campaign.
//   PATCH  { key, action: 'activate' | 'complete' | 'reopen' }: complete freezes the scorecard snapshot; reopen clears it.
//   PATCH  { action: 'assign', event_id, key }: files an unassigned sign-up under that campaign (lib/campaigns/assign.ts).
// Service role through withStaff. When hub_271 is not applied the answer says so; nothing else is affected.
import { NextRequest, NextResponse } from 'next/server'
import { withStaff, forbidden } from '@/lib/api-guard'
import { NP_ORG } from '@/lib/ads/spend'
import { parseHubAds } from '@/lib/ads/roi'
import { SETTINGS_KEY } from '@/lib/ads/contract'
import { loadCampaigns, DEFAULT_CAMPAIGN } from '@/lib/campaigns/campaigns'
import { validateSetup, newCampaignSettings } from '@/lib/campaigns/setup'
import { completeCampaign, reopenCampaign } from '@/lib/campaigns/entry'
import { unassignedSignups, assignSignup } from '@/lib/campaigns/assign'

export const dynamic = 'force-dynamic'
export const maxDuration = 60
const ONLY = 'Campaigns are set up by superadmins.'
const NEEDS_TABLE = 'The campaigns table is not in this database yet (hub_271 needs applying). Nothing was changed.'

async function settingsOf(db: any, keys: string[]): Promise<Record<string, unknown>> {
  const { data } = await db.from('org_settings').select('setting_key, setting_value').eq('org_id', NP_ORG).in('setting_key', keys)
  return Object.fromEntries(((data ?? []) as any[]).map((r) => [r.setting_key, r.setting_value]))
}

export const GET = withStaff(async (_req: NextRequest, ctx) => {
  if (!ctx.isSuperadmin) return forbidden(ONLY)
  const list = await loadCampaigns(ctx.db, NP_ORG)
  const settings = await settingsOf(ctx.db, list.campaigns.map((c) => c.settingsKey))
  const { data: pipes } = await ctx.db.from('pipelines').select('legacy_key, name').eq('org_id', NP_ORG).is('archived_at', null).order('name')
  const taken = new Set(list.campaigns.map((c) => c.pipelineKey))
  const waiting = await unassignedSignups(ctx.db, NP_ORG)
  const ids = Array.from(new Set(waiting.rows.map((r) => r.contact_id)))
  const { data: people } = ids.length ? await ctx.db.from('contacts').select('id, first_name, last_name, email').in('id', ids) : { data: [] }
  const who = new Map(((people ?? []) as any[]).map((p) => [p.id, p]))
  return NextResponse.json({
    source: list.source, reason: list.reason,
    unassigned: waiting.rows.map((r) => { const p = who.get(r.contact_id); return { ...r, name: p ? [p.first_name, p.last_name].filter(Boolean).join(' ') : '', email: p?.email ?? '' } }),
    unassigned_failed: waiting.failed,
    campaigns: list.campaigns.map((c) => {
      const s = (settings[c.settingsKey] ?? {}) as Record<string, unknown>
      return { key: c.key, label: c.label, status: c.status, event_at: c.eventAt, ad_start: c.adStart, ad_end: c.adEnd, pipeline_key: c.pipelineKey,
        settings_key: c.settingsKey, show_rate_target: c.showRateTarget, frozen_at: c.frozenAt, meeting_id: s.meeting_id ?? null,
        meta_form_ids: s.meta_form_ids ?? [], klaviyo_list_ids: s.klaviyo_list_ids ?? [], workshop_date: s.workshop_date ?? null }
    }),
    pipelines: ((pipes ?? []) as any[]).filter((p) => p.legacy_key && !taken.has(p.legacy_key)).map((p) => ({ key: p.legacy_key, name: p.name })),
  })
})

export const POST = withStaff(async (req: NextRequest, ctx) => {
  if (!ctx.isSuperadmin) return forbidden(ONLY)
  const body = await req.json().catch(() => null)
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Send the form as JSON.' }, { status: 400 })
  const list = await loadCampaigns(ctx.db, NP_ORG)
  if (list.source === 'fallback' && list.reason === 'table_missing') return NextResponse.json({ error: NEEDS_TABLE }, { status: 409 })
  if (list.source === 'fallback' && list.reason === 'kill_switch') return NextResponse.json({ error: 'Campaigns are switched off (org_settings hub_campaigns enabled false). Switch them on first.' }, { status: 409 })
  const settings = await settingsOf(ctx.db, [...list.campaigns.map((c) => c.settingsKey), SETTINGS_KEY])
  const { data: pipes } = await ctx.db.from('pipelines').select('legacy_key').eq('org_id', NP_ORG).is('archived_at', null)
  const v = validateSetup(body, list.campaigns.map((c) => ({ campaign: c, settings: settings[c.settingsKey] })), ((pipes ?? []) as any[]).map((p) => String(p.legacy_key)))
  if (!v.ok) return NextResponse.json({ error: v.error }, { status: 422 })
  const base = settings[DEFAULT_CAMPAIGN.settingsKey] ?? settings[SETTINGS_KEY]
  // settings first, then the row: a campaign row never points at a missing key. A refusal leaves nothing half-made.
  const { error: sErr } = await ctx.db.from('org_settings').insert({ org_id: NP_ORG, setting_key: v.row.settings_key, setting_value: newCampaignSettings(base, v) })
  if (sErr) return NextResponse.json({ error: sErr.code === '23505' ? 'That campaign key is already in use.' : 'The campaign settings could not be saved.' }, { status: 500 })
  const { error: cErr } = await ctx.db.from('hub_campaigns').insert({ org_id: NP_ORG, ...v.row })
  if (cErr) {
    await ctx.db.from('org_settings').delete().eq('org_id', NP_ORG).eq('setting_key', v.row.settings_key)
    return NextResponse.json({ error: cErr.code === '42P01' || cErr.code === 'PGRST205' ? NEEDS_TABLE : 'The campaign could not be saved.' }, { status: cErr.code === '42P01' || cErr.code === 'PGRST205' ? 409 : 500 })
  }
  return NextResponse.json({ ok: true, key: v.row.key, settings_key: v.row.settings_key })
})

export const PATCH = withStaff(async (req: NextRequest, ctx) => {
  if (!ctx.isSuperadmin) return forbidden(ONLY)
  const body = (await req.json().catch(() => null)) as { key?: unknown; action?: unknown; event_id?: unknown } | null
  const key = typeof body?.key === 'string' ? body.key : ''
  if (key && body?.action === 'assign' && typeof body.event_id === 'string') {
    const r = await assignSignup(ctx.db, NP_ORG, body.event_id, key, ctx.userId)
    return r.ok ? NextResponse.json({ ok: true, outcome: r.outcome }) : NextResponse.json({ error: r.error }, { status: 409 })
  }
  if (!key || (body?.action !== 'complete' && body?.action !== 'reopen' && body?.action !== 'activate')) return NextResponse.json({ error: 'Send key and action (complete, reopen or activate).' }, { status: 400 })
  if (body.action === 'activate') {
    const { error } = await ctx.db.from('hub_campaigns').update({ status: 'active', updated_at: new Date().toISOString() }).eq('org_id', NP_ORG).eq('key', key).eq('status', 'planned')
    return error ? NextResponse.json({ error: 'The campaign could not be activated.' }, { status: 500 }) : NextResponse.json({ ok: true })
  }
  if (body.action === 'reopen') {
    const r = await reopenCampaign(ctx.db, NP_ORG, key)
    return r.ok ? NextResponse.json({ ok: true }) : NextResponse.json({ error: 'The campaign could not be reopened.' }, { status: 500 })
  }
  const { data: s } = await ctx.db.from('org_settings').select('setting_value').eq('org_id', NP_ORG).eq('setting_key', 'hub_ads').maybeSingle()
  const r = await completeCampaign(ctx.db, NP_ORG, key, parseHubAds((s as any)?.setting_value))
  if (r.ok) return NextResponse.json({ ok: true, frozen_at: r.frozen_at })
  const words = { not_found: 'No such campaign.', unavailable: `The scorecard is unavailable, so nothing was frozen: ${r.detail ?? ''}`, already_completed: 'That campaign is already completed and frozen.', write_failed: 'The snapshot could not be saved.' }
  return NextResponse.json({ error: words[r.error] }, { status: r.error === 'not_found' ? 404 : r.error === 'already_completed' ? 409 : 500 })
})
