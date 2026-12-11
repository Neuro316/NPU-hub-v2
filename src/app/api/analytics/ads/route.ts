// /api/analytics/ads: the Ads dashboard's data (src/app/(dashboard)/analytics/ads). Platform superadmins only, the
// same gate as the Growth Dashboard (withStaff plus isSuperadmin); anyone else gets 403.
//   GET ?range=7|30|90 (default 30): hub_ads settings, hook rows H0 to H7 and W1 with totals, the baseline by
//     campaign_name, every campaign of the last 90 days with its spend and state (kept, not included, excluded), the
//     spend the exclude list leaves out of the range (left_out), the import status
//     and email health per send. Reads ad_spend_daily, org_settings, job_runs, message_sends, funnel_campaigns and
//     contacts.email_unsubscribed_at, server side. ads: one line per ad in the range (by ad table, readiness marks).
//     Plus scorecard: one entry per WEBINARS item (src/lib/ads/roi.ts), the eight columns over the whole webinar,
//     ignoring range. Reads the webinar's pipeline cards, then only those contacts (id, email, phone, custom_fields,
//     tags), their contact_attribution and ad_events rows (hub_255), the webinar's settings key and ad_spend_daily up
//     to its start date, and their outbound call_logs (speed to first call). Writes nothing. Never calls hub_contact_facts or loadSamePerson (a whole-org contacts read).
//     A failed read or a missing pipeline or settings key gives that entry state 'unavailable'; the rest still loads.
//   workbook: Choose Your Year workbook downloads in the range (persons, per hook), from contact_timeline
//     online_resource_requested rows of np-cyy-workbook; never mixed into the scorecard, the registrants or the leads.
//   outcomes: calls booked, cost per call, enrolments, cost per enrolment and lead-to-call per hook, per ad and per
//     Google keyword, by the person's first touch inside the 30-day window (src/lib/ads/outcomes.ts). Reads the range's
//     lead, booked and enrolled ad_events rows, then only those contacts, their contact_attribution and ad_events, and
//     whether they sit in a WNW pipeline. Counts only; WNW persons are left out and counted.
//   POST { action: 'capi' }: runs the Conversions API queue now (job ads-capi); sends nothing while hub_ads.capi_enabled
//     is off, and with a test event code it sends to Meta's Test Events without marking any row.
//   POST { action: 'import_google' }: runs the Google Ads spend import now (job ads-spend-google), keyless through this
//     request's Vercel OIDC token; skipped until its eight env names are set, and outside a Vercel function.
//   POST { action: 'import', days?: 1..90 }: runs the spend import now, recorded in job_runs as ads-spend. Without days
//     it runs the scheduled plan (last 7 days, then the backfill from where it stopped).
// The Neuro Progeny org is the only one with an ad account (META_AD_ACCOUNT_ID), so every read is for it.
import { NextRequest, NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { withStaff, forbidden, bad } from '@/lib/api-guard'
import { withJobRun } from '@/lib/marketing/job-runs'
import { nyParts } from '@/lib/notify/rules'
import { importSpend, addDays, NP_ORG, JOB, BACKFILL_DAYS } from '@/lib/ads/spend'
import { sendConversions, CAPI_JOB } from '@/lib/ads/capi'
import { importGoogleSpend, GOOGLE_JOB } from '@/lib/ads/google-spend'
import { WORKBOOK_SOURCE_ID } from '@/lib/ads/contract'
import { registrationTouches, signupHooksOf, readTestEmails, REGISTRATION_EVENT, type RegistrationRow } from '@/lib/ads/registrations'
import { TIMELINE_EVENT as WORKBOOK_TIMELINE_EVENT } from '@/lib/marketing/lead-capture'
import {
  outcomeTables, outcomeCells, hookTotal, WNW_PIPELINE, brandMap, joinGoogle, googleCells, campaignIdsOf,
  type OutcomeContact, type OutcomeAttribution, type OutcomeEvent, type OutcomeCells, type Counts, type GoogleCells, type GoogleSpendLine,
} from '@/lib/ads/outcomes'
import {
  broadcastRows, hookFor, BROADCAST_LIMIT, BROADCAST_WINDOW_DAYS, BOOKING_PREFIX, type BBroadcast, type BMessage, type BSend, type BRevoke, type BBooking, type BroadcastRow,
} from '@/lib/ads/broadcasts'
import {
  parseHubAds, spendTables, adTable, campaignState, leftOut, noLeadFlags, workbookDownloads, ratio, complaintAlert, webinarSpend, scorecard, scoreState, speedToFirstCall, WEBINARS, SCORE_EVENTS,
  type SpendLike, type HubAds, type Webinar, type Scorecard, type ScoreState, type WebinarSpend, type DatedSpend,
  type ScoreContact, type ScoreAttribution, type ScoreEvent, type CallRow, type Speed, type WorkbookDownloads, type WorkbookContact,
} from '@/lib/ads/roi'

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

async function emailHealth(db: SupabaseClient, since: string, rate: number, broadcastCampaigns: ReadonlySet<string>) {
  // the range starts at midnight UTC of its first New York day; a few hours of edge is immaterial for rates
  const { rows, truncated } = await readAll<SendRow>((a, b) => db.from('message_sends')
    .select('source_kind, source_id, source_step_id, contact_id, sent_at, delivered_at, opened_at, clicked_at, complained_at')
    .eq('org_id', NP_ORG).eq('channel', 'email').eq('dry_run', false).gte('sent_at', `${since}T00:00:00Z`)
    .order('sent_at', { ascending: true }).range(a, b))

  const key = (r: SendRow) => `${r.source_kind}|${r.source_id ?? ''}|${r.source_step_id ?? ''}`
  const groups = new Map<string, { kind: string; id: string | null; step: string | null; first: string; last: string; sent: number; delivered: number; opened: number; clicked: number; complaints: number; unsubscribed: number }>()
  const byContact = new Map<string, { at: string; k: string }[]>()
  let inBroadcasts = 0
  for (const r of rows) {
    // a message of a broadcast listed in the Broadcasts section is counted there, not here
    if (r.source_kind === 'campaign' && r.source_id && broadcastCampaigns.has(r.source_id)) { inBroadcasts++; continue }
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
  return { sends, truncated, inBroadcasts }
}

// ── Broadcasts section (hub-analytics inbox 006). Read-only: hub_broadcasts, hub_broadcast_sends, message_sends,
// consent_events, ad_events, contact_attribution. The numbers are broadcastRows (src/lib/ads/broadcasts.ts). ──
export type BroadcastsBlock = { state: 'ready'; rows: BroadcastRow[]; campaign_ids: string[] } | { state: 'unavailable'; reason: string; campaign_ids: string[] }

async function loadBroadcasts(db: SupabaseClient, ads: HubAds, signupsWaiting: Promise<boolean>): Promise<BroadcastsBlock> {
  let campaignIds: string[] = []
  try {
    const must = <T,>(what: string, r: { data: T | null; error: any }): T => {
      if (r.error) throw new Unavailable(`The ${what} could not be read.`)
      return (r.data ?? ([] as unknown)) as T
    }
    const list = must<BBroadcast[]>('broadcasts', await db.from('hub_broadcasts')
      .select('id, name, kind, status, complaint_threshold, campaign_id, dry_run_result, sent_count, delivered, opened, clicked, complained')
      .eq('org_id', NP_ORG).order('created_at', { ascending: false }).limit(BROADCAST_LIMIT))
    campaignIds = list.map((b) => b.campaign_id).filter((x): x is string => !!x)
    const sends: BSend[] = []
    for (const b of list) {
      const rows = (await readAll<{ broadcast_id: string; contact_id: string; status: string; message_send_id: string | null }>((a, z) =>
        db.from('hub_broadcast_sends').select('broadcast_id, contact_id, status, message_send_id').eq('broadcast_id', b.id).order('id').range(a, z))
        .catch(() => { throw new Unavailable('The broadcast sends could not be read.') })).rows
      const msgIds = rows.map((r) => r.message_send_id).filter((x): x is string => !!x)
      const msgs = new Map<string, BMessage>()
      for (const ch of chunked(msgIds)) {
        const m = must<(BMessage & { id: string })[]>('messages', await db.from('message_sends')
          .select('id, dry_run, status, claimed_at, sent_at, delivered_at, bounced_at, complained_at, opened_at, clicked_at').in('id', ch))
        for (const x of m) msgs.set(x.id, x)
      }
      for (const r of rows) sends.push({ broadcast_id: r.broadcast_id, contact_id: r.contact_id, status: r.status, message: r.message_send_id ? msgs.get(r.message_send_id) ?? null : null })
    }
    const audience = Array.from(new Set(sends.filter((s) => s.message && !s.message.dry_run && s.message.sent_at).map((s) => s.contact_id)))
    const first = sends.map((s) => s.message?.sent_at).filter((x): x is string => !!x).sort()[0]
    const revokes: BRevoke[] = [], bookings: BBooking[] = []
    if (first) {
      for (const ch of chunked(audience)) {
        revokes.push(...must<BRevoke[]>('unsubscribes', await db.from('consent_events').select('contact_id, occurred_at, basis')
          .in('contact_id', ch).eq('channel', 'email').eq('kind', 'marketing').eq('action', 'revoked').gte('occurred_at', first)))
        bookings.push(...must<BBooking[]>('bookings', await db.from('ad_events').select('contact_id, at, external_id')
          .in('contact_id', ch).eq('event', 'booked').like('external_id', `${BOOKING_PREFIX}%`).gte('at', first)))
      }
    }
    const signupHooks: (string | null)[] = []
    for (const hook of Array.from(new Set(list.map((b) => hookFor(b.name)).filter((h): h is string => !!h)))) {
      // sign-ups are registration records (src/lib/ads/registrations.ts), one per registrant, credited to the earliest
      const r = must<RegistrationRow[]>('sign-ups', await db.from('ad_events').select('contact_id, event, source, at, external_id, metadata')
        .eq('org_id', NP_ORG).eq('event', REGISTRATION_EVENT).ilike('metadata->>utm_content', hook.replace(/[\\%_]/g, (c) => `\\${c}`)))
      const who: { id: string; email: string | null }[] = []
      for (const ch of chunked(Array.from(new Set(r.map((x) => x.contact_id))))) {
        who.push(...must<{ id: string; email: string | null }[]>('sign-ups', await db.from('contacts').select('id, email').in('id', ch)))
      }
      signupHooks.push(...signupHooksOf(r, who))
    }
    const rows = broadcastRows(list, sends, revokes, bookings, { fallbackRate: ads.complaint_alert_rate, signupsWaiting: await signupsWaiting, signupHooks })
    return { state: 'ready', rows, campaign_ids: campaignIds }
  } catch (e) {
    return { state: 'unavailable', reason: e instanceof Unavailable ? e.message : 'The broadcasts could not be read.', campaign_ids: campaignIds }
  }
}

const CHUNK = 200
const chunked = <T,>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) => xs.slice(i * CHUNK, (i + 1) * CHUNK))

