#!/usr/bin/env node
// scripts/ads/analytics-tamper.cjs
//
// Ads dashboard v1 (src/lib/ads/roi.ts) and the Meta spend import (src/lib/ads/spend.ts). Checks:
//   A_HOOK       the hook row is the first H0 to H6 token of the ad name, without regard to case; a bare H0 is H0;
//                H7, H10 and W12 are not hooks
//   A_W1         W1 wins over an H# token, from the ad name or from a W1 token in the ad set name; a bare W1 is W1
//   A_BASELINE   a spend name with no hook ("OCT 10/20 webinar 1 - Copy") is baseline; a contact with no ad is organic
//   A_INCLUDE    an empty include list keeps every campaign (a null name too); an entry keeps names containing it,
//                ignoring case and outer spaces; anything else is left out; blank entries are ignored
//   A_RATIO      a ratio with a 0 divisor is null, never Infinity or NaN (cost per lead with 0 leads, CPM and link
//                CTR with 0 impressions)
//   A_LEADS      exactly one lead action type is counted per insights row, by the fixed order; none is 0; the row maps
//                link clicks, 3 second plays and raw as sent
//   A_UPSERT     the import upserts on (org_id, platform, date, ad_id) and follows every page: a day imported twice
//                is replaced, never doubled
//   A_NYGATE     the cron runs only in the 6 o'clock hour in New York: 10:05 UTC runs in summer, not in winter;
//                11:05 UTC runs in winter, not in summer
//   A_COMPLAINT  a send alerts only when complaints over delivered is greater than the rate; at the rate it does not;
//                with nothing delivered it never does
//   A_SETTINGS   parseHubAds replaces a missing or invalid value with its hub_254 default and keeps unknown keys
//   A_SECRET     a Meta error is recorded with its code and type, and neither the token nor an access_token
//                parameter reaches the job detail
//
//   rowparse    the H# token match is broken                           {A_HOOK}
//   w1first     an H# token wins over W1                               {A_W1}
//   baseline    an unmatched spend name is called organic              {A_BASELINE}
//   include     an empty include list keeps nothing                    {A_INCLUDE}
//   divzero     the ratio helper divides by 0                          {A_RATIO}
//   leadaction  every lead action type present is summed               {A_LEADS}
//   upsertkey   the import's conflict key drops date                   {A_UPSERT}
//   nygate      the hour gate runs at 5 AM New York                    {A_NYGATE}
//   complaint   the alert fires at the rate, not only above it         {A_COMPLAINT}
//   settings    parseHubAds passes cohort_size through unchecked       {A_SETTINGS}
//   tokenleak   Meta error text is recorded without scrubbing          {A_SECRET}
// TAMPER=1 reddens the union (11).
//
// src/lib/ads is not in the shared harness tree (scripts/agent/lib/harness.cjs DIRS), so the shared tree is
// compiled untampered with H.compile and this harness compiles its own two files into it, tampers applied, with
// the same dead-anchor rule. No network call and no database: fetch and the client are fakes.
const fs = require('fs'), path = require('path')
const ts = require('typescript')
const H = require('../agent/lib/harness.cjs')

const ROI = 'lib/ads/roi.ts', SP = 'lib/ads/spend.ts'
const TAMPERS = {
  rowparse: [[ROI, 'const H_TOKEN = /^H[0-6]$/', 'const H_TOKEN = /^h[0-6]$/']],
  // its own H pattern, so the defect shows even when rowparse has broken H_TOKEN (TAMPER=1)
  w1first: [[ROI, "includes('W1')) return 'W1'\n", "includes('W1')) return (own.find((t) => /^H[0-6]$/.test(t)) ?? 'W1') as AdsRow\n"]],
  baseline: [[ROI, "  return kind === 'spend' ? 'baseline' : 'organic'\n", "  return 'organic'\n"]],
  include: [[ROI, '  if (!list.length) return true\n', '  if (!list.length) return false\n']],
  divzero: [[ROI, '  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return null\n  const r = n / d\n  return Number.isFinite(r) ? r : null\n', '  return n / d\n']],
  leadaction: [[SP, '  return picked.length ? int(picked[0].value) : 0\n', '  return picked.reduce((s, a) => s + int(a.value), 0)\n']],
  upsertkey: [[SP, "export const SPEND_CONFLICT = 'org_id,platform,date,ad_id'", "export const SPEND_CONFLICT = 'org_id,platform,ad_id'"]],
  nygate: [[SP, 'export const SPEND_HOUR = 6', 'export const SPEND_HOUR = 5']],
  complaint: [[ROI, '  return r !== null && delivered > 0 && r > rate\n', '  return r !== null && delivered > 0 && r >= rate\n']],
  settings: [[ROI, '    cohort_size: num(v.cohort_size, HUB_ADS_VALID.cohort_size, d.cohort_size),\n', '    cohort_size: v.cohort_size as number,\n']],
  tokenleak: [[SP, "  if (token) s = s.split(token).join('[token]')\n  return s.replace(/access_token=[^&\\s\"']+/gi, 'access_token=[token]').slice(0, 500)\n", '  return s.slice(0, 500)\n']],
}
const RED_OF = {
  rowparse: ['A_HOOK'], w1first: ['A_W1'], baseline: ['A_BASELINE'], include: ['A_INCLUDE'], divzero: ['A_RATIO'],
  leadaction: ['A_LEADS'], upsertkey: ['A_UPSERT'], nygate: ['A_NYGATE'], complaint: ['A_COMPLAINT'], settings: ['A_SETTINGS'],
  tokenleak: ['A_SECRET'],
}

