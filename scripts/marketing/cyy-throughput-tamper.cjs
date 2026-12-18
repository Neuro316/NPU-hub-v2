#!/usr/bin/env node
// scripts/marketing/cyy-throughput-tamper.cjs   (hub-campaigns inbox 023: everyone due in one pass, enroll at sign-up)
//
// Runs the real engine (src/lib/marketing/engine.ts) and the real Klaviyo and Meta writers (src/lib/ads/klaviyo-import.ts
// writeImport, src/lib/ads/meta-leads.ts writeMetaPlans, with src/lib/ads/cyy-sms-enroll.ts) against an in-memory
// database with a recording gate, claim, enroll and providers. No network, nothing sent.
// Checks, each written from what it is for before any run, each on its own fixture:
//   S_BULK      60 people due at R4 at once all get R4 in ONE run; 48 people due at C2 all get C2 in ONE run
//   S_PASSTHRU  20 new enrollments (step 0) in the Choose Your Year sequence (C1 switched off) each get C2 in their
//               FIRST run: step 0 and switched-off steps do not cost a run
//   S_CAP       an enrollment with 30 steps in a row that pass without a send (a rule nothing runs) moves at most MAX_STEPS_PER_RUN (20) steps in one
//               run and sends nothing in it (the text after them waits for a later run); no loop
//   S_ONCE      an enrollment is taken once per run: another campaign's two texts with no delay between them go one
//               per run, even when the run reads several batches (batch size 1 here): the first run sends no second text
//   S_DELAY     another campaign's delay step still waits its delay after a step passed without a send: nothing in the first
//               run, sent once its 60 minutes are up
//   S_DRIVE_ONE a test drive is unchanged: one step per run, a step passed without a send included
//   S_BUDGET    a run starts no new batch once its time budget is spent (batches of 10 here); the people not reached stay due, untouched
//   S_WAVES     a batch runs side by side, never two enrollments of one person at once
//   S_SIGNUP    a Klaviyo sign-up's recorded SMS marketing grant enrolls the contact with THE G8 call (campaign from
//               hub_cyy.sms_campaign_id, manual:cyy_sms_2026_12, event id = contact id), once (a second is a duplicate);
//               an email grant or an SMS service grant enrolls nobody; a Choose Your Year Meta lead's SMS grant
//               enrolls, a Meta lead of another form does not
//   S_SIGNUP_OFF nobody is enrolled when the setting is absent or malformed, or the campaign is paused, not
//               live_enabled, or in another org
//   S_SIGNUP_TESTS a staff address, a hub_cyy.test_emails address, utm_source test and a quarantined record are never
//               enrolled (the enrolling case itself is S_SIGNUP's)
//   S_SIGNUP_FAILSAFE the enroller never throws: an enroll error, a setting read error and a failed contact read each
//               come back as 'error', so the import, the webhook and the Meta write that call it carry on
//
//   onebatch     a run takes at most 25 enrollments (the old cap)                {S_BULK}
//   onestep      step 0 and switched-off steps end the turn (one per run)      {S_PASSTHRU}
//   capless      no cap on steps per enrollment per run                         {S_CAP}
//   retake       an enrollment already taken this run can be taken again        {S_ONCE}
//   ignoredelay  the next step goes straight on even when it is not yet due     {S_DELAY}
//   drivechains  a test drive goes straight on past switched-off steps          {S_DRIVE_ONE}
//   nobudget     the time budget is ignored                                     {S_BUDGET}
//   samewave     one person can be in a wave twice                              {S_WAVES}
//   noenroll     the writers no longer enroll after an SMS grant                {S_SIGNUP}
//   enrolloff    the campaign's org, status and live_enabled are not checked    {S_SIGNUP_OFF}
//   enrolltests  staff tests and quarantined records are not left out           {S_SIGNUP_TESTS}
//   enrollthrows an enroll failure is thrown to the caller                      {S_SIGNUP_FAILSAFE}
// TAMPER=1 reddens the sum (12).
const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const H = require('../agent/lib/harness.cjs')

