#!/usr/bin/env node
// scripts/ads/campaign-records-tamper.cjs   (hub-analytics inbox 016, hub_271: campaigns as records)
//
// Runs the real src/lib/campaigns/*, the real intake plumbing (zoom-import loadCyySettings, live-show cyyPipeline,
// klaviyo-import planImport and writeImport, cyy-sms-enroll) and the scorecard spend, against an in-memory database.
// Per Cameron's Dec 18 working rules this harness covers only what writes sign-ups and the fallback; the dashboards,
// dropdown and compare view are checked by hand on production data.
//
// Checks, from intent (written before any run):
//   C_DEFAULT      the built-in fallback campaign is Dec 15 exactly as roi.ts WEBINARS and contract.ts name it
//   C_FALLBACK     table missing, any read error, a thrown read, no rows or no usable rows: a sign-up still resolves,
//                  to Dec 15 (hub_cyy, pipeline-cyy-dec15), and nothing throws
//   C_NOMATCH      while Dec 15 is the only campaign not completed, a sign-up naming none or nobody's is Dec 15
//   C_ROUTE        a form id, a Zoom meeting id, a Klaviyo list id, a utm_campaign or a campaign key reaches that campaign
//   C_AMBIG        a meeting that two campaigns list reaches neither by guess: the reason says ambiguous
//   C_KILL         the kill switch (hub_campaigns enabled false) sends everything to Dec 15 even with the table full
//   C_SETTINGS     inside a campaign the Choose Your Year settings are that campaign's key; outside, hub_cyy
//   C_PIPELINE     inside a campaign the pipeline is that campaign's (stages found by name); outside, Dec 15's
//   C_SIGNUP_STAGE a sign-up written inside Dec 29 lands at Dec 29's Registered stage and nowhere in Dec 15
//   C_SIGNUP_SETTINGS the import reads Dec 29's settings, never hub_cyy, when it runs inside Dec 29
//   C_SMS          the text enrolment inside Dec 29 reads Dec 29's settings and enrolls in Dec 29's text campaign
//   C_SPEND        a campaign with an ad start counts spend from that day, so Dec 29 leaves out Dec 15's spend;
//                  without one (Dec 15) every day to the event counts, as before
//   C_SPEND_WIRE   the scorecard read asks the database only for spend from the campaign's ad start
//   C_FREEZE       completing a campaign writes status, the snapshot and the frozen time in one update
//   C_FROZEN       a completed campaign shows its snapshot, not today's numbers
//   C_FREEZE_GUARD a campaign whose scorecard is unavailable is never frozen
//   C_CURRENT      the current campaign is the active one with the nearest event; none active: the latest completed
//   C_ORDER        the dropdown lists the newest event first
//   C_KEY          (inbox 018 a) a Dec 15 registrant signing up again gets a second record under the later campaign
//   C_TAG          (018 b) that sign-up is tagged with its own campaign, never Dec 15's tag
//   C_ANSWERS      (018 c, d) the webhook keeps cyy_workshop, stage, prep and answers, on that campaign's record
//   C_WORKSHOP     (020) cyy_workshop decides before utm_campaign; the shared list Ry8nWX never decides
//   C_UNASSIGNED   (019) with campaigns side by side, a sign-up nobody can place is Unassigned, never Dec 15; so is one
//                  naming another workshop when the campaigns cannot be read or only Dec 15 is open
//   C_UNFILED      an unassigned sign-up gets no campaign tag and no card, and its record says it is unassigned
//   C_TEXT         (018 f) an unassigned sign-up enrolls in no text campaign, though hub_cyy names one
//   C_SCOPE        a repeat registrant's later sign-up and booking count for the later campaign only
//   C_IMPORT_OTHER a staff import of the shared list leaves another workshop's rows alone
//   C_SETUP_ADSTART the setup form refuses a campaign with no ads start date
//   C_SETUP_COLLIDE the setup form refuses a pipeline, Zoom meeting, form or list another campaign owns
//   C_SETUP_SETTINGS a new campaign's settings carry none of Dec 15's per-event values
//   C_SETUP_TIME   the event time carries New York's real offset (EST in December, EDT in July)
//   C_WIRE_*       each live path runs inside its campaign (read as text): the Klaviyo webhook, the Meta webhook, the
//                  booking events route, the registrant cron, the derivation cron, the five staff tools
//
// Selectors and the checks each must turn red (declared here, before the run):
//   fb-throws        a table read error throws                                        {C_FALLBACK}
//   nomatch-first    a sign-up nobody owns takes the first campaign listed            {C_NOMATCH}
//   key-perperson    the registration id stays per person                             {C_KEY}
//   tag-const        every campaign tags Choose Your Year Dec 15                      {C_TAG}
//   csv-drops        the webhook drops the prep fields                                {C_ANSWERS}
//   workshop-ignored cyy_workshop is not read for routing                             {C_WORKSHOP}
//   fallback-dec15   an unplaced sign-up is Dec 15 even with campaigns side by side   {C_UNASSIGNED}
//   unassigned-card  an unassigned sign-up is placed on a board                       {C_UNFILED}
//   unassigned-texts an unassigned sign-up is enrolled by hub_cyy                     {C_TEXT}
//   scope-off        every campaign counts every row                                  {C_SCOPE}
//   import-all       a staff import takes every row                                   {C_IMPORT_OTHER}
//   guess-ambiguous  an ambiguous sign-up takes the first match                       {C_AMBIG}
//   kill-ignored     the kill switch is not read                                      {C_KILL}
//   form-ignored     a Meta form id never matches                                     {C_ROUTE}
//   settings-const   loadCyySettings reads hub_cyy inside a campaign                  {C_SETTINGS}
//   pipeline-const   cyyPipeline always takes Dec 15's pipeline                        {C_PIPELINE, C_SIGNUP_STAGE}
//   import-const     planImport reads hub_cyy inside a campaign                       {C_SIGNUP_SETTINGS}
//   sms-const        the text enroller reads hub_cyy inside a campaign                {C_SMS}
//   spend-nostart    webinarSpend ignores the ad start                                {C_SPEND}
//   entry-nostart    the scorecard read does not ask for spend from the ad start      {C_SPEND_WIRE}
//   freeze-nosnap    completing writes no snapshot                                    {C_FREEZE}
//   frozen-ignored   a completed campaign is read live                                {C_FROZEN}
//   freeze-failure   an unavailable scorecard is frozen anyway                         {C_FREEZE_GUARD}
//   current-wrong    a planned campaign can be the current one                        {C_CURRENT}
//   order-wrong      the oldest event is listed first                                 {C_ORDER}
//   adstart-optional the form accepts no ads start                                    {C_SETUP_ADSTART}
//   collide-ignored  the form accepts a Zoom meeting another campaign owns            {C_SETUP_COLLIDE}
//   settings-copy    a new campaign copies Dec 15's meeting id and start              {C_SETUP_SETTINGS}
//   fixed-offset     the event time is always -05:00                                  {C_SETUP_TIME}
//   default-drift    the built-in campaign's label differs from WEBINARS              {C_DEFAULT}
//   unwrap-webhook   the Klaviyo webhook no longer runs in its campaign               {C_WIRE_WEBHOOK}
//   unwrap-meta      the Meta webhook no longer runs in its campaign                  {C_WIRE_META}
//   unwrap-events    the booking events route no longer runs in its campaign         {C_WIRE_EVENTS}
//   unwrap-cron-reg  the registrant cron no longer visits each campaign               {C_WIRE_CRON_REG}
//   unwrap-cron-ev   the derivation cron no longer visits each campaign               {C_WIRE_CRON_EV}
//   unwrap-staff     the staff tools no longer take a campaign                        {C_WIRE_STAFF}
// TAMPER=1 reddens the sum (37 checks across 36 selectors; pipeline-const declares two).
const fs = require('fs'), path = require('path'), os = require('os')
const ts = require('typescript')
const H = require('../agent/lib/harness.cjs')