export type ScorecardEntry = {
  key: string; label: string; show_rate_target: number; start_at: string | null
} & (
  | { state: 'unavailable'; reason: string }
  | ({ state: ScoreState; webinar_spend: WebinarSpend; speed: Speed } & Scorecard)
)

class Unavailable extends Error {}

type OutcomeBlock = { state: 'unavailable'; reason: string } | {
  state: 'ready'
  hooks: Record<string, OutcomeCells>; organic: OutcomeCells; total: OutcomeCells
  ads: Record<string, OutcomeCells>
  google: GoogleCells[]
  /** Google spend in the range: whether NP rows exist, the NP total, and WNW and unmapped spend kept out of the tables */
  google_spend: { imported: boolean; np_spend: number; wnw_spend: number; other_spend: number; brands: Record<string, 'np' | 'wnw'> }
  wnw_left_out: number
  /** Google visitors counted as NP whose utm_campaign was not recognised */
  google_unrecognised: number
}

/**
 * The outcome columns (src/lib/ads/outcomes.ts). Persons with a lead, booked or enrolled ad_events row in the range,
 * then only those contacts (same-person rule, archived and merged left out), their contact_attribution (first touch)
 * and every lead, booked and enrolled row they have, and which of them sit in a WNW pipeline. Read-only; counts only.
 * A failed read gives 'unavailable' and the rest of the page loads.
 */