const E = 'lib/marketing/engine.ts', KI = 'lib/ads/klaviyo-import.ts', ML = 'lib/ads/meta-leads.ts', CE = 'lib/ads/cyy-sms-enroll.ts'
const ADS = ['lib/ads/contract.ts', 'lib/ads/registrations.ts', 'lib/ads/meta.ts', KI, ML, CE, 'lib/campaigns/active.ts']
const TAMPERS = {
  onebatch: [[E, '    if (!take.length) break\n', '    if (!take.length || seen.size >= 25) break\n']],
  onestep: [[E, 'export const PASS_THROUGH = /^(advanced|skipped_(inactive|rules_unsupported|repeat_unsupported|anchor_passed)_advanced)$/', 'export const PASS_THROUGH = /^(skipped_(rules_unsupported|repeat_unsupported|anchor_passed)_advanced)$/']],
  capless: [[E, '  for (let i = 0; i < MAX_STEPS_PER_RUN; i++) {\n', '  for (let i = 0; ; i++) {\n']],
  retake: [[E, '    const fresh = (due ?? []).filter((e: any) => !seen.has(e.id))\n', '    const fresh = (due ?? []).slice()\n'],
    [E, '    const want = batch + seen.size\n', '    const want = batch\n']],
  ignoredelay: [[E, ' || new Date(nxt.next_step_at).getTime() > now.getTime()) break\n', ') break\n']],
  drivechains: [[E, '    if (note.testDrive || !PASS_THROUGH.test(r.outcome)) break\n', '    if (!PASS_THROUGH.test(r.outcome)) break\n']],
  nobudget: [[E, '  for (let first = true; clock() - started < budget; first = false) {\n', '  for (let first = true; ; first = false) {\n']],
  samewave: [[E, '    const w = out.find((g) => g.length < width && !g.some((x) => x.contact_id === r.contact_id))\n', '    const w = out.find((g) => g.length < width)\n']],
  noenroll: [
    [KI, "      if (!error && isSmsMarketingGrant(g) && (await enrollAfterSmsGrant(contactId!, { utmSource: row.cyy_utm_source })) === 'enrolled') res.smsEnrolled++\n", ''],
    [ML, "      if (!error && p.cyy && isSmsMarketingGrant(g) && (await enrollAfterSmsGrant(contactId!)) === 'enrolled') res.smsEnrolled++\n", ''],
  ],
  enrolloff: [[CE, "    if (!camp || (camp as any).org_id !== orgId || (camp as any).status !== 'active' || (camp as any).live_enabled !== true) return { skip: 'campaign_off' }\n",
    "    if (!camp) return { skip: 'campaign_off' }\n"]],
  enrolltests: [[CE, "      if (isStaffTest((c as any).email, { testEmails: r.testEmails, utmSource: signup.utmSource ?? null })) return 'staff_test'\n", ''],
    [CE, "      if (Array.isArray((c as any).tags) && (c as any).tags.includes(QUARANTINE_TAG)) return 'quarantined'\n", '']],
  enrollthrows: [[CE, "      return 'error'\n", '      throw e\n']],
}
const RED_OF = { onebatch: ['S_BULK'], onestep: ['S_PASSTHRU'], capless: ['S_CAP'], retake: ['S_ONCE'], ignoredelay: ['S_DELAY'], drivechains: ['S_DRIVE_ONE'],
  nobudget: ['S_BUDGET'], samewave: ['S_WAVES'], noenroll: ['S_SIGNUP'], enrolloff: ['S_SIGNUP_OFF'], enrolltests: ['S_SIGNUP_TESTS'], enrollthrows: ['S_SIGNUP_FAILSAFE'] }