const CT = 'lib/ads/contract.ts', KI = 'lib/ads/klaviyo-import.ts', LS = 'lib/pipelines/live-show.ts', ZI = 'lib/ads/zoom-import.ts', CE = 'lib/ads/cyy-sms-enroll.ts'
const CP = 'lib/campaigns/campaigns.ts', AC = 'lib/campaigns/active.ts', EN = 'lib/campaigns/entry.ts', SU = 'lib/campaigns/setup.ts'
const ROI = 'lib/ads/roi.ts', WE = 'lib/ads/webinar-entry.ts', AT = 'lib/campaigns/attribute.ts', WH = 'lib/ads/klaviyo-webhook.ts'
const FILES = [CT, KI, LS, ZI, CE, CP, AC, EN, SU, ROI, WE, AT, 'lib/ads/spend.ts', 'lib/notify/rules.ts', 'lib/ads/registrations.ts', 'lib/ads/meta.ts', 'lib/ads/meta-leads.ts', 'lib/ads/booking-events.ts',
  'lib/ads/call-tasks.ts', 'lib/ads/workbook.ts', 'lib/ads/registrant-feed.ts', 'lib/ads/zoom.ts', 'lib/ads/zoom-match.ts', 'lib/ads/klaviyo-webhook.ts', 'lib/marketing/lead-capture.ts',
  'lib/marketing/submitted-phone.ts', 'lib/pipelines/positions.ts', 'lib/contacts/same-person.ts', 'lib/contacts/match.ts', 'lib/phone.ts', 'lib/actor.ts', 'lib/ads/booking-attribution.ts', 'lib/bookings/sync.ts',
  'lib/bookings/placement.ts', 'lib/lifecycle/rules.ts', 'lib/marketing/contact-country.ts', 'lib/marketing/opt-out-default.ts', 'lib/bookings/attendance.ts', 'lib/ads/call-attendance.ts', 'lib/metrics/test-filter.ts',
  'lib/ads/call-attendance-check.ts', 'app/api/cron/booking-sync/attendance-check/route.ts', 'lib/cron-auth.ts', 'lib/bookings/missed-post.ts', 'lib/touchpoints/rules.ts', 'lib/bookings/lapsed.ts']
const R_WEBHOOK = 'src/app/api/webhooks/klaviyo-cyy/route.ts', R_META = 'src/app/api/intake/meta/route.ts', R_EVENTS = 'src/app/api/intake/events/route.ts'
const R_CREG = 'src/app/api/cron/cyy-registrants/route.ts', R_CEV = 'src/app/api/cron/ads-events/route.ts'
const R_STAFF = ['klaviyo', 'zoom', 'backfill', 'meta/pull', 'calls'].map((x) => `src/app/api/intake/${x}/route.ts`)
const TEXTS = [R_WEBHOOK, R_META, R_EVENTS, R_CREG, R_CEV, ...R_STAFF]