async function loadOutcomes(db: SupabaseClient, since: string, settings: HubAds, spendOf: { hooks: { row: string; spend: number }[]; totals: { spend: number } },
  adSpend: { ad_id: string; spend: number }[]): Promise<OutcomeBlock> {
  try {
    const from = `${since}T00:00:00Z`
    const inRange = await readAll<{ contact_id: string }>((a, b) => db.from('ad_events').select('contact_id')
      .eq('org_id', NP_ORG).in('event', ['lead', 'booked', 'enrolled']).gte('at', from).order('id').range(a, b))
    const ids = Array.from(new Set(inRange.rows.map((r) => r.contact_id).filter(Boolean)))
    const pl = await db.from('pipelines').select('id, name').eq('org_id', NP_ORG)
    // hub_cyy.test_emails: the staff-test rule the scorecard uses (registrantsOf)
    const cyy = await db.from('org_settings').select('setting_value').eq('org_id', NP_ORG).eq('setting_key', 'hub_cyy').maybeSingle()
    if (cyy.error) throw new Error('hub_cyy')
    const testEmails = readTestEmails((cyy.data as any)?.setting_value?.test_emails)
    if (pl.error) throw new Error('pipelines')
    const wnwPipes = ((pl.data ?? []) as { id: string; name: string | null }[]).filter((p) => WNW_PIPELINE.test(String(p.name ?? ''))).map((p) => p.id)
    const contacts: OutcomeContact[] = [], attribution: OutcomeAttribution[] = [], events: OutcomeEvent[] = []
    const wnw = new Set<string>()
    for (const ch of chunked(ids)) {
      const [c, at, ev, pos] = await Promise.all([
        readAll<OutcomeContact>((x, y) => db.from('contacts').select('id, email, phone, custom_fields, tags, archived_at, merged_into_id').in('id', ch).order('id').range(x, y)),
        readAll<OutcomeAttribution>((x, y) => db.from('contact_attribution')
          .select('contact_id, first_touch_at, ad_id, ad_name, adset_name, campaign_name, utm_source, utm_content, utm_term, utm_campaign').in('contact_id', ch).order('contact_id').range(x, y)),
        readAll<OutcomeEvent>((x, y) => db.from('ad_events').select('contact_id, event, at, value, external_id, source, metadata')
          .eq('org_id', NP_ORG).in('event', ['lead', 'booked', 'enrolled']).in('contact_id', ch).order('id').range(x, y)),
        wnwPipes.length
          ? readAll<{ contact_id: string }>((x, y) => db.from('contact_pipeline_positions').select('contact_id').in('pipeline_id', wnwPipes).in('contact_id', ch).order('contact_id').range(x, y))
          : Promise.resolve({ rows: [] as { contact_id: string }[], truncated: false }),
      ])
      contacts.push(...c.rows); attribution.push(...at.rows); events.push(...ev.rows)
      for (const p of pos.rows) wnw.add(p.contact_id)
    }
    // Google spend (platform 'google'), joined to the keyword rows by keyword text; only NP spend enters these tables.
    // Its campaign ids, by brand, also tell a Google visitor's brand from their utm_campaign (inbox 013).
    const gSpend = await readAll<GoogleSpendLine>((x, y) => db.from('ad_spend_daily').select('ad_id, ad_name, campaign_id, spend, impressions, clicks')
      .eq('org_id', NP_ORG).eq('platform', 'google').gte('date', since).order('id').range(x, y))
    const brands = brandMap(settings.google_customer_brands, process.env.GOOGLE_ADS_CUSTOMER_ID_NP, process.env.GOOGLE_ADS_CUSTOMER_ID_WNW)
    const t = outcomeTables(contacts, attribution, events, wnw, settings,
      { from, to: null, windowDays: settings.attribution_window_days }, { testEmails }, campaignIdsOf(gSpend.rows, brands))
    const gj = joinGoogle(gSpend.rows, brands, t.google)
    const zero: Counts = { leads: 0, calls: 0, enrolments: 0 }
    const hooks: Record<string, OutcomeCells> = {}
    for (const h of spendOf.hooks) hooks[h.row] = outcomeCells(t.byHook[h.row as keyof typeof t.byHook] ?? zero, h.spend)
    const ads: Record<string, OutcomeCells> = {}
    for (const a of adSpend) ads[a.ad_id] = outcomeCells(t.byAd[a.ad_id] ?? zero, a.spend)
    return {
      state: 'ready', hooks, organic: outcomeCells(t.byHook.organic, null), total: outcomeCells(hookTotal(t), spendOf.totals.spend), ads,
      google: gj.rows.map((g) => googleCells(g, gj.imported)),
      google_spend: { imported: gj.imported, np_spend: gj.np_spend, wnw_spend: gj.wnw_spend, other_spend: gj.other_spend, brands },
      wnw_left_out: t.wnw_left_out, google_unrecognised: t.google_unrecognised,
    }
  } catch {
    return { state: 'unavailable', reason: 'The calls and enrolments could not be read.' }
  }
}