const active = H.selectors(TAMPERS)
for (const t of active) if (!TAMPERS[t]) { console.error(`unknown selector ${t}`); process.exit(2) }
const out = H.compile({}, [], 'hub-ads-analytics')
const hits = Object.fromEntries(active.map((t) => [t, 0]))
for (const rel of [ROI, SP]) {
  let src = fs.readFileSync(path.join(H.SRC, rel), 'utf8').replace(/\r\n/g, '\n')
  for (const t of active) for (const [file, from, to] of TAMPERS[t]) {
    if (file !== rel) continue
    if (!src.includes(from)) { console.error(`dead anchor: ${t} in ${file}`); process.exit(2) }
    src = src.split(from).join(to); hits[t]++
  }
  const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText
  const dest = path.join(out, rel.replace(/\.ts$/, '.js'))
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, js)
}
for (const t of active) if (hits[t] < TAMPERS[t].length) { console.error(`dead anchor: ${t} matched ${hits[t]} of ${TAMPERS[t].length}`); process.exit(2) }
const load = H.install(out)
const roi = load(ROI)
const spend = load(SP)

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })
// exact: a number must be that number (Infinity and NaN are not null), an object must match field for field
const same = (got, want) => (want !== null && typeof want === 'object' ? JSON.stringify(got) === JSON.stringify(want) : Object.is(got, want))
const all = (cases) => cases.every(([, got, want]) => same(got, want))
const bad = (cases) => cases.filter(([, got, want]) => !same(got, want)).map(([name, got]) => ({ name, got: typeof got === 'number' ? String(got) : got }))
const run = (id, cases) => check(id, all(cases), bad(cases))