// the shared compiler applies the engine tampers; lib/ads is not in its folder list, so those files are transpiled here
const active = H.selectors(TAMPERS)
const notAds = Object.fromEntries(Object.entries(TAMPERS).map(([k, v]) => [k, v.filter((t) => !t[0].startsWith('lib/ads/'))]))
const out = H.compile(notAds, active, 'hub-cyythru')
{
  const hits = Object.fromEntries(active.map((t) => [t, 0]))
  for (const rel of ADS) {
    let src = fs.readFileSync(path.join(H.SRC, rel), 'utf8').replace(/\r\n/g, '\n')
    for (const t of active) for (const [file, from, to] of TAMPERS[t]) {
      if (file !== rel) continue
      if (!src.includes(from)) { console.error(`dead anchor: ${t} in ${file}`); process.exit(2) }
      src = src.split(from).join(to); hits[t]++
    }
    const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText
    fs.mkdirSync(path.dirname(path.join(out, rel)), { recursive: true })
    fs.writeFileSync(path.join(out, rel.replace(/\.ts$/, '.js')), js)
  }
  for (const t of active) {
    const want = TAMPERS[t].filter((x) => x[0].startsWith('lib/ads/')).length
    if (hits[t] < want) { console.error(`dead anchor: ${t} matched ${hits[t]} of ${want} in lib/ads`); process.exit(2) }
  }
}
const load = H.install(out, {})
process.env.HUB_UNSUBSCRIBE_SECRET = 'u'.repeat(48)
const engine = load(E), K = load(KI), M = load(ML), CY = load(CE)

const ORG = '00000000-0000-0000-0000-000000000001', OTHER_ORG = '00000000-0000-0000-0000-000000000002'
const CAMP = 'aaaaaaaa-0000-4000-8000-000000000001', SEQ = 'seq-cyy'
const START_MS = Date.parse('2026-12-15T12:00:00-05:00')
const at = (offsetMin) => new Date(START_MS + offsetMin * 60_000)
const T0 = new Date('2026-12-11T16:00:00.000Z')
const ZOOM = 'https://us06web.zoom.us/j/82760910631'

const val = (row, key) => row[key]
function memDb(seed, handlers = {}) {
  const T = JSON.parse(JSON.stringify(seed))
  const rpcs = []
  const match = (rows, ops) => {
    let r = rows
    for (const [m, a] of ops) {
      if (m === 'eq') r = r.filter((x) => val(x, a[0]) === a[1])
      if (m === 'neq') r = r.filter((x) => val(x, a[0]) !== a[1])
      if (m === 'is') r = r.filter((x) => (val(x, a[0]) ?? null) === a[1])
      if (m === 'not' && a[1] === 'is') r = r.filter((x) => (val(x, a[0]) ?? null) !== a[2])
      if (m === 'lte') r = r.filter((x) => x[a[0]] != null && String(x[a[0]]) <= String(a[1]))
      if (m === 'lt') r = r.filter((x) => x[a[0]] != null && String(x[a[0]]) < String(a[1]))
      if (m === 'gt') r = r.filter((x) => x[a[0]] != null && x[a[0]] > a[1])
      if (m === 'gte') r = r.filter((x) => x[a[0]] != null && String(x[a[0]]) >= String(a[1]))
      if (m === 'in') r = r.filter((x) => a[1].includes(val(x, a[0])))
    }
    const ord = ops.find((o) => o[0] === 'order')
    if (ord) { const [k, opt] = ord[1]; const asc = !opt || opt.ascending !== false; r = r.slice().sort((p, q) => (p[k] > q[k] ? 1 : p[k] < q[k] ? -1 : 0) * (asc ? 1 : -1)) }
    const lim = ops.find((o) => o[0] === 'limit')
    return lim ? r.slice(0, lim[1][0]) : r
  }
  const db = H.stubDb({}, {
    rpc: (name, args) => {
      rpcs.push({ name, args })
      const h = handlers.rpc && handlers.rpc(name, args, T)
      if (h) return h
      if (name === 'gate_check') return { data: { decision: 'allow', mode: 'live', reason: 'passed', step: 'done', to_address: args.p_channel === 'sms' ? '+15555550100' : 'person@example.com', consent_event_id: null, contact_id: args.p_contact }, error: null }
      if (name === 'claim_send') {
        const id = `send-${T.message_sends.length + 1}`
        T.message_sends.push({ id, status: args.p_mode === 'live' ? 'sending' : 'dry_run', contact_id: args.p_contact, channel: args.p_channel, step_id: args.p_step_id })
        return { data: id, error: null }
      }
      return { data: null, error: null }
    },
    table: (table, ops, mode) => {
      const h = handlers.table && handlers.table(table, ops, mode)
      if (h) return h
      T[table] = T[table] || []
      const w = ops.find((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))
      if (w) {
        if (w[0] === 'insert') { const row = { id: `${table}-${T[table].length + 1}`, ...w[1][0] }; T[table].push(row); return { data: mode === 'many' ? [row] : row, error: null } }
        const hit = match(T[table], ops)
        if (w[0] === 'delete') { T[table] = T[table].filter((r) => !hit.includes(r)); return { data: null, error: null } }
        for (const r of hit) Object.assign(r, w[1][0])
        return { data: hit.map((r) => ({ id: r.id })), error: null }
      }
      const rows = match(T[table], ops)
      return mode === 'maybeSingle' || mode === 'single' ? { data: rows[0] ?? null, error: null } : { data: rows, error: null }
    },
  })
  return { db, T, rpcs }
}