const TAMPERS = {
  'fb-throws': [[CP, "    if (rows.error) return FALLBACK(rows.error.code === '42P01' || rows.error.code === 'PGRST205' ? 'table_missing' : 'read_error')\n", "    if (rows.error) throw new Error('read')\n"],
    [CP, "  } catch {\n    return FALLBACK('read_error')\n  }", "  } catch (e) {\n    throw e\n  }"]],
  'nomatch-first': [[CP, 'return { campaign: defaultOf(list), reason: why }', 'return { campaign: hit.length ? defaultOf(list) : list[0], reason: why }']],
  'key-perperson': [[AC, "externalId.replace(/^([a-z]+):/, `$1:${k}:`)", 'externalId']],
  'tag-const': [[AC, "return String(c.label ?? c.key).replace(/,/g, '').replace(/\\s+/g, ' ').trim()", 'return TAGS.campaign']],
  'csv-drops': [[WH, "    if (isPrepHeader(k)) { prep.set(k.trim(), asText(v)); continue }\n", '']],
  'workshop-ignored': [[CP, "    (c) => !!workshopDay(hint.workshop) && workshopDateOf(c, s(c)) === workshopDay(hint.workshop),\n", '']],
  'fallback-dec15': [[CP, 'if (alone && !namesAnother(hint)) return', 'if (true) return']],
  'unassigned-card': [[KI, "place: activeCampaignKey() !== UNASSIGNED_KEY && forwardMove", 'place: forwardMove']],
  'unassigned-texts': [[CE, "    if (activeCampaignKey() === UNASSIGNED_KEY) return { skip: 'no_setting' }\n", '']],
  'scope-off': [[AT, "  const regs = registrationsByContact(events)\n", "  if (events) return events.slice()\n  const regs = registrationsByContact(events)\n"]],
  'import-all': [[KI, '  if (opts.ownRowsOnly) {', '  if (false) {']],
  'guess-ambiguous': [[CP, '  if (hit.length === 1) return { campaign: hit[0], reason: \'matched\' }', '  if (hit.length >= 1) return { campaign: hit[0], reason: \'matched\' }']],
  'kill-ignored': [[CP, "    if (!sw.error && campaignsDisabled((sw.data as any)?.setting_value)) return FALLBACK('kill_switch')\n", '']],
  'form-ignored': [[CP, '(!!lower(hint.formId) && listOf(s(c).meta_form_ids).includes(lower(hint.formId)))', 'false']],
  'settings-const': [[ZI, ".eq('setting_key', activeSettingsKey()).maybeSingle()\n  if (error) throw fail('org_settings', error)\n  const v =", ".eq('setting_key', SETTINGS_KEY).maybeSingle()\n  if (error) throw fail('org_settings', error)\n  const v ="]],
  'pipeline-const': [[LS, 'pipelineKey: string = activePipelineKey()', 'pipelineKey: string = PIPELINE_ID']],
  'import-const': [[KI, ".eq('setting_key', activeSettingsKey()).maybeSingle()\n  if (sErr) throw fail('org_settings', sErr)\n  const cfg", ".eq('setting_key', SETTINGS_KEY).maybeSingle()\n  if (sErr) throw fail('org_settings', sErr)\n  const cfg"]],
  'sms-const': [[CE, ".eq('setting_key', activeSettingsKey()).maybeSingle()", ".eq('setting_key', CYY_SETTINGS_KEY).maybeSingle()"]],
  'spend-nostart': [[ROI, "(firstDate == null || r.date >= firstDate) && ", '']],
  'entry-nostart': [[WE, "      if (w.adStart) q = q.gte('date', w.adStart)\n", '']],
  'freeze-nosnap': [[EN, "update({ status: 'completed', snapshot: entry, frozen_at: iso,", "update({ status: 'completed', frozen_at: iso,"]],
  'frozen-ignored': [[EN, "if (c.status === 'completed' && c.frozenAt && isEntry(c.snapshot)) {", 'if (false) {']],
  'freeze-failure': [[EN, "  if (entry.state === 'unavailable') return { ok: false, error: 'unavailable', detail: entry.reason }\n", '']],
  'current-wrong': [[CP, "  const active = list.filter((c) => c.status === 'active')\n  if (active.length) return byDist(active)", "  const active = list.filter((c) => c.status !== 'completed')\n  if (active.length) return byDist(active)"]],
  'order-wrong': [[CP, 't(b) - t(a) || a.key', 't(a) - t(b) || a.key']],
  'adstart-optional': [[SU, "  if (!DATE.test(adStart)) return bad('The ads start date is required", "  if (false) return bad('The ads start date is required"]],
  'collide-ignored': [[SU, "    if (meeting && String(s.meeting_id ?? '') === meeting) return bad(", "    if (false) return bad("]],
  'settings-copy': [[SU, "!(EVENT_FIELDS as readonly string[]).includes(k)", 'true']],
  'fixed-offset': [[SU, "const off = offsetAt(utc) / 60000", 'const off = -300']],
  'default-drift': [[CP, "label: 'Choose Your Year, Dec 15', kind: 'webinar', pipelineKey: PIPELINE_ID", "label: 'Choose Your Year Dec 15', kind: 'webinar', pipelineKey: PIPELINE_ID"]],
  'unwrap-webhook': [[R_WEBHOOK, 'return await inCampaign(db, orgId, hint, TAG, async (resolved) => {', 'return await (async (_a, _b, _c, _d, f) => f({}))(db, orgId, hint, TAG, async (resolved) => {']],
  'unwrap-meta': [[R_META, 'const res = await runInCampaign(g.camp, async (): Promise<Response | null> => {', 'const res = await (async (_c, f) => f())(g.camp, async (): Promise<Response | null> => {']],
  'unwrap-events': [[R_EVENTS, "? await inCampaign(db, org.orgId, { utmCampaign: ev.utm_campaign }, '[events-intake]', () => handleBookingEvent(db, ev))", '? await handleBookingEvent(db, ev)']],
  'unwrap-cron-reg': [[R_CREG, 'const runs = await eachPullCampaign(db, orgId, async () => {', 'const runs = await (async (_a, _b, f) => [{ key: "x", ok: true, value: await f() }])(db, orgId, async () => {']],
  'unwrap-cron-ev': [[R_CEV, 'const runs = await eachPullCampaign(db, org.orgId, async () => {', 'const runs = await (async (_a, _b, f) => [{ key: "x", ok: true, value: await f() }])(db, org.orgId, async () => {']],
  'unwrap-staff': [[R_STAFF[0], 'withRequestCampaign(ctx.db, req, () => handlePost(req, ctx))', 'handlePost(req, ctx)']],
}
const RED_OF = {
  'fb-throws': ['C_FALLBACK'], 'nomatch-first': ['C_NOMATCH'], 'guess-ambiguous': ['C_AMBIG'], 'kill-ignored': ['C_KILL'], 'form-ignored': ['C_ROUTE'],
  'settings-const': ['C_SETTINGS'], 'pipeline-const': ['C_PIPELINE', 'C_SIGNUP_STAGE'], 'import-const': ['C_SIGNUP_SETTINGS'], 'sms-const': ['C_SMS'],
  'spend-nostart': ['C_SPEND'], 'entry-nostart': ['C_SPEND_WIRE'], 'freeze-nosnap': ['C_FREEZE'], 'frozen-ignored': ['C_FROZEN'], 'freeze-failure': ['C_FREEZE_GUARD'],
  'current-wrong': ['C_CURRENT'], 'order-wrong': ['C_ORDER'], 'adstart-optional': ['C_SETUP_ADSTART'], 'collide-ignored': ['C_SETUP_COLLIDE'],
  'settings-copy': ['C_SETUP_SETTINGS'], 'fixed-offset': ['C_SETUP_TIME'], 'default-drift': ['C_DEFAULT'],
  'unwrap-webhook': ['C_WIRE_WEBHOOK'], 'unwrap-meta': ['C_WIRE_META'], 'unwrap-events': ['C_WIRE_EVENTS'], 'unwrap-cron-reg': ['C_WIRE_CRON_REG'],
  'unwrap-cron-ev': ['C_WIRE_CRON_EV'], 'unwrap-staff': ['C_WIRE_STAFF'],
  'key-perperson': ['C_KEY'], 'tag-const': ['C_TAG'], 'csv-drops': ['C_ANSWERS'], 'workshop-ignored': ['C_WORKSHOP'], 'fallback-dec15': ['C_UNASSIGNED'],
  'unassigned-card': ['C_UNFILED'], 'unassigned-texts': ['C_TEXT'], 'scope-off': ['C_SCOPE'], 'import-all': ['C_IMPORT_OTHER'],
}

const active = H.selectors(TAMPERS)
for (const t of active) if (!TAMPERS[t]) { console.error(`unknown selector ${t}`); process.exit(2) }
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-campaigns-'))
const hits = Object.fromEntries(active.map((t) => [t, 0]))
const apply = (rel, src) => {
  for (const t of active) for (const [file, from, to] of TAMPERS[t]) {
    if (file !== rel) continue
    if (!src.includes(from)) { console.error(`dead anchor: ${t} in ${file}`); process.exit(2) }
    src = src.split(from).join(to); hits[t]++
  }
  return src
}
for (const rel of FILES) {
  const src = apply(rel, fs.readFileSync(path.join(H.SRC, rel), 'utf8').replace(/\r\n/g, '\n'))
  const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText
  const dest = path.join(out, rel.replace(/\.ts$/, '.js'))
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, js)
}
const TEXT = {}
for (const rel of TEXTS) TEXT[rel] = apply(rel, fs.readFileSync(path.join(H.ROOT, rel), 'utf8').replace(/\r\n/g, '\n'))
for (const t of active) if (hits[t] < TAMPERS[t].length) { console.error(`dead anchor: ${t} matched ${hits[t]} of ${TAMPERS[t].length}`); process.exit(2) }
const load = H.install(out, { '@/lib/crm-server': { findContactByPhoneNormalized: async () => null }, '@/lib/supabase': { createAdminSupabase: () => null } })
const C = load(CP), A = load(AC), E = load(EN), S = load(SU), RO = load(ROI), WEm = load(WE), K = load(KI), Z = load(ZI), L = load(LS), P = load('lib/pipelines/positions.ts'), CEm = load(CE), CTm = load(CT), ATm = load(AT), WHm = load(WH)

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })
const ORG = '00000000-0000-0000-0000-000000000001'
const U15 = '11111111-1111-4111-8111-111111111111', U29 = '22222222-2222-4222-8222-222222222222'