;(async () => {
  const { rowOf, includeCampaign, ratio, line, perPerson, complaintAlert, parseHubAds, HUB_ADS_DEFAULTS } = roi

  run('A_HOOK', [
    ['ad name H3', rowOf('NP_Live_H3_cold_video', null, 'spend'), 'H3'],
    ['bare H0 (Klaviyo form)', rowOf('H0', null, 'contact'), 'H0'],
    ['lower case', rowOf('np_live_h5_warm_static', null, 'spend'), 'H5'],
    ['H7 is not a hook', rowOf('NP_Live_H7_cold_video', null, 'contact'), 'organic'],
    ['H10 is not a hook', rowOf('H10', null, 'contact'), 'organic'],
    ['W12 is not W1', rowOf('W12', null, 'contact'), 'organic'],
  ])

  run('A_W1', [
    ['W1 in the ad name beats H3', rowOf('NP_Live_H3_W1_video', null, 'spend'), 'W1'],
    ['W1 in the ad set name beats H3', rowOf('NP_Live_H3_cold_video', 'CYY_W1_retarget', 'spend'), 'W1'],
    ['bare W1 (Klaviyo form)', rowOf('W1', null, 'contact'), 'W1'],
  ])

  run('A_BASELINE', [
    ['October webinar copy', rowOf('OCT 10/20 webinar 1 - Copy', null, 'spend'), 'baseline'],
    ['DM webinar', rowOf('DM | Nov webinar', 'Broad', 'spend'), 'baseline'],
    ['contact, empty name', rowOf('', null, 'contact'), 'organic'],
    ['contact, no ad', rowOf(null, null, 'contact'), 'organic'],
  ])

  run('A_INCLUDE', [
    ['empty list keeps all', includeCampaign('NP Choose Your Year Dec 15', []), true],
    ['empty list keeps a null name', includeCampaign(null, []), true],
    ['blank entries are an empty list', includeCampaign('Anything', ['  ', '']), true],
    ['entry matches, case and spaces ignored', includeCampaign('NP Choose Your Year Dec 15', ['  choose your YEAR ']), true],
    ['other campaign left out', includeCampaign('Sensorium retarget', ['choose your year']), false],
    ['null name left out by a list', includeCampaign(null, ['choose your year']), false],
  ])

  const zero = line({ spend: 100, impressions: 0, link_clicks: 0, leads_reported: 0 })
  run('A_RATIO', [
    ['cost per lead, 0 leads', zero.cost_per_lead, null],
    ['CPM, 0 impressions', zero.cpm, null],
    ['link CTR, 0 impressions', zero.link_ctr, null],
    ['5 / 0', ratio(5, 0), null],
    ['0 / 0', ratio(0, 0), null],
    ['10 / 4', ratio(10, 4), 2.5],
    ['per person, 1250 / 5', perPerson(1250, 5), 250],
    ['CPM, 12.5 on 5000', line({ spend: 12.5, impressions: 5000, link_clicks: 50, leads_reported: 2 }).cpm, 2.5],
  ])

  const { leadsFromActions, mapInsightRow, spendDue } = spend
  const fixture = {
    campaign_id: '120200000000003', campaign_name: 'NP Choose Your Year Dec 15', adset_id: '120200000000002', adset_name: 'CYY_cold',
    ad_id: '120200000000001', ad_name: 'NP_Live_H3_cold_video', date_start: '2026-12-04', date_stop: '2026-12-04',
    spend: '41.37', impressions: '5210', clicks: '140', inline_link_clicks: '88', reach: '4302',
    actions: [{ action_type: 'link_click', value: '88' }, { action_type: 'video_view', value: '1902' },
      { action_type: 'lead', value: '3' }, { action_type: 'offsite_conversion.fb_pixel_lead', value: '3' }],
  }
  const mapped = mapInsightRow(fixture, 'ORG', '2026-12-05T11:05:00.000Z')
  run('A_LEADS', [
    ['lead and pixel lead count once', leadsFromActions(fixture.actions), 3],
    ['pixel lead alone', leadsFromActions([{ action_type: 'offsite_conversion.fb_pixel_lead', value: '2' }]), 2],
    ['on-Facebook grouped and leadgen count once', leadsFromActions([{ action_type: 'onsite_conversion.lead_grouped', value: '4' }, { action_type: 'leadgen_grouped', value: '4' }]), 4],
    ['no lead action', leadsFromActions([{ action_type: 'link_click', value: '9' }]), 0],
    ['no actions', leadsFromActions(undefined), 0],
    ['mapped leads', mapped && mapped.leads_reported, 3],
    ['mapped spend', mapped && mapped.spend, 41.37],
    ['mapped link clicks', mapped && mapped.link_clicks, 88],
    ['mapped 3 second plays', mapped && mapped.video_3s_plays, 1902],
    ['raw is the row as sent', mapped && mapped.raw === fixture, true],
    ['no ad id, no row', mapInsightRow({ date_start: '2026-12-04' }, 'ORG', 'x'), null],
  ])

  // the import, against a fake Graph API and a fake table keyed by whatever conflict key the import sends
  process.env.META_SYSTEM_USER_TOKEN = 'TESTTOKEN0123456789'
  process.env.META_AD_ACCOUNT_ID = '1234567890'
  const sleep = () => Promise.resolve()
  const insight = (ad, day) => ({ ...fixture, ad_id: ad, ad_name: `NP_Live_H${ad === 'A' ? 1 : 2}_cold_video`, date_start: day, date_stop: day })
  const pages = (url) => {
    if (url.includes('after=p2')) return { data: [insight('B', '2026-12-10')] }
    return { data: [insight('A', '2026-12-09'), insight('A', '2026-12-10')], paging: { next: 'https://graph.facebook.com/v25.0/act_1234567890/insights?access_token=TESTTOKEN0123456789&after=p2' } }
  }
  const okFetch = async (url) => ({ status: 200, json: async () => pages(url) })
  const table = new Map(), keys = []
  const db = H.stubDb({}, {
    table: (name, ops) => {
      const up = ops.find((o) => o[0] === 'upsert')
      if (name === 'ad_spend_daily' && up) {
        const [batch, opt] = up[1]; keys.push(opt.onConflict)
        for (const r of batch) table.set(opt.onConflict.split(',').map((c) => r[c]).join('|'), r)
        return { error: null }
      }
      if (name === 'ad_spend_daily') return { data: null, count: table.size, error: null }
      if (name === 'job_runs') return { data: [], error: null }
      return undefined
    },
  })
  const now = new Date('2026-12-10T16:00:00Z')
  const first = await spend.importSpend(db, { days: 2, now, fetchImpl: okFetch, sleep })
  const second = await spend.importSpend(db, { days: 2, now, fetchImpl: okFetch, sleep })
  run('A_UPSERT', [
    ['first run rows', first.rows, 3],
    ['second run rows', second.rows, 3],
    ['table rows after two runs', table.size, 3],
    ['conflict key', Array.from(new Set(keys)), ['org_id,platform,date,ad_id']],
    ['window', first.detail.window, { since: '2026-12-09', until: '2026-12-10' }],
  ])

  run('A_NYGATE', [
    ['10:05 UTC in winter is 5:05 AM', spendDue(new Date('2026-01-15T10:05:00Z')), false],
    ['11:05 UTC in winter is 6:05 AM', spendDue(new Date('2026-01-15T11:05:00Z')), true],
    ['10:05 UTC in summer is 6:05 AM', spendDue(new Date('2026-07-15T10:05:00Z')), true],
    ['11:05 UTC in summer is 7:05 AM', spendDue(new Date('2026-07-15T11:05:00Z')), false],
  ])

  run('A_COMPLAINT', [
    ['at the rate (1 in 1000)', complaintAlert(1, 1000, 0.001), false],
    ['over the rate (2 in 1000)', complaintAlert(2, 1000, 0.001), true],
    ['nothing delivered', complaintAlert(1, 0, 0.001), false],
    ['nothing at all', complaintAlert(0, 0, 0.001), false],
  ])

  const kept = parseHubAds({ extra: 'x', program_prices: { phase1: -1, other: 2 } })
  run('A_SETTINGS', [
    ['cohort_size 0 is invalid', parseHubAds({ cohort_size: 0 }).cohort_size, 5],
    ['missing key gets its default', parseHubAds({}).phase1_cost, 550],
    ['missing cohort_size gets its default', parseHubAds({ phase1_cost: 600 }).cohort_size, 5],
    ['a valid value passes', parseHubAds({ cohort_size: 3 }).cohort_size, 3],
    ['not an object is all defaults', parseHubAds(null), HUB_ADS_DEFAULTS],
    ['unknown key kept', kept.extra, 'x'],
    ['negative price replaced', kept.program_prices.phase1, 3297],
    ['unknown price key kept', kept.program_prices.other, 2],
    ['rate above 1 replaced', parseHubAds({ complaint_alert_rate: 2 }).complaint_alert_rate, 0.001],
    ['window 0 replaced', parseHubAds({ attribution_window_days: 0 }).attribution_window_days, 30],
    ['include list not an array', parseHubAds({ campaign_name_include: 'x' }).campaign_name_include, []],
  ])

  const refuse = async () => ({ status: 400, json: async () => ({ error: { message: 'Invalid OAuth access token TESTTOKEN0123456789 (access_token=TESTTOKEN0123456789). Requires Advanced Access.', type: 'OAuthException', code: 190, fbtrace_id: 'x' } }) })
  const failed = await spend.importSpend(H.stubDb({}, { table: (name) => (name === 'ad_spend_daily' ? { data: null, count: 0, error: null } : { data: [], error: null }) }), { days: 1, now, fetchImpl: refuse, sleep })
  const text = JSON.stringify(failed.detail)
  run('A_SECRET', [
    ['code recorded', failed.detail.meta_error && failed.detail.meta_error.code, 190],
    ['type recorded', failed.detail.meta_error && failed.detail.meta_error.type, 'OAuthException'],
    ['access tier refusal flagged', failed.detail.meta_error && failed.detail.meta_error.access_mode, true],
    ['token absent', text.includes('TESTTOKEN0123456789'), false],
    ['no access_token value', /access_token=(?!\[token\])/.test(text), false],
  ])

  H.report(rows, active, RED_OF, () => fs.rmSync(out, { recursive: true, force: true }))
})().catch((e) => { console.error(e); process.exit(2) })
