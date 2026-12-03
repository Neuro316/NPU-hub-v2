// /api/analytics/ads: the Ads dashboard's data (src/app/(dashboard)/analytics/ads). Platform superadmins only, the
// same gate as the Growth Dashboard (withStaff plus isSuperadmin); anyone else gets 403.
//   GET ?range=7|30|90 (default 30): hub_ads settings, hook rows H0 to H6 and W1 with totals, the baseline by
//     campaign_name, every campaign of the last 90 days with its spend (before the include filter), the import status
//     and email health per send. Reads ad_spend_daily, org_settings, job_runs, message_sends, funnel_campaigns and
//     contacts.email_unsubscribed_at, server side. No Hub lead table is read in this round.
//   POST { action: 'import', days?: 1..90 }: runs the spend import now, recorded in job_runs as ads-spend. Without days
//     it runs the scheduled plan (last 7 days, then the backfill from where it stopped).
// The Neuro Progeny org is the only one with an ad account (META_AD_ACCOUNT_ID), so every read is for it.
import { NextRequest, NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { withStaff, forbidden, bad } from '@/lib/api-guard'
import { withJobRun } from '@/lib/marketing/job-runs'
import { nyParts } from '@/lib/notify/rules'
import { importSpend, addDays, NP_ORG, JOB, BACKFILL_DAYS } from '@/lib/ads/spend'
import { parseHubAds, spendTables, includeCampaign, ratio, complaintAlert, type SpendLike } from '@/lib/ads/roi'

export const dynamic = 'force-dynamic'
export const maxDuration = 120
const ONLY = 'The Ads dashboard is for superadmins.'
const PAGE = 1000
const MAX_ROWS = 50_000

/** Every row of a paged read, up to MAX_ROWS; truncated says the cap was hit. */
async function readAll<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>): Promise<{ rows: T[]; truncated: boolean }> {
  const rows: T[] = []
  for (let from = 0; from < MAX_ROWS; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1)
    if (error) throw new Error(`read: ${error.code ?? 'unknown'}`)
    rows.push(...(data ?? []))
    if ((data?.length ?? 0) < PAGE) return { rows, truncated: false }
  }
  return { rows, truncated: true }
}

interface SendRow {
  source_kind: string; source_id: string | null; source_step_id: string | null; contact_id: string | null
  sent_at: string; delivered_at: string | null; opened_at: string | null; clicked_at: string | null; complained_at: string | null
}

async function emailHealth(db: SupabaseClient, since: string, rate: number) {
  // the range starts at midnight UTC of its first New York day; a few hours of edge is immaterial for rates
  const { rows, truncated } = await readAll<SendRow>((a, b) => db.from('message_sends')
    .select('source_kind, source_id, source_step_id, contact_id, sent_at, delivered_at, opened_at, clicked_at, complained_at')
    .eq('org_id', NP_ORG).eq('channel', 'email').eq('dry_run', false).gte('sent_at', `${since}T00:00:00Z`)
    .order('sent_at', { ascending: true }).range(a, b))

  const key = (r: SendRow) => `${r.source_kind}|${r.source_id ?? ''}|${r.source_step_id ?? ''}`
  const groups = new Map<string, { kind: string; id: string | null; step: string | null; first: string; last: string; sent: number; delivered: number; opened: number; clicked: number; complaints: number; unsubscribed: number }>()
  const byContact = new Map<string, { at: string; k: string }[]>()
  for (const r of rows) {
    const k = key(r)
    let g = groups.get(k)
    if (!g) { g = { kind: r.source_kind, id: r.source_id, step: r.source_step_id, first: r.sent_at, last: r.sent_at, sent: 0, delivered: 0, opened: 0, clicked: 0, complaints: 0, unsubscribed: 0 }; groups.set(k, g) }
    g.sent++; if (r.delivered_at) g.delivered++; if (r.opened_at) g.opened++; if (r.clicked_at) g.clicked++; if (r.complained_at) g.complaints++
    if (r.sent_at > g.last) g.last = r.sent_at
    if (r.contact_id) { const l = byContact.get(r.contact_id) ?? []; l.push({ at: r.sent_at, k }); byContact.set(r.contact_id, l) }
  }

  // Unsubscribed (approx.): a contact's email_unsubscribed_at falls after a send and before their next send
  const ids = Array.from(byContact.keys())
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await db.from('contacts').select('id, email_unsubscribed_at').in('id', ids.slice(i, i + 200)).not('email_unsubscribed_at', 'is', null)
    if (error) throw new Error(`contacts read: ${error.code ?? 'unknown'}`)
    for (const c of (data ?? []) as any[]) {
      const sends = byContact.get(c.id) ?? [] // already in sent_at order
      let hit: string | null = null
      for (const s of sends) if (s.at <= c.email_unsubscribed_at) hit = s.k
      if (hit) groups.get(hit)!.unsubscribed++
    }
  }

  const campIds = Array.from(new Set(Array.from(groups.values()).filter((g) => g.kind === 'campaign' && g.id).map((g) => g.id!)))
  const names = new Map<string, string>()
  for (let i = 0; i < campIds.length; i += 200) {
    const { data } = await db.from('funnel_campaigns').select('id, name').in('id', campIds.slice(i, i + 200))
    for (const c of (data ?? []) as any[]) names.set(c.id, c.name)
  }

  const sends = Array.from(groups.values()).map((g) => ({
    name: g.kind === 'campaign' && g.id && names.has(g.id) ? names.get(g.id)! : `${g.kind} ${g.id ?? ''}`.trim(),
    kind: g.kind, source_id: g.id, step_id: g.step, first_sent_at: g.first, last_sent_at: g.last,
    sent: g.sent, delivered: g.delivered,
    open_rate: ratio(g.opened, g.delivered), click_rate: ratio(g.clicked, g.delivered),
    complaints: g.complaints, complaint_rate: ratio(g.complaints, g.delivered),
    unsubscribed_approx: g.unsubscribed, unsubscribe_rate_approx: ratio(g.unsubscribed, g.delivered),
    alert: complaintAlert(g.complaints, g.delivered, rate),
  })).sort((a, b) => b.last_sent_at.localeCompare(a.last_sent_at))
  return { sends, truncated }
}