type WorkbookBlock = ({ state: 'ready' } & WorkbookDownloads) | { state: 'unavailable'; reason: string }

/**
 * Workbook downloads in the range (roi.ts workbookDownloads): the contact_timeline online_resource_requested rows of
 * the workbook source, then only those contacts (for the same-person rule) and their contact_attribution (for the
 * hook). Read-only; only the counts are returned. A failed read gives 'unavailable' and the rest of the page loads.
 */
async function loadWorkbook(db: SupabaseClient, since: string): Promise<WorkbookBlock> {
  try {
    const reqs = await readAll<{ contact_id: string; source: string | null }>((a, b) => db.from('contact_timeline')
      .select('contact_id, source:metadata->>source')
      .eq('org_id', NP_ORG).eq('event_type', WORKBOOK_TIMELINE_EVENT).eq('metadata->>source', WORKBOOK_SOURCE_ID)
      .gte('occurred_at', `${since}T00:00:00Z`).order('id').range(a, b))
    const ids = Array.from(new Set(reqs.rows.map((r) => r.contact_id).filter(Boolean)))
    const contacts: WorkbookContact[] = [], attribution: ScoreAttribution[] = []
    for (const ch of chunked(ids)) {
      // archived_at and merged_into_id come back so workbookDownloads leaves those contacts out
      const [c, at] = await Promise.all([
        readAll<WorkbookContact>((x, y) => db.from('contacts').select('id, email, phone, custom_fields, tags, archived_at, merged_into_id').in('id', ch).order('id').range(x, y)),
        readAll<ScoreAttribution>((x, y) => db.from('contact_attribution')
          .select('contact_id, source, first_touch_at, ad_name, adset_name, utm_content').in('contact_id', ch).order('contact_id').range(x, y)),
      ])
      contacts.push(...c.rows); attribution.push(...at.rows)
    }
    return { state: 'ready', ...workbookDownloads(reqs.rows, WORKBOOK_SOURCE_ID, contacts, attribution) }
  } catch {
    return { state: 'unavailable', reason: 'The workbook requests could not be read.' }
  }
}