/** A rule set nothing runs yet (live-show.ts rulesUnderstood is false): planStep skips it (skipped_rules_unsupported). */
const UNSUPPORTED = { audience: 'all_registrants', wait_for: 'attendance_import' }
const step = (seq, order, key, channel, timing, offset, active, body, delay = 0, rules = { audience: 'all_registrants', requires_sms_consent: true }) => ({
  id: `step-${seq}-${key}`, sequence_id: seq, step_order: order, step_key: key, channel, kind: 'marketing', step_type: 'message', delay_minutes: delay,
  subject: channel === 'email' ? `${key} subject` : null, body, timing, anchor_setting: timing === 'anchor_offset' ? 'hub_cyy' : null,
  anchor_offset_minutes: offset, step_rules: rules, is_active: active, cap_exempt: true,
})
/** The Choose Your Year shape: C1 (email, off), C2, N1a, N1b, R1 (off), R2, R3 (off), R4, R5. */
const cyySteps = () => [
  step(SEQ, 1, 'C1', 'email', 'at_registration', null, false, '<p>You are in. {{join_url}}</p>'),
  step(SEQ, 2, 'C2', 'sms', 'at_registration', null, true, 'Hey, you are signed up. Your link: {{join_url}}. Reply STOP to opt out.'),
  step(SEQ, 3, 'N1a', 'email', 'anchor_offset', -17400, false, '<p>N1</p>'),
  step(SEQ, 4, 'N1b', 'email', 'anchor_offset', -7320, false, '<p>N1</p>'),
  step(SEQ, 5, 'R1', 'email', 'anchor_offset', -1560, false, '<p>R1</p>'),
  step(SEQ, 6, 'R2', 'sms', 'anchor_offset', -1080, true, 'Tomorrow. Your link: {{join_url}}. Reply STOP to opt out.'),
  step(SEQ, 7, 'R3', 'email', 'anchor_offset', -240, false, '<p>R3</p>'),
  step(SEQ, 8, 'R4', 'sms', 'anchor_offset', -60, true, 'Starts in one hour. Your link: {{join_url}}. Reply STOP to opt out.'),
  step(SEQ, 9, 'R5', 'sms', 'anchor_offset', -2, true, 'Live now. Come on in: {{join_url}}. Reply STOP to opt out.'),
]
const flags = { engine: 'on', gate_live_sends: 'on', provider_email: 'on', provider_sms: 'on' }
/** n enrollments in one campaign and sequence, each its own person, all at `current` and due at `due`. */
function seed({ n = 1, steps, seq = SEQ, camp = CAMP, current = 0, due = T0, sourceKey = 'manual:cyy_sms_2026_12', person = (i) => `contact-${i}` }) {
  const s = { sequence_enrollments: [], campaign_enrollments: [], contacts: [], contact_attribution: [], message_sends: [], hub_drafts: [], contact_timeline: [], conversations: [],
    funnel_campaigns: [{ id: camp, org_id: ORG, status: 'active', name: 'Choose Your Year Dec 15', entry_pipeline_id: null, entry_stage_id: null, send_mode: 'auto',
      goal: { live_show: { anchor_setting: 'hub_cyy', late_join: 'skip_passed_steps' } } }],
    org_settings: [{ org_id: ORG, setting_key: 'hub_marketing_flags', setting_value: flags },
      { org_id: ORG, setting_key: 'hub_cyy', setting_value: { start_at: '2026-12-15T12:00:00-05:00', join_url: ZOOM } }],
    sequence_steps: steps, organizations: [{ id: ORG, name: 'Neuro Progeny' }] }
  for (let i = 0; i < n; i++) {
    const c = person(i)
    s.sequence_enrollments.push({ id: `se-${i}`, sequence_id: seq, contact_id: c, current_step: current, status: 'active', next_step_at: due.toISOString(), campaign_enrollment_id: `ce-${i}` })
    s.campaign_enrollments.push({ id: `ce-${i}`, status: 'active', campaign_id: camp, org_id: ORG, contact_id: c, enrolled_at: due.toISOString(), source_key: sourceKey })
    if (!s.contacts.some((x) => x.id === c)) s.contacts.push({ id: c, org_id: ORG, first_name: 'P', last_name: `${i}`, email: `p${i}@example.com`, phone: '+15555550100' })
  }
  return s
}
function providers() {
  const calls = []
  return {
    calls,
    email: { name: 'fake-email', send: async (m) => { calls.push({ channel: 'email', ...m }); return { ok: true, provider: 'resend', externalId: 'em' } } },
    sms: { name: 'fake-sms', send: async (m) => { calls.push({ channel: 'sms', ...m }); return { ok: true, provider: 'twilio', externalId: 'SM' } } },
  }
}
const run = (m, p, now, opts) => engine.processCampaignSteps({ db: m.db, email: p.email, sms: p.sms, now: () => now, appUrl: 'https://hub.example.com' }, opts)
const stepOf = (m, sendId) => (m.T.message_sends.find((s) => s.id === sendId) || {}).step_id
const sentSteps = (m, p) => p.calls.map((c) => stepOf(m, c.sendId))
const all = (xs, v) => xs.length > 0 && xs.every((x) => x === v)

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })

// ── sign-up fixtures ──
const CONTACT = 'cccccccc-0000-4000-8000-000000000001'
const smsGrant = { channel: 'sms', kind: 'marketing', text: 'Text me reminders.', shown_as: 'checkbox', ref: 'sms' }
const emailGrant = { channel: 'email', kind: 'marketing', text: 'Emails.', shown_as: 'notice', ref: 'n' }
const signupDb = ({ hub = { sms_campaign_id: CAMP }, camp = {}, contact = {}, rpc, table } = {}) => memDb({
  org_settings: hub === undefined ? [] : [{ org_id: ORG, setting_key: 'hub_cyy', setting_value: hub }],
  funnel_campaigns: [{ id: CAMP, org_id: ORG, status: 'active', live_enabled: true, ...camp }],
  contacts: [{ id: CONTACT, org_id: ORG, email: 'lee@example.com', tags: [], ...contact }],
}, {
  rpc: (name, args, T) => {
    if (rpc) { const r = rpc(name, args); if (r) return r }
    if (name === 'enroll') {
      T.enrolled = T.enrolled || []
      const dup = T.enrolled.some((e) => e.p_contact === args.p_contact && e.p_source_key === args.p_source_key && e.p_event_id === args.p_event_id)
      T.enrolled.push(args)
      return { data: dup ? { enrolled: false, reason: 'duplicate_event' } : { enrolled: true }, error: null }
    }
    return null
  },
  table,
})
const kPlan = (grants, utm = '') => ({ problem: null, blockedBy: [], registeredStageId: 'S-REG',
  read: { rows: [{ line: 2, row: { email: 'lee@example.com', cyy_utm_source: utm }, phone: '+15555550100' }] },
  plans: [{ line: 2, contactId: CONTACT, create: null, attribution: null, tagsToAdd: [], tagsWritten: [], consent: grants, leadEvent: null, leadFill: null, place: false }] })