export const GET = withStaff(async (req: NextRequest, ctx) => {
  if (!ctx.isSuperadmin) return forbidden(ONLY)
  const rangeRaw = Number(req.nextUrl.searchParams.get('range') ?? 30)
  const range = [7, 30, 90].includes(rangeRaw) ? rangeRaw : 30
  const db = ctx.db
  try {
    const today = nyParts(new Date()).date
    const since = addDays(today, -(range - 1))
    const since90 = addDays(today, -(BACKFILL_DAYS - 1))

    const { data: s, error: sErr } = await db.from('org_settings').select('setting_value').eq('org_id', NP_ORG).eq('setting_key', 'hub_ads').maybeSingle()
    if (sErr) throw new Error('settings')
    const settings = parseHubAds((s as any)?.setting_value)

    const spend = await readAll<SpendLike & { date: string }>((a, b) => db.from('ad_spend_daily')
      .select('date, campaign_name, adset_name, ad_name, spend, impressions, link_clicks, leads_reported')
      .eq('org_id', NP_ORG).eq('platform', 'meta').gte('date', since).order('date').order('id').range(a, b))
    const tables = spendTables(spend.rows, settings.campaign_name_include)

    const all90 = await readAll<{ campaign_name: string | null; spend: number | string }>((a, b) => db.from('ad_spend_daily')
      .select('campaign_name, spend').eq('org_id', NP_ORG).eq('platform', 'meta').gte('date', since90).order('id').range(a, b))
    const camp = new Map<string, number>()
    for (const r of all90.rows) { const k = r.campaign_name ?? ''; camp.set(k, (camp.get(k) ?? 0) + (Number(r.spend) || 0)) }
    const campaigns = Array.from(camp.entries())
      .map(([name, sp]) => ({ campaign_name: name || null, spend: Math.round(sp * 100) / 100, kept: includeCampaign(name || null, settings.campaign_name_include) }))
      .sort((a, b) => b.spend - a.spend)

    const one = async (col: string, asc: boolean) => {
      const { data } = await db.from('ad_spend_daily').select(col).eq('org_id', NP_ORG).order(col, { ascending: asc }).limit(1).maybeSingle()
      return ((data as any)?.[col] ?? null) as string | null
    }
    const [lastImportedAt, oldestDate, newestDate] = await Promise.all([one('imported_at', false), one('date', true), one('date', false)])
    const { data: runs } = await db.from('job_runs').select('started_at, finished_at, ok, rows_touched, error, detail')
      .eq('job', JOB).order('started_at', { ascending: false }).limit(50)
    const lastRun = (runs ?? [])[0] ?? null
    const marker = (runs ?? []).find((r: any) => r.ok && typeof r.detail?.backfill_reached === 'string') as any
    const email = await emailHealth(db, since, settings.complaint_alert_rate)

    return NextResponse.json({
      orgId: NP_ORG, range, since, until: today, settings,
      hooks: tables.hooks, totals: tables.totals, baseline: tables.baseline, baselineTotal: tables.baselineTotal,
      campaigns,
      status: {
        lastImportedAt, oldestDate, newestDate, lastRun,
        backfillReached: marker?.detail?.backfill_reached ?? null,
        backfillComplete: !!marker?.detail?.backfill_complete,
      },
      email: email.sends, truncated: spend.truncated || all90.truncated || email.truncated,
    })
  } catch {
    return NextResponse.json({ error: 'The Ads dashboard could not be loaded.' }, { status: 500 })
  }
})

export const POST = withStaff(async (req: NextRequest, ctx) => {
  if (!ctx.isSuperadmin) return forbidden(ONLY)
  const body = await req.json().catch(() => ({}))
  // days 1 to 90 imports exactly that many days; no days runs what the 6 AM cron runs (the last 7 days, then the
  // backfill from where it stopped), so the backfill can be finished from the page over several runs
  const days = body?.days === undefined || body?.days === null ? undefined : Number(body.days)
  if (body?.action !== 'import' || (days !== undefined && (!Number.isInteger(days) || days < 1 || days > BACKFILL_DAYS))) {
    return bad(`Send action import, with days 1 to ${BACKFILL_DAYS} or no days.`)
  }
  try {
    const r = await withJobRun(ctx.db, JOB, () => importSpend(ctx.db, { days }))
    return NextResponse.json({ rows: r.rows, ...r.detail })
  } catch {
    return NextResponse.json({ error: 'The import failed. The job record has the reason.' }, { status: 500 })
  }
})