/** One webinar's scorecard entry. Never throws: any failure is state 'unavailable' with a short reason. */
async function webinarEntry(db: SupabaseClient, w: Webinar, ads: HubAds): Promise<ScorecardEntry> {
  const head = { key: w.key, label: w.label, show_rate_target: w.showRateTarget }
  let startAt: string | null = null
  try {
    const step = async <T,>(what: string, p: PromiseLike<{ data: T | null; error: any }>): Promise<T | null> => {
      const { data, error } = await p
      if (error) throw new Unavailable(`The ${what} could not be read.`)
      return data
    }
    const cfg = await step('settings', db.from('org_settings').select('setting_value').eq('org_id', NP_ORG).eq('setting_key', w.settingsKey).maybeSingle())
    const raw = (cfg as any)?.setting_value?.start_at
    if (typeof raw !== 'string' || !Number.isFinite(Date.parse(raw))) throw new Unavailable(`${w.settingsKey} or its start_at is missing.`)
    startAt = raw
    const lastDate = nyParts(new Date(raw)).date

    const pipe = await step('pipeline', db.from('pipelines').select('id').eq('org_id', NP_ORG).eq('legacy_key', w.pipelineKey).is('archived_at', null).maybeSingle())
    const pipelineId = (pipe as any)?.id as string | undefined
    if (!pipelineId) throw new Unavailable(`The pipeline ${w.pipelineKey} is missing.`)

    const read = async <T,>(what: string, page: (a: number, b: number) => PromiseLike<{ data: T[] | null; error: any }>) => {
      try { return (await readAll<T>(page)).rows } catch { throw new Unavailable(`The ${what} could not be read.`) }
    }
    const spendRows = await read<DatedSpend>('spend', (a, b) => db.from('ad_spend_daily')
      .select('date, campaign_name, adset_name, ad_name, spend, impressions, link_clicks, leads_reported')
      .eq('org_id', NP_ORG).eq('platform', 'meta').lte('date', lastDate).order('id').range(a, b))
    const spend = webinarSpend(spendRows, ads, lastDate)

    const cards = await read<{ contact_id: string }>('pipeline cards', (a, b) => db.from('contact_pipeline_positions')
      .select('contact_id').eq('org_id', NP_ORG).eq('pipeline_id', pipelineId).order('contact_id').range(a, b))
    const ids = Array.from(new Set(cards.map((c) => c.contact_id)))
    const contacts: ScoreContact[] = [], attribution: ScoreAttribution[] = [], events: ScoreEvent[] = [], calls: CallRow[] = []
    for (const ch of chunked(ids)) {
      const [c, a, e, k] = await Promise.all([
        read<ScoreContact>('contacts', (x, y) => db.from('contacts').select('id, email, phone, custom_fields, tags').in('id', ch).order('id').range(x, y)),
        read<ScoreAttribution>('attribution', (x, y) => db.from('contact_attribution')
          .select('contact_id, source, first_touch_at, ad_name, adset_name, utm_content, created_at, zoom_registrant_id, q2').in('contact_id', ch).order('contact_id').range(x, y)),
        read<ScoreEvent & { source: string }>('events', (x, y) => db.from('ad_events').select('contact_id, event, source, at, value, external_id, metadata, created_at')
          .in('contact_id', ch).in('event', ['lead', ...SCORE_EVENTS]).order('id').range(x, y)),
        read<CallRow>('calls', (x, y) => db.from('call_logs').select('contact_id, started_at')
          .eq('direction', 'outbound').in('contact_id', ch).order('id').range(x, y)),
      ])
      contacts.push(...c); attribution.push(...a); events.push(...e); calls.push(...k)
    }
    // registrants are contacts with a registration record, credited to the source of the earliest one
    const touches = registrationTouches(contacts, attribution, events as (ScoreEvent & { source: string })[],
      { testEmails: readTestEmails((cfg as any)?.setting_value?.test_emails) })
    const card = scorecard(contacts, touches, events, ads.attribution_window_days, spend, ads)
    const now = new Date()
    const speed = speedToFirstCall(contacts, touches, events, calls, now)
    const state = scoreState(card.row.registrants, card.row.attendees, startAt, now)
    return { ...head, start_at: startAt, state, webinar_spend: spend, speed, ...card }
  } catch (e) {
    return { ...head, start_at: startAt, state: 'unavailable', reason: e instanceof Unavailable ? e.message : 'The scorecard could not be built.' }
  }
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
    // the whole webinar, independent of range; runs beside the reads below and never fails the response
    const scorecardP = Promise.all(WEBINARS.map((w) => webinarEntry(db, w, settings)))
    // every broadcast, independent of range; sign-ups wait while the Dec 15 scorecard waits on import
    // workbook downloads in the range, beside spend by hook; never in the scorecard or the lead counts
    const workbookP = loadWorkbook(db, since)
    const broadcastsP = loadBroadcasts(db, settings, scorecardP.then((ws) => ws[0]?.state === 'waiting'))

    const spend = await readAll<SpendLike & { date: string; ad_id: string }>((a, b) => db.from('ad_spend_daily')
      .select('date, ad_id, campaign_name, adset_name, ad_name, spend, impressions, clicks, link_clicks, leads_reported, reach, video_3s_plays')
      .eq('org_id', NP_ORG).eq('platform', 'meta').gte('date', since).order('date').order('id').range(a, b))
    const one = async (col: string, asc: boolean) => {
      const { data } = await db.from('ad_spend_daily').select(col).eq('org_id', NP_ORG).eq('platform', 'meta').order(col, { ascending: asc }).limit(1).maybeSingle()
      return ((data as any)?.[col] ?? null) as string | null
    }
    const [lastImportedAt, oldestDate, newestDate] = await Promise.all([one('imported_at', false), one('date', true), one('date', false)])
    const tables = spendTables(spend.rows, settings)
    // the spend the exclude list leaves out of the selected range, for the help line and the export metadata
    const excluded = leftOut(spend.rows, settings)
    // live is measured against today in New York and the newest import, never against the newest date in the rows
    const ads = adTable(spend.rows, settings, { today, lastImportedAt, now: new Date() })
    // calls, enrolments and lead-to-call by first touch; never in the webinar scorecard
    const outcomesP = loadOutcomes(db, since, settings, tables, ads)

    // the last 90 days, every campaign: the settings panel's campaign list and the no-leads flag (fix 4), which reads
    // only the actions list of raw (landing_page_view), on the server; raw itself is never returned
    const all90 = await readAll<DatedSpend & { actions?: unknown }>((a, b) => db.from('ad_spend_daily')
      .select('date, campaign_name, adset_name, ad_name, spend, impressions, link_clicks, leads_reported, actions:raw->actions')
      .eq('org_id', NP_ORG).eq('platform', 'meta').gte('date', since90).order('id').range(a, b))
    const noLeads = noLeadFlags(all90.rows, settings, today)
    const camp = new Map<string, number>()
    for (const r of all90.rows) { const k = r.campaign_name ?? ''; camp.set(k, (camp.get(k) ?? 0) + (Number(r.spend) || 0)) }
    const campaigns = Array.from(camp.entries())
      .map(([name, sp]) => ({ campaign_name: name || null, spend: Math.round(sp * 100) / 100, state: campaignState(name || null, settings) }))
      .sort((a, b) => b.spend - a.spend)

    const { data: runs } = await db.from('job_runs').select('started_at, finished_at, ok, rows_touched, error, detail')
      .eq('job', JOB).order('started_at', { ascending: false }).limit(50)
    const lastRun = (runs ?? [])[0] ?? null
    const marker = (runs ?? []).find((r: any) => r.ok && typeof r.detail?.backfill_reached === 'string') as any
    const broadcasts = await broadcastsP
    const email = await emailHealth(db, since, settings.complaint_alert_rate, new Set(broadcasts.campaign_ids))
    const webinars = await scorecardP

    return NextResponse.json({
      orgId: NP_ORG, range, since, until: today, settings, scorecard: webinars,
      broadcasts: { ...broadcasts, campaign_ids: undefined, window_days: BROADCAST_WINDOW_DAYS }, email_in_broadcasts: email.inBroadcasts,
      hooks: tables.hooks, totals: tables.totals, baseline: tables.baseline, baselineTotal: tables.baselineTotal,
      ads, campaigns, left_out: excluded, no_leads: noLeads, workbook: await workbookP, outcomes: await outcomesP,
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
  if (body?.action === 'capi') {
    try {
      const { data, error } = await ctx.db.from('org_settings').select('setting_value').eq('org_id', NP_ORG).eq('setting_key', 'hub_ads').maybeSingle()
      if (error) throw new Error('settings')
      const r = await withJobRun(ctx.db, CAPI_JOB, () => sendConversions(ctx.db, parseHubAds((data as any)?.setting_value)))
      return NextResponse.json({ rows: r.rows, ...r.detail })
    } catch {
      return NextResponse.json({ error: 'The Conversions API run failed. The job record has the reason.' }, { status: 500 })
    }
  }
  // the Google Ads spend import (src/lib/ads/google-spend.ts), its own job; skipped until its eight env names are set
  if (body?.action === 'import_google') {
    try {
      const r = await withJobRun(ctx.db, GOOGLE_JOB, () => importGoogleSpend(ctx.db, { oidcToken: req.headers.get('x-vercel-oidc-token') }))
      return NextResponse.json({ rows: r.rows, ...r.detail })
    } catch {
      return NextResponse.json({ error: 'The Google import failed. The job record has the reason.' }, { status: 500 })
    }
  }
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