const hubRow = (o) => ({ org_id: ORG, kind: 'webinar', ad_start: null, ad_end: null, status: 'active', show_rate_target: 0.4, snapshot: null, frozen_at: null, completed_at: null, ...o })
const R15 = hubRow({ key: 'cyy_dec15', label: 'Choose Your Year, Dec 15', pipeline_key: 'pipeline-cyy-dec15', settings_key: 'hub_cyy', event_at: '2026-12-15T12:00:00-05:00' })
const R29 = hubRow({ key: 'cyy_dec29', label: 'Choose Your Year, Dec 29', pipeline_key: 'pipeline-cyy-dec29', settings_key: 'hub_cmp_cyy_dec29', event_at: '2026-12-29T12:00:00-05:00', ad_start: '2026-12-16' })
const SET15 = { meeting_id: '11111111111', meta_form_ids: ['F15'], klaviyo_list_ids: ['L15'], sms_campaign_id: U15, test_emails: [], start_at: '2026-12-15T12:00:00-05:00', auto_pull: true }
const SET29 = { meeting_id: '22222222222', meta_form_ids: ['F29'], klaviyo_list_ids: ['L29'], sms_campaign_id: U29, test_emails: [], start_at: '2026-12-29T12:00:00-05:00' }
const orgSettings = (extra = []) => [{ org_id: ORG, setting_key: 'hub_cyy', setting_value: SET15 }, { org_id: ORG, setting_key: 'hub_cmp_cyy_dec29', setting_value: SET29 }, ...extra]

const STAGES = [['registered', 'Registered'], ['contacted', 'Contacted'], ['attended', 'Attended'], ['stayed-to-end', 'Stayed to End'], ['discovery-booked', 'Discovery Booked'],
  ['discovery-held', 'Discovery Held'], ['enrolled', 'Enrolled'], ['not-now', 'Not Now']]
const stageRows = (pid, prefix) => STAGES.map(([k, n], i) => ({ id: `${pid}-S${i}`, pipeline_id: pid, legacy_key: `${prefix}-${k}`, name: n, position: i, org_id: ORG }))
const PIPES = [
  { id: 'P15', legacy_key: 'pipeline-cyy-dec15', name: 'Choose Your Year Dec 15', position: 9, org_id: ORG },
  { id: 'P29', legacy_key: 'pipeline-cyy-dec29', name: 'Choose Your Year Dec 29', position: 10, org_id: ORG },
]
const PSTAGES = [...stageRows('P15', 'stage-cyy'), ...stageRows('P29', 'stage-cmp29')]

/** A database with the campaigns table in the given state: 'table' (default rows), an error code, 'throw', or a list of rows. */
function mkdb(over = {}) {
  const data = { org_settings: over.settings ?? orgSettings(), pipelines: PIPES, pipeline_stages: PSTAGES, contacts: [], ...(over.data ?? {}) }
  const camp = over.campaigns ?? [R29, R15]
  const db = H.stubDb(data, { table: (table, ops, mode) => {
    if (table === 'hub_campaigns') {
      if (camp === 'throw') throw new Error('boom')
      if (typeof camp === 'string') return { data: null, error: { code: camp } }
      const writes = ops.find((o) => ['update', 'insert'].includes(o[0]))
      if (writes) return { data: null, error: null }
      const eq = ops.filter((o) => o[0] === 'eq')
      let r = camp.slice()
      for (const o of eq) r = r.filter((x) => x[o[1][0]] === o[1][1])
      return mode === 'maybeSingle' || mode === 'single' ? { data: r[0] ?? null, error: null } : { data: r, error: null }
    }
    return undefined
  } })
  return db
}
const nothrow = async (f) => { try { return { v: await f(), threw: false } } catch (e) { return { v: null, threw: true, e: String(e) } } }
const isDefault = (r) => r && r.campaign.key === 'cyy_dec15' && r.campaign.settingsKey === 'hub_cyy' && r.campaign.pipelineKey === 'pipeline-cyy-dec15'
const readKeys = (db) => db.calls.filter((c) => c.table === 'org_settings').flatMap((c) => c.ops.filter((o) => o[0] === 'eq' && o[1][0] === 'setting_key').map((o) => o[1][1]))