const klaviyo = (m, grants, utm) => K.writeImport(m.db, ORG, kPlan(grants, utm), null)
const meta = (m, grants, cyy = true) => M.writeMetaPlans(m.db, { orgId: ORG, registeredStageId: null }, [{ leadId: 'L1', formId: 'F1', formName: 'Form', cyy, match: 'matched', contactId: CONTACT,
  create: null, attribution: null, tagsToAdd: [], tagsWritten: [], consent: grants, leadEvent: null, leadFill: null, place: false, duplicate: false }],
  [{ mapped: { lead: { lead_id: 'L1', form_id: 'F1', platform: 'fb', created_time: '' } } }], null)
const enrollCalls = (m) => m.rpcs.filter((r) => r.name === 'enroll')

;(async () => {
  // S_BULK: 60 due at R4 at its time, 48 due at C2: each group all in one run
  {
    const p1 = providers(), m1 = memDb(seed({ n: 60, steps: cyySteps(), current: 8, due: at(-60) }))
    const o1 = await run(m1, p1, at(-60))
    const p2 = providers(), m2 = memDb(seed({ n: 48, steps: cyySteps(), current: 2, due: T0 }))
    await run(m2, p2, T0)
    const r4 = sentSteps(m1, p1), c2 = sentSteps(m2, p2)
    check('S_BULK', r4.length === 60 && all(r4, `step-${SEQ}-R4`) && new Set(p1.calls.map((c) => c.sendId)).size === 60
      && c2.length === 48 && all(c2, `step-${SEQ}-C2`), { r4: r4.length, c2: c2.length, outcomes: o1.length })
  }

  // S_PASSTHRU: 20 new enrollments (step 0, C1 off): C2 on the first run
  {
    const p = providers(), m = memDb(seed({ n: 20, steps: cyySteps(), current: 0, due: T0 }))
    const o = await run(m, p, T0)
    const c2 = sentSteps(m, p)
    const one = o.filter((x) => x.enrollment === 'se-0').map((x) => x.outcome)
    check('S_PASSTHRU', c2.length === 20 && all(c2, `step-${SEQ}-C2`) && JSON.stringify(one) === JSON.stringify(['advanced', 'skipped_inactive_advanced', 'sent_advanced']),
      { c2: c2.length, one })
  }

  // S_CAP: 30 switched-off steps, then a text: at most MAX_STEPS_PER_RUN steps and no send in one run
  {
    const steps = Array.from({ length: 30 }, (_, i) => step('seq-cap', i + 1, `Z${i + 1}`, 'sms', 'delay', null, true, 'never', 0, UNSUPPORTED))
      .concat([step('seq-cap', 31, 'T', 'sms', 'delay', null, true, 'Hello. Reply STOP to opt out.')])
    const p = providers(), m = memDb(seed({ steps, seq: 'seq-cap', current: 1 }))
    const o = await run(m, p, T0)
    check('S_CAP', p.calls.length === 0 && o.length >= 1 && o.length <= engine.MAX_STEPS_PER_RUN && engine.MAX_STEPS_PER_RUN === 20
      && m.T.sequence_enrollments[0].current_step <= 21,
      { calls: p.calls.length, outcomes: o.length, step: m.T.sequence_enrollments[0].current_step })
  }

  // S_ONCE: another campaign, two texts with no delay; batch size 1 so the run reads several batches
  {
    const steps = [step('seq-o', 1, 'A', 'sms', 'delay', null, true, 'First. Reply STOP to opt out.'), step('seq-o', 2, 'B', 'sms', 'delay', null, true, 'Second. Reply STOP to opt out.')]
    const p = providers(), m = memDb(seed({ n: 2, steps, seq: 'seq-o', current: 1, due: new Date(T0.getTime() - 600_000) }))
    await run(m, p, T0, { batch: 1 })
    const first = sentSteps(m, p)
    check('S_ONCE', first.length >= 1 && all(first, 'step-seq-o-A'), { first })
  }

  // S_DELAY: a switched-off step, then a text 60 minutes later
  {
    const steps = [step('seq-d', 1, 'RULE', 'sms', 'delay', null, true, 'never', 0, UNSUPPORTED), step('seq-d', 2, 'LATER', 'sms', 'delay', null, true, 'Later. Reply STOP to opt out.', 60)]
    const p = providers(), m = memDb(seed({ steps, seq: 'seq-d', current: 1 }))
    await run(m, p, T0)
    const early = p.calls.length
    const next = m.T.sequence_enrollments[0].next_step_at
    await run(m, p, new Date(T0.getTime() + 30 * 60_000))
    const mid = p.calls.length
    await run(m, p, new Date(T0.getTime() + 61 * 60_000))
    check('S_DELAY', early === 0 && next === new Date(T0.getTime() + 60 * 60_000).toISOString() && mid === 0 && p.calls.length === 1, { early, next, mid, after: p.calls.length })
  }

  // S_DRIVE_ONE: a test drive moves one step per run
  {
    const steps = [step('seq-t', 1, 'RULE', 'sms', 'delay', null, true, 'never', 0, UNSUPPORTED), step('seq-t', 2, 'ON', 'sms', 'delay', null, true, 'On. Reply STOP to opt out.')]
    const p = providers(), m = memDb(seed({ steps, seq: 'seq-t', current: 1, sourceKey: 'manual:test_drive' }))
    const o1 = await run(m, p, T0)
    const c1 = p.calls.length
    const o2 = await run(m, p, new Date(T0.getTime() + 300_000))
    check('S_DRIVE_ONE', c1 === 0 && o1.length === 1 && o1[0].outcome === 'skipped_rules_unsupported_advanced' && p.calls.length === 1 && o2.length === 1,
      { o1: o1.map((x) => x.outcome), o2: o2.map((x) => x.outcome), c1 })
  }

  // S_BUDGET: the clock jumps 20 s per read; the budget (35 s) admits one batch
  {
    const p = providers(), m = memDb(seed({ n: 60, steps: cyySteps(), current: 2, due: T0 }))
    let t = 0
    const o = await run(m, p, T0, { batch: 10, clock: () => (t += 20_000) })
    const untouched = m.T.sequence_enrollments.filter((e) => e.current_step === 2 && e.next_step_at === T0.toISOString()).length
    check('S_BUDGET', o.length === 10 && p.calls.length === 10 && untouched === 50, { outcomes: o.length, calls: p.calls.length, untouched })
  }

  // S_WAVES: never one person twice in a wave
  {
    const w = engine.waves([{ contact_id: 'a', n: 1 }, { contact_id: 'a', n: 2 }, { contact_id: 'b', n: 3 }, { contact_id: 'a', n: 4 }, { contact_id: 'c', n: 5 }], 5)
    const ok = w.every((g) => new Set(g.map((x) => x.contact_id)).size === g.length && g.length <= 5) && w.flat().length === 5
    const wide = engine.waves(Array.from({ length: 12 }, (_, i) => ({ contact_id: `p${i}` })), 5).map((g) => g.length)
    check('S_WAVES', ok && JSON.stringify(wide) === '[5,5,2]', { w: w.map((g) => g.map((x) => x.n)), wide })
  }

  // S_SIGNUP: the G8 call after an SMS marketing grant, once; nothing for email or service; Meta Choose Your Year only
  {
    const m = signupDb()
    const r1 = await klaviyo(m, [emailGrant, smsGrant])
    const r2 = await klaviyo(m, [smsGrant])
    const calls = enrollCalls(m)
    const args = calls[0] && calls[0].args
    const exact = !!args && args.p_contact === CONTACT && args.p_campaign === CAMP && args.p_source_key === 'manual:cyy_sms_2026_12' && args.p_event_id === CONTACT
    const svc = signupDb(); await klaviyo(svc, [emailGrant, { ...smsGrant, kind: 'service' }])
    const mc = signupDb(); const mr = await meta(mc, [smsGrant])
    const mo = signupDb(); await meta(mo, [smsGrant], false)
    check('S_SIGNUP', exact && calls.length === 2 && r1.smsEnrolled === 1 && r2.smsEnrolled === 0 && !r1.errors.length
      && !enrollCalls(svc).length && enrollCalls(mc).length === 1 && mr.smsEnrolled === 1 && !enrollCalls(mo).length,
      { calls: calls.length, exact, r1: r1.smsEnrolled, r2: r2.smsEnrolled, svc: enrollCalls(svc).length, meta: enrollCalls(mc).length, other: enrollCalls(mo).length })
  }

  // S_SIGNUP_OFF: no setting, a malformed one, a paused campaign, live_enabled off, another org
  {
    const cases = [{ hub: {} }, { hub: { sms_campaign_id: 'not-a-uuid' } }, { camp: { status: 'paused' } }, { camp: { live_enabled: false } }, { camp: { org_id: OTHER_ORG } }]
    const got = []
    for (const c of cases) { const m = signupDb(c); const r = await CY.cyySmsEnroller(m.db, ORG)(CONTACT); got.push(`${r}:${enrollCalls(m).length}`) }
    check('S_SIGNUP_OFF', JSON.stringify(got) === JSON.stringify(['no_setting:0', 'setting_malformed:0', 'campaign_off:0', 'campaign_off:0', 'campaign_off:0']), { got })
  }

  // S_SIGNUP_TESTS: staff domain, test_emails, utm_source test, quarantined
  {
    const got = []
    for (const [c, utm] of [[{ contact: { email: 'cam@neuroprogeny.com' } }, ''], [{ hub: { sms_campaign_id: CAMP, test_emails: ['lee@example.com'] } }, ''], [{}, 'test'],
      [{ contact: { tags: ['quarantine:test-record'] } }, '']]) {
      const m = signupDb(c); const r = await CY.cyySmsEnroller(m.db, ORG)(CONTACT, { utmSource: utm }); got.push(`${r}:${enrollCalls(m).length}`)
    }
    check('S_SIGNUP_TESTS', JSON.stringify(got) === JSON.stringify(['staff_test:0', 'staff_test:0', 'staff_test:0', 'quarantined:0']), { got })
  }

  // S_SIGNUP_FAILSAFE: an enroll error, then a setting read error: the writers carry on
  {
    const res = []
    try {
      const a = signupDb({ rpc: (n) => (n === 'enroll' ? { data: null, error: { code: 'P0001' } } : null) })
      res.push(await CY.cyySmsEnroller(a.db, ORG)(CONTACT) === 'error')
      const b = signupDb({ table: (t, ops) => (t === 'org_settings' && !ops.some((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0])) ? { data: null, error: { code: '57014' } } : undefined) })
      res.push(await CY.cyySmsEnroller(b.db, ORG)(CONTACT) === 'error')
      const c = signupDb({ table: (t) => (t === 'contacts' ? Promise.reject(new Error('network')) : undefined) })
      res.push(await CY.cyySmsEnroller(c.db, ORG)(CONTACT) === 'error')
    } catch (e) { res.push(`threw ${e && e.message}`) }
    check('S_SIGNUP_FAILSAFE', res.length === 3 && res.every((x) => x === true), { res })
  }

  H.report(rows, active, RED_OF, () => fs.rmSync(out, { recursive: true, force: true }))
})().catch((e) => { console.error(e); fs.rmSync(out, { recursive: true, force: true }); process.exit(2) })