;(async () => {
  // ── C_DEFAULT ──
  {
    const w = RO.WEBINARS[0], d = C.DEFAULT_CAMPAIGN
    check('C_DEFAULT', d.key === w.key && d.label === w.label && d.pipelineKey === w.pipelineKey && d.settingsKey === w.settingsKey && d.showRateTarget === w.showRateTarget
      && d.pipelineKey === CTm.PIPELINE_ID && d.settingsKey === CTm.SETTINGS_KEY && d.adStart === null && d.adEnd === null, { d, w })
  }
  // ── C_FALLBACK ──
  {
    const cases = {}
    for (const [name, camp] of [['missing', '42P01'], ['cache', 'PGRST205'], ['error', 'XX000'], ['throw', 'throw'], ['empty', []], ['unusable', [{ key: 'x' }, { nope: 1 }]]]) {
      const r = await nothrow(() => C.resolveCampaign(mkdb({ campaigns: camp }), ORG, { formId: 'F29' }))
      cases[name] = !r.threw && isDefault(r.v) && r.v.source === 'fallback'
    }
    const l = await nothrow(() => C.loadCampaigns(mkdb({ campaigns: '42P01' }), ORG))
    cases.list = !l.threw && l.v.source === 'fallback' && l.v.campaigns.length === 1
    check('C_FALLBACK', Object.values(cases).every(Boolean), cases)
  }
  // ── C_NOMATCH ──
  {
    const db = () => mkdb({ campaigns: [{ ...R29, status: 'completed' }, R15] })
    const a = await C.resolveCampaign(db(), ORG, { formId: 'UNKNOWN' }), b = await C.resolveCampaign(db(), ORG, {}), c = await C.resolveCampaign(db(), ORG, { meetingId: '999999999' })
    check('C_NOMATCH', [a, b, c].every(isDefault), { a: a.campaign.key, b: b.campaign.key, c: c.campaign.key })
  }
  // ── C_ROUTE ──
  {
    const k = async (h) => (await C.resolveCampaign(mkdb(), ORG, h)).campaign.key
    const got = { form29: await k({ formId: 'F29' }), form15: await k({ formId: 'F15' }), meet29: await k({ meetingId: '22222222222' }), list29: await k({ listId: 'L29' }),
      utm29: await k({ utmCampaign: 'cyy_dec29' }), key15: await k({ campaignKey: 'cyy_dec15' }), meet15: await k({ meetingId: '11111111111' }) }
    check('C_ROUTE', got.form29 === 'cyy_dec29' && got.form15 === 'cyy_dec15' && got.meet29 === 'cyy_dec29' && got.list29 === 'cyy_dec29' && got.utm29 === 'cyy_dec29' && got.key15 === 'cyy_dec15' && got.meet15 === 'cyy_dec15', got)
  }
  // ── C_AMBIG ──
  {
    const both = [{ org_id: ORG, setting_key: 'hub_cyy', setting_value: { ...SET15, meeting_id: '33333333333' } }, { org_id: ORG, setting_key: 'hub_cmp_cyy_dec29', setting_value: { ...SET29, meeting_id: '33333333333' } }]
    const r = await C.resolveCampaign(mkdb({ settings: both, campaigns: [R29, R15] }), ORG, { meetingId: '33333333333' })
    check('C_AMBIG', r.campaign.key !== 'cyy_dec29' && (r.why || r.reason) === 'ambiguous', { key: r.campaign.key, reason: r.reason, why: r.why })
  }
  // ── C_KILL ──
  {
    const off = await C.resolveCampaign(mkdb({ settings: orgSettings([{ org_id: ORG, setting_key: 'hub_campaigns', setting_value: { enabled: false } }]) }), ORG, { meetingId: '22222222222' })
    const on = await C.resolveCampaign(mkdb({ settings: orgSettings([{ org_id: ORG, setting_key: 'hub_campaigns', setting_value: { enabled: true } }]) }), ORG, { meetingId: '22222222222' })
    check('C_KILL', isDefault(off) && off.reason === 'kill_switch' && on.campaign.key === 'cyy_dec29', { off: off.campaign.key + off.reason, on: on.campaign.key })
  }
  // ── C_SETTINGS ──
  {
    const inside = await A.runInCampaign(C.DEFAULT_CAMPAIGN && { key: 'cyy_dec29', settingsKey: 'hub_cmp_cyy_dec29', pipelineKey: 'pipeline-cyy-dec29' }, () => Z.loadCyySettings(mkdb(), ORG))
    const outside = await Z.loadCyySettings(mkdb(), ORG)
    check('C_SETTINGS', inside && inside.meeting_id === '22222222222' && outside && outside.meeting_id === '11111111111', { inside: inside && inside.meeting_id, outside: outside && outside.meeting_id })
  }
  // ── C_PIPELINE ──
  {
    const refs = await P.loadPipelines(mkdb(), ORG)
    const inside = A.runInCampaign({ key: 'cyy_dec29', settingsKey: 'hub_cmp_cyy_dec29', pipelineKey: 'pipeline-cyy-dec29' }, () => L.cyyPipeline(refs))
    const outside = L.cyyPipeline(refs)
    const broken = A.runInCampaign({ key: 'cyy_dec29', settingsKey: 'x', pipelineKey: 'pipeline-cyy-dec29' }, () => L.cyyPipeline(refs.map((p) => (p.key === 'pipeline-cyy-dec29' ? { ...p, stages: p.stages.slice(1) } : p))))
    check('C_PIPELINE', inside && inside.pipeline.key === 'pipeline-cyy-dec29' && inside.stages.get('Registered').id === 'P29-S0' && outside && outside.pipeline.key === 'pipeline-cyy-dec15' && outside.stages.get('Registered').id === 'P15-S0' && broken === null,
      { inside: inside && inside.pipeline.key, outside: outside && outside.pipeline.key, broken: broken === null })
  }
  // ── C_SIGNUP_STAGE and C_SIGNUP_SETTINGS: a real import plan and write, inside Dec 29 and outside it ──
  {
    const csv = 'email,first_name,cyy_registered_at\nnew29@example.com,Ana,2026-12-18T15:00:00.000Z\n'
    const run = async (camp) => {
      const db = mkdb()
      const go = async () => {
        const plan = await K.planImport(db, ORG, csv, new Date('2026-12-18T16:00:00Z'))
        const res = plan.problem ? null : await K.writeImport(db, ORG, plan, null)
        return { plan, res }
      }
      const r = await nothrow(() => (camp ? A.runInCampaign(camp, go) : go()))
      const places = db.calls.filter((c) => c.rpc === 'hub_pipeline_place').map((c) => c.args)
      return { r, places, keys: readKeys(db), db }
    }
    const d29 = await run({ key: 'cyy_dec29', settingsKey: 'hub_cmp_cyy_dec29', pipelineKey: 'pipeline-cyy-dec29' })
    const d15 = await run(null)
    const stage29 = d29.r.v && d29.r.v.plan.registeredStageId, stage15 = d15.r.v && d15.r.v.plan.registeredStageId
    const placed29 = d29.places.map((p) => p.p_stage), placed15 = d15.places.map((p) => p.p_stage)
    check('C_SIGNUP_STAGE', !d29.r.threw && !d15.r.threw && stage29 === 'P29-S0' && stage15 === 'P15-S0' && placed29.length >= 1 && placed29.every((s) => String(s).startsWith('P29')) && placed15.length >= 1 && placed15.every((s) => String(s).startsWith('P15')),
      { stage29, stage15, placed29, placed15, e29: d29.r.e, e15: d15.r.e, problem: d29.r.v && d29.r.v.plan.problem })
    check('C_SIGNUP_SETTINGS', !d29.r.threw && d29.keys.includes('hub_cmp_cyy_dec29') && !d29.keys.includes('hub_cyy') && d15.keys.includes('hub_cyy') && !d15.keys.includes('hub_cmp_cyy_dec29'), { keys29: d29.keys, keys15: d15.keys })
  }
  // ── C_SMS ──
  {
    const run = async (camp) => {
      const db = mkdb({ data: { funnel_campaigns: [{ id: U15, org_id: ORG, status: 'active', live_enabled: true }, { id: U29, org_id: ORG, status: 'active', live_enabled: true }], contacts: [{ id: 'C1', email: 'a@example.com', tags: [] }] } })
      const enroller = CEm.cyySmsEnroller(db, ORG)
      const r = await nothrow(() => (camp ? A.runInCampaign(camp, () => enroller('C1')) : enroller('C1')))
      return { r, rpc: db.calls.filter((c) => c.rpc === 'enroll').map((c) => c.args), keys: readKeys(db) }
    }
    const a = await run({ key: 'cyy_dec29', settingsKey: 'hub_cmp_cyy_dec29', pipelineKey: 'pipeline-cyy-dec29' }), b = await run(null)
    check('C_SMS', a.rpc.length === 1 && a.rpc[0].p_campaign === U29 && b.rpc.length === 1 && b.rpc[0].p_campaign === U15 && !a.keys.includes('hub_cyy'), { a: a.rpc.map((x) => x.p_campaign), b: b.rpc.map((x) => x.p_campaign), keys: a.keys })
  }
  // ── C_SPEND (the rule) ──
  {
    const lists = { campaign_name_include: [], campaign_name_exclude: [] }
    const sp = [{ date: '2026-12-10', campaign_name: 'c', adset_name: 'a', ad_name: 'NP_Live_H1_x', spend: 100 }, { date: '2026-12-16', campaign_name: 'c', adset_name: 'a', ad_name: 'NP_Live_H1_x', spend: 40 },
      { date: '2026-12-28', campaign_name: 'c', adset_name: 'a', ad_name: 'NP_Live_H2_x', spend: 60 }, { date: '2026-12-30', campaign_name: 'c', adset_name: 'a', ad_name: 'NP_Live_H2_x', spend: 999 }]
    const dec15 = RO.webinarSpend(sp.filter((r) => r.date <= '2026-12-15'), lists, '2026-12-15', null).total
    const dec29 = RO.webinarSpend(sp, lists, '2026-12-29', '2026-12-16').total
    const noStart = RO.webinarSpend(sp, lists, '2026-12-29', null).total
    check('C_SPEND', dec15 === 100 && dec29 === 100 && noStart === 200, { dec15, dec29, noStart })
  }
  // ── C_SPEND_WIRE ──
  {
    const wire = async (adStart) => {
      const db = H.stubDb({ org_settings: [{ org_id: ORG, setting_key: 'hub_cmp_cyy_dec29', setting_value: SET29 }], pipelines: PIPES, pipeline_stages: PSTAGES })
      await WEm.webinarEntry(db, E.campaignWebinar(C.rowToCampaign({ ...R29, ad_start: adStart })), RO.parseHubAds({}))
      const q = db.calls.find((c) => c.table === 'ad_spend_daily')
      return !!q && q.ops.some((o) => o[0] === 'gte' && o[1][0] === 'date' && o[1][1] === adStart)
    }
    const withStart = await wire('2026-12-16')
    const dec15 = H.stubDb({ org_settings: [{ org_id: ORG, setting_key: 'hub_cyy', setting_value: SET15 }], pipelines: PIPES, pipeline_stages: PSTAGES })
    await WEm.webinarEntry(dec15, E.campaignWebinar(C.DEFAULT_CAMPAIGN), RO.parseHubAds({}))
    const q15 = dec15.calls.find((c) => c.table === 'ad_spend_daily')
    const noGte = !!q15 && !q15.ops.some((o) => o[0] === 'gte')
    check('C_SPEND_WIRE', withStart && noGte, { withStart, noGte })
  }
  // ── C_FREEZE, C_FROZEN, C_FREEZE_GUARD ──
  {
    const ads = RO.parseHubAds({})
    // a campaign whose scorecard can be built: its settings and pipeline exist
    const okDb = () => H.stubDb({ org_settings: [{ org_id: ORG, setting_key: 'hub_cyy', setting_value: SET15 }], pipelines: PIPES, pipeline_stages: PSTAGES, hub_campaigns: [R15] },
      { table: (t, ops, mode) => (t === 'hub_campaigns' ? (ops.some((o) => o[0] === 'update') ? { data: null, error: null } : { data: mode === 'maybeSingle' ? R15 : [R15], error: null }) : undefined) })
    const db = okDb()
    const r = await nothrow(() => E.completeCampaign(db, ORG, 'cyy_dec15', ads, new Date('2026-12-19T12:00:00Z')))
    const upd = db.calls.find((c) => c.table === 'hub_campaigns' && c.ops.some((o) => o[0] === 'update'))
    const payload = upd && upd.ops.find((o) => o[0] === 'update')[1][0]
    check('C_FREEZE', !r.threw && r.v.ok && !!payload && payload.status === 'completed' && !!payload.snapshot && payload.snapshot.key === 'cyy_dec15' && payload.frozen_at === '2026-12-19T12:00:00.000Z' && payload.completed_at === payload.frozen_at, { r: r.v, payload: payload && Object.keys(payload) })
    // a snapshot beats today's numbers
    const snap = { key: 'cyy_dec15', label: 'Choose Your Year, Dec 15', show_rate_target: 0.4, start_at: '2026-12-15T12:00:00-05:00', state: 'ready', row: { registrants: 205, attendees: 16 }, hooks: [], webinar_spend: { total: 1082.68, byHook: {} } }
    const frozenCamp = C.rowToCampaign({ ...R15, status: 'completed', snapshot: snap, frozen_at: '2026-12-19T12:00:00.000Z', completed_at: '2026-12-19T12:00:00.000Z' })
    const liveDb = H.stubDb({ org_settings: [], pipelines: [], pipeline_stages: [] })
    const e = await E.campaignEntry(liveDb, frozenCamp, ads)
    check('C_FROZEN', e.state === 'ready' && e.row.registrants === 205 && e.frozen_at === '2026-12-19T12:00:00.000Z' && e.status === 'completed' && !liveDb.calls.length, { state: e.state, frozen_at: e.frozen_at, calls: liveDb.calls.length })
    // an unavailable scorecard (no settings, no pipeline) is never frozen
    const badDb = H.stubDb({ org_settings: [], pipelines: [], pipeline_stages: [], hub_campaigns: [R15] }, { table: (t, ops, mode) => (t === 'hub_campaigns' ? (ops.some((o) => o[0] === 'update') ? { data: null, error: null } : { data: mode === 'maybeSingle' ? R15 : [R15], error: null }) : undefined) })
    const g = await nothrow(() => E.completeCampaign(badDb, ORG, 'cyy_dec15', ads))
    const wrote = badDb.calls.some((c) => c.table === 'hub_campaigns' && c.ops.some((o) => o[0] === 'update'))
    check('C_FREEZE_GUARD', !g.threw && g.v.ok === false && g.v.error === 'unavailable' && !wrote, { g: g.v, wrote })
  }
  // ── C_CURRENT, C_ORDER ──
  {
    const c = (o) => C.rowToCampaign(hubRow(o))
    const d15 = (st) => c({ key: 'cyy_dec15', label: 'Dec 15', pipeline_key: 'p15', settings_key: 'hub_cyy', event_at: '2026-12-15T12:00:00-05:00', status: st })
    const d29 = (st) => c({ key: 'cyy_dec29', label: 'Dec 29', pipeline_key: 'p29', settings_key: 'hub_cmp_cyy_dec29', event_at: '2026-12-29T12:00:00-05:00', status: st })
    const d08 = c({ key: 'cyy_dec08', label: 'Dec 8', pipeline_key: 'p08', settings_key: 'hub_cmp_cyy_dec08', event_at: '2026-12-08T12:00:00-05:00', status: 'completed' })
    const T = (s) => new Date(s)
    const cur = (list, now) => C.currentCampaign(list, T(now)).key
    const got = {
      nearest: cur([d15('active'), d29('active')], '2026-12-24T12:00:00Z'),            // dec29 is nearer
      early: cur([d15('active'), d29('active')], '2026-12-17T12:00:00Z'),              // dec15 is nearer
      plannedNotCurrent: cur([d15('active'), d29('planned')], '2026-12-28T12:00:00Z'), // only active counts
      afterComplete: cur([d15('completed'), d29('active')], '2026-12-19T12:00:00Z'),
      noneActive: cur([d15('completed'), d08, d29('planned')], '2026-12-19T12:00:00Z'),  // latest completed
      choose: C.chooseCampaign([d15('active'), d29('active')], 'cyy_dec15', T('2026-12-28T12:00:00Z')).key,
      chooseUnknown: C.chooseCampaign([d15('active'), d29('active')], 'nope', T('2026-12-24T12:00:00Z')).key,
      compare: C.chooseCompare([d15('active'), d29('active')], 'cyy_dec29,nope,cyy_dec15,cyy_dec29').map((x) => x.key).join(','),
    }
    check('C_CURRENT', got.nearest === 'cyy_dec29' && got.early === 'cyy_dec15' && got.plannedNotCurrent === 'cyy_dec15' && got.afterComplete === 'cyy_dec29' && got.noneActive === 'cyy_dec15'
      && got.choose === 'cyy_dec15' && got.chooseUnknown === 'cyy_dec29' && got.compare === 'cyy_dec29,cyy_dec15', got)
    const order = C.dropdownOrder([d08, d15('completed'), d29('active')]).map((x) => x.key)
    check('C_ORDER', order.join() === 'cyy_dec29,cyy_dec15,cyy_dec08', { order })
  }
  // ── the setup form ──
  {
    const camp15 = C.rowToCampaign(R15)
    const others = [{ campaign: camp15, settings: SET15 }]
    const input = { label: 'Choose Your Year, Dec 29', key: 'cyy_dec29', event_date: '2026-12-29', event_time: '12:00', ad_start: '2026-12-16', pipeline_key: 'pipeline-cyy-dec29', meeting_id: '222 222 22222', show_rate_pct: 40, meta_form_ids: 'F29', klaviyo_list_ids: 'L29' }
    const v = (o) => S.validateSetup({ ...input, ...o }, others, ['pipeline-cyy-dec15', 'pipeline-cyy-dec29'])
    const good = v({})
    check('C_SETUP_ADSTART', good.ok && !v({ ad_start: '' }).ok && !v({ ad_start: undefined }).ok && !v({ ad_start: '2026-12-30' }).ok, { good: good.ok, blank: v({ ad_start: '' }).ok })
    const samePipe = v({ pipeline_key: 'pipeline-cyy-dec15' }), sameMeet = v({ meeting_id: '11111111111' }), sameForm = v({ meta_form_ids: 'F15' }), sameList = v({ klaviyo_list_ids: 'L15' }), sameKey = v({ key: 'cyy_dec15' })
    check('C_SETUP_COLLIDE', good.ok && [samePipe, sameMeet, sameForm, sameList, sameKey].every((x) => !x.ok), { samePipe: samePipe.ok, sameMeet: sameMeet.ok, sameForm: sameForm.ok, sameList: sameList.ok, sameKey: sameKey.ok })
    const base = { ...SET15, call_assignee_email: 'x@example.com', page_versions: [{ v: 1 }], workbook_notice_text: 'words' }
    const ns = good.ok ? S.newCampaignSettings(base, good) : {}
    check('C_SETUP_SETTINGS', good.ok && ns.meeting_id === '22222222222' && ns.start_at === '2026-12-29T12:00:00-05:00' && ns.sms_campaign_id === undefined && ns.auto_pull === false
      && JSON.stringify(ns.meta_form_ids) === '["F29"]' && JSON.stringify(ns.klaviyo_list_ids) === '["L29"]' && ns.call_assignee_email === 'x@example.com' && ns.workbook_notice_text === 'words', ns)
    check('C_SETUP_TIME', S.nyIso('2026-12-29', '12:00') === '2026-12-29T12:00:00-05:00' && S.nyIso('2026-07-15', '12:00') === '2026-07-15T12:00:00-04:00' && S.nyIso('2026-02-30', '12:00') === null && good.ok && good.row.settings_key === 'hub_cmp_cyy_dec29' && good.row.show_rate_target === 0.4,
      { dec: S.nyIso('2026-12-29', '12:00'), jul: S.nyIso('2026-07-15', '12:00'), bad: S.nyIso('2026-02-30', '12:00') })
  }
  // ── the later campaign's sign-up (inbox 018, 019, 020) ──
  const REF29 = { key: 'cyy_dec29', label: 'Choose Your Year, Dec 29', settingsKey: 'hub_cmp_cyy_dec29', pipelineKey: 'pipeline-cyy-dec29', eventAt: '2026-12-29T12:00:00-05:00' }
  const signup = async (camp, csv, opts) => {
    const db = mkdb({ data: {
      contacts: [{ id: 'C1', org_id: ORG, email: 'p@example.com', tags: ['Choose Your Year Dec 15'], created_at: '2026-12-01T00:00:00Z' }],
      contact_attribution: [{ contact_id: 'C1', org_id: ORG }],
      ad_events: [{ id: 'E15', org_id: ORG, contact_id: 'C1', event: 'lead', external_id: 'klaviyo:p1', metadata: { hook: 'H0' } }],
    } })
    const go = async () => { const plan = await K.planImport(db, ORG, csv, new Date('2026-12-27T16:00:00Z'), opts); if (!plan.problem) await K.writeImport(db, ORG, plan, null); return plan }
    const r = await nothrow(() => (camp ? A.runInCampaign(camp, go) : go()))
    const ins = db.calls.filter((c) => c.table === 'ad_events').flatMap((c) => c.ops.filter((o) => o[0] === 'insert').map((o) => o[1][0]))
    const tags = db.calls.filter((c) => c.table === 'contacts').flatMap((c) => c.ops.filter((o) => o[0] === 'update' || o[0] === 'insert').flatMap((o) => o[1][0].tags || []))
    return { r, ins, tags, placed: db.calls.filter((c) => c.rpc === 'hub_pipeline_place').length }
  }
  {
    const body = { email: 'p@example.com', profile_id: 'p1', cyy_workshop: '2026-12-29', cyy_stage: 'Stuck', cyy_q2_slug: 'ready_now', cyy_utm_campaign: 'cyy_dec29', cyy_prep_goal: 'sleep', cyy_registered_at: '2026-12-27T15:00:00.000Z' }
    const m = WHm.webhookCsv(body)
    const s29 = await signup(REF29, m.csv)
    const lead = s29.ins[0] || {}
    check('C_KEY', !s29.r.threw && s29.ins.length === 1 && lead.external_id === 'klaviyo:cyy_dec29:p1', { ids: s29.ins.map((x) => x.external_id), e: s29.r.e })
    check('C_TAG', s29.tags.includes('Choose Your Year Dec 29') && s29.tags.filter((t) => t === 'Choose Your Year Dec 29').length >= 1, { tags: s29.tags })
    const fresh = await signup(REF29, WHm.webhookCsv({ ...body, profile_id: 'p2' }).csv)
    const fm = (fresh.ins[0] || {}).metadata || {}
    check('C_ANSWERS', fm.campaign === 'cyy_dec29' && fm.workshop === '2026-12-29' && fm.stage === 'Stuck' && fm.q2 === 'ready-now' && fm.utm_campaign === 'cyy_dec29' && !!fm.prep && fm.prep.cyy_prep_goal === 'sleep', fm)
    const un = await signup({ ...C.UNASSIGNED_CAMPAIGN }, WHm.webhookCsv({ ...body, profile_id: 'p3' }).csv)
    const um = (un.ins[0] || {}).metadata || {}
    check('C_UNFILED', !un.r.threw && um.campaign === 'unassigned' && un.placed === 0 && !un.tags.some((t) => /Dec 29/.test(t)), { placed: un.placed, campaign: um.campaign, e: un.r.e })
  }
  {
    const listed = [{ org_id: ORG, setting_key: 'hub_cyy', setting_value: { ...SET15, klaviyo_list_ids: ['Ry8nWX'] } }, { org_id: ORG, setting_key: 'hub_cmp_cyy_dec29', setting_value: SET29 }]
    const k = async (h) => (await C.resolveCampaign(mkdb({ settings: listed }), ORG, h)).campaign.key
    const byList = await C.resolveCampaign(mkdb({ settings: listed }), ORG, { listId: 'Ry8nWX' })
    const got = { workshopFirst: await k({ workshop: '2026-12-29', utmCampaign: 'cyy_dec15' }), utmSecond: await k({ utmCampaign: 'cyy_dec29' }), list: byList.reason }
    check('C_WORKSHOP', got.workshopFirst === 'cyy_dec29' && got.utmSecond === 'cyy_dec29' && got.list !== 'matched', got)
  }
  {
    const settingsDown = () => H.stubDb({}, { table: (t, ops, mode) => (t === 'hub_campaigns' ? { data: [R29, R15], error: null }
      : ops.some((o) => o[0] === 'in') ? { data: null, error: { code: 'XX000' } } : { data: mode === 'maybeSingle' ? null : [], error: null }) })
    const k = async (db, h) => (await C.resolveCampaign(db, ORG, h)).campaign.key
    const got = {
      none: await k(mkdb(), {}), nobody: await k(mkdb(), { utmCampaign: 'newsletter' }),
      only15: await k(mkdb({ campaigns: [R15] }), { workshop: '2026-12-29' }), unreadable: await k(settingsDown(), { utmCampaign: 'cyy_dec29' }),
    }
    check('C_UNASSIGNED', Object.values(got).every((x) => x === 'unassigned'), got)
  }
  {
    const db = mkdb({ data: { funnel_campaigns: [{ id: U15, org_id: ORG, status: 'active', live_enabled: true }], contacts: [{ id: 'C1', email: 'a@example.com', tags: [] }] } })
    const enroller = CEm.cyySmsEnroller(db, ORG)
    const r = await nothrow(() => A.runInCampaign(C.UNASSIGNED_CAMPAIGN, () => enroller('C1')))
    check('C_TEXT', !r.threw && !db.calls.some((c) => c.rpc === 'enroll'), { v: r.v })
  }
  {
    const ev = [
      { contact_id: 'C1', event: 'lead', at: '2026-12-01T12:00:00Z', metadata: {} },
      { contact_id: 'C1', event: 'lead', at: '2026-12-27T12:00:00Z', metadata: { campaign: 'cyy_dec29' } },
      { contact_id: 'C1', event: 'attended', at: '2026-12-15T17:00:00Z', external_id: 'zoom:11111111111', metadata: {} },
      { contact_id: 'C1', event: 'booked', at: '2026-12-28T12:00:00Z', external_id: 'booking:1', metadata: {} },
    ]
    const seen = (key, others) => ATm.eventsForCampaign(ev, key, others).map((e) => `${e.event}@${e.at.slice(5, 10)}`).join()
    const got = { d15: seen('cyy_dec15', ['22222222222']), d29: seen('cyy_dec29', ['11111111111']) }
    check('C_SCOPE', got.d15 === 'lead@12-01,attended@12-15' && got.d29 === 'lead@12-27,booked@12-28', got)
  }
  {
    const csv = 'email,cyy_workshop\nold@example.com,\nnew@example.com,2026-12-29\n'
    const s = await signup(null, csv, { ownRowsOnly: true })
    check('C_IMPORT_OTHER', !s.r.threw && s.r.v.plans.length === 1 && s.r.v.read.skipped.some((x) => x.reason === 'other_workshop'), { plans: s.r.v && s.r.v.plans.length, e: s.r.e })
  }
  // ── wiring, read as text ──
  const has = (rel, s) => TEXT[rel].includes(s)
  check('C_WIRE_WEBHOOK', has(R_WEBHOOK, 'return await inCampaign(db, orgId, hint, TAG') && has(R_WEBHOOK, 'webhookCampaignHint(body)'), null)
  check('C_WIRE_META', has(R_META, 'const res = await runInCampaign(g.camp') && has(R_META, '{ formId: l.formId }'), null)
  check('C_WIRE_EVENTS', has(R_EVENTS, "{ utmCampaign: ev.utm_campaign }, '[events-intake]'"), null)
  check('C_WIRE_CRON_REG', has(R_CREG, 'eachPullCampaign(db, orgId, async () => {'), null)
  check('C_WIRE_CRON_EV', has(R_CEV, 'eachPullCampaign(db, org.orgId, async () => {'), null)
  check('C_WIRE_STAFF', R_STAFF.every((f) => has(f, 'withRequestCampaign(ctx.db, req, () => handlePost(req, ctx))')), R_STAFF.filter((f) => !has(f, 'withRequestCampaign(ctx.db, req, () => handlePost(req, ctx))')))

  H.report(rows, active, RED_OF, () => fs.rmSync(out, { recursive: true, force: true }))
})()
