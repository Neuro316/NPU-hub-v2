#!/usr/bin/env node
// scripts/marketing/sms-guard-tamper.cjs   (hub-campaigns inbox 021 and 022: the engine reads the step columns)
//
// Runs the real engine (src/lib/marketing/engine.ts), the real step rules (live-show.ts) and the real held-step Send
// (approval.ts) against an in-memory database with a recording gate, claim and providers. No network, nothing sent.
// Checks, each written from what it is for before any run, each on its own fixture:
//   S_CYY       the Choose Your Year sequence (16 steps) with only C2, R2, R4 and R5 active: over the whole run only
//               those four reach the provider, each once, each a text; no email step is ever gated or claimed
//   S_INACTIVE  a switched-off email step is never gated, claimed or sent; it is skipped (skipped_inactive) and the
//               next step runs
//   S_WAIT      an anchored step before its time waits for start_at + offset (next_step_at set to it, nothing gated);
//               at its time it is sent once
//   S_PASSED    an anchored step more than the grace past its time is skipped, never sent late; so is one the gate
//               deferred (quiet hours) past the grace
//   S_RULES     a step with a rule nothing runs yet (exclude, attendance, wait_for) is skipped, not sent to everyone;
//               a repeat_after step is skipped; all_registrants and requires_sms_consent run
//   S_JOIN      {{join_url}}: the contact's own Zoom link first, else hub_cyy.join_url; unset, or a host that is not
//               zoom.us, skips the step (join_url_unset) and nothing goes out with a blank link
//   S_BOOK      {{booking_url}} only on the University host (another host skips: booking_url_unset); {{replay_url}}
//               unset skips (replay_url_unset)
//   S_HELDOFF   a held step whose step was switched off after it was held is never sent from Send: nothing to the
//               provider, the draft closed, the person moved on
//   S_TESTDRIVE a test drive runs the anchored texts at once (no waiting, no passed-skip), each once, in order.
//               Its fixture holds only active steps; switched-off steps are S_INACTIVE's and S_CYY's
//
//   keepinactive  planStep no longer skips a switched-off step               {S_CYY, S_INACTIVE}
//   nowait        an anchored step no longer waits for its time              {S_WAIT}
//   sendlate      a passed anchored step is no longer skipped                {S_PASSED}
//   anyrule       every step rule counts as understood                       {S_RULES}
//   blankjoin     an unresolved {{join_url}} no longer skips the step        {S_JOIN}
//   anyhost       {{booking_url}} accepts any https host                     {S_BOOK}
//   sendheldoff   Send no longer checks that the step is still on            {S_HELDOFF}
//   drivewaits    a test drive treats anchored steps like a real enrollment  {S_TESTDRIVE}
// TAMPER=1 reddens the sum (9).
const fs = require('fs')
const H = require('../agent/lib/harness.cjs')

const E = 'lib/marketing/engine.ts', L = 'lib/marketing/live-show.ts', A = 'lib/marketing/approval.ts'
const TAMPERS = {
  keepinactive: [[L, "  if (step.is_active === false) return { action: 'skip', reason: 'inactive' }\n", '']],
  nowait: [[L, "    if (now.getTime() < due) return { action: 'wait', until: new Date(due).toISOString() }\n", '']],
  sendlate: [[L, "    if (now.getTime() > due + ANCHOR_GRACE_MINUTES * 60_000) return { action: 'skip', reason: 'anchor_passed' }\n", '']],
  anyrule: [[L, 'export function rulesUnderstood(raw: unknown): boolean {\n', 'export function rulesUnderstood(raw: unknown): boolean {\n  return true\n']],
  blankjoin: [[L, "    else problem = problem ?? 'join_url_unset'\n", '']],
  anyhost: [[L, 'export const bookingUrlForLiveShow = (v: string | null) => safeUrl(v, BOOKING_HOST)', 'export const bookingUrlForLiveShow = (v: string | null) => safeUrl(v)']],
  sendheldoff: [[A, '  if ((step as any)?.is_active === false) {', '  if (false) {']],
  drivewaits: [[E, '  const plan = planStep(step, anchor, now, testDrive)', '  const plan = planStep(step, anchor, now, false)']],
}
const RED_OF = { keepinactive: ['S_CYY', 'S_INACTIVE'], nowait: ['S_WAIT'], sendlate: ['S_PASSED'], anyrule: ['S_RULES'], blankjoin: ['S_JOIN'],
  anyhost: ['S_BOOK'], sendheldoff: ['S_HELDOFF'], drivewaits: ['S_TESTDRIVE'] }
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-smsguard')
const load = H.install(out, {})
process.env.HUB_UNSUBSCRIBE_SECRET = 'u'.repeat(48)
const engine = load(E), approval = load(A), held = load('lib/marketing/held.ts')

const ORG = '00000000-0000-0000-0000-000000000001', CAMP = 'camp-cyy', SEQ = 'seq-cyy', CONTACT = 'contact-1', USER = 'user-1'
const START = '2026-12-15T12:00:00-05:00'
const START_MS = Date.parse(START)
const ZOOM = 'https://us06web.zoom.us/j/82760910631'
const UNI = 'https://university.neuroprogeny.com/book/discovery'
const T0 = new Date('2026-12-11T15:00:00.000Z')   // Fri Dec 11, 10:00 AM ET
const at = (offsetMin) => new Date(START_MS + offsetMin * 60_000)

const val = (row, key) => row[key]
function memDb(seed, gate = () => ({ decision: 'allow', mode: 'live', reason: 'passed' })) {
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
      if (name === 'gate_check') return { data: { step: 'done', to_address: args.p_channel === 'sms' ? '+18285550100' : 'person@example.com', consent_event_id: null, contact_id: args.p_contact, ...gate(args) }, error: null }
      if (name === 'claim_send') {
        const id = `send-${T.message_sends.length + 1}`
        T.message_sends.push({ id, status: args.p_mode === 'live' ? 'sending' : 'dry_run', contact_id: args.p_contact, channel: args.p_channel, kind: args.p_kind, dedupe_key: args.p_dedupe_key, step_id: args.p_step_id })
        return { data: id, error: null }
      }
      return { data: null, error: null }
    },
    table: (table, ops, mode) => {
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

const step = (order, key, channel, timing, offset, active, rules, body) => ({
  id: `step-${key}`, sequence_id: SEQ, step_order: order, step_key: key, channel, kind: 'marketing', step_type: 'message', delay_minutes: 0,
  subject: channel === 'email' ? `${key} subject` : null, body, timing, anchor_setting: timing === 'anchor_offset' ? 'hub_cyy' : null,
  anchor_offset_minutes: offset, step_rules: rules, is_active: active, cap_exempt: true,
})
const SMS = { audience: 'all_registrants', requires_sms_consent: true }
const EX = { exclude: ['discovery_booked_or_later', 'existing_client'] }
/** The hub_253 sequence; only the keys in `on` are active. */
const cyySteps = (on) => [
  step(1, 'C1', 'email', 'at_registration', null, on.includes('C1'), { audience: 'all_registrants', attach_ics: true, late_join: 'always' }, '<p>You are in. {{join_url}}</p>'),
  step(2, 'C2', 'sms', 'at_registration', null, on.includes('C2'), SMS, "Cameron at Neuro Progeny: you're in for Choose Your Year, Tue Dec 15, 12pm ET. Your link: {{join_url}}. Reply STOP to opt out."),
  step(3, 'N1a', 'email', 'anchor_offset', -17400, on.includes('N1a'), { ...EX, registered_at_or_before_offset_minutes: -8640 }, '<p>N1 {{join_url}}</p>'),
  step(4, 'N1b', 'email', 'anchor_offset', -7320, on.includes('N1b'), { ...EX, registered_at_or_before_offset_minutes: -8640 }, '<p>N1 {{join_url}}</p>'),
  step(5, 'R1', 'email', 'anchor_offset', -1560, on.includes('R1'), { audience: 'all_registrants' }, '<p>R1 {{join_url}}</p>'),
  step(6, 'R2', 'sms', 'anchor_offset', -1080, on.includes('R2'), SMS, 'Neuro Progeny: Tomorrow 12pm ET: Choose Your Year, live with Cameron. Link: {{join_url}} Reply STOP to opt out.'),
  step(7, 'R3', 'email', 'anchor_offset', -240, on.includes('R3'), { audience: 'all_registrants' }, '<p>R3 {{join_url}}</p>'),
  step(8, 'R4', 'sms', 'anchor_offset', -60, on.includes('R4'), SMS, 'Neuro Progeny: One hour: Choose Your Year starts at 12pm ET. {{join_url}} Reply STOP to opt out.'),
  step(9, 'R5', 'sms', 'anchor_offset', -2, on.includes('R5'), SMS, "Neuro Progeny: We're live now. Come on in: {{join_url}}"),
  step(10, 'P1', 'email', 'anchor_offset', 120, on.includes('P1'), { ...EX, wait_for: 'attendance_import', attendance: 'attended' }, '<p>P1 {{replay_url}} {{booking_url}}</p>'),
  step(11, 'P2', 'email', 'anchor_offset', 120, on.includes('P2'), { ...EX, wait_for: 'attendance_import', attendance: 'missed' }, '<p>P2 {{replay_url}} {{booking_url}}</p>'),
  step(12, 'P3', 'sms', 'anchor_offset', 120, on.includes('P3'), { ...EX, wait_for: 'attendance_import', attendance: 'attended_or_missed', requires_sms_consent: true, cap_channel: 'sms' }, 'Thanks: {{replay_url}}. Book: {{booking_url}}'),
  step(13, 'P1b', 'email', 'anchor_offset', 1260, on.includes('P1b'), { ...EX, only_if_fallback_sent_in: ['P1', 'P2'] }, null),
  step(14, 'F1', 'email', 'anchor_offset', 2760, on.includes('F1'), EX, '<p>F1 {{booking_url}}</p>'),
  step(15, 'F2', 'email', 'anchor_offset', 8520, on.includes('F2'), EX, '<p>F2 {{booking_url}}</p>'),
  step(16, 'X', 'email', 'repeat_after', null, on.includes('X'), { ...EX, after_step: 'F2', every_minutes: 10080 }, null),
]
const flags = { engine: 'on', gate_live_sends: 'on', provider_email: 'on', provider_sms: 'on' }
function seed({ steps, sourceKey = 'manual:cyy_sms_2026_12', cyy = { start_at: START, join_url: ZOOM, replay_url: '' }, attribution = null, booking = UNI, sendMode = 'auto', current = 0 }) {
  return {
    sequence_enrollments: [{ id: 'se-1', sequence_id: SEQ, contact_id: CONTACT, current_step: current, status: 'active', next_step_at: T0.toISOString(), campaign_enrollment_id: 'ce-1' }],
    campaign_enrollments: [{ id: 'ce-1', status: 'active', campaign_id: CAMP, org_id: ORG, contact_id: CONTACT, enrolled_at: T0.toISOString(), source_key: sourceKey }],
    funnel_campaigns: [{ id: CAMP, org_id: ORG, status: 'active', name: 'Choose Your Year Dec 15', entry_pipeline_id: null, entry_stage_id: null, send_mode: sendMode,
      goal: { live_show: { anchor_setting: 'hub_cyy', late_join: 'skip_passed_steps' } } }],
    org_settings: [{ org_id: ORG, setting_key: 'hub_marketing_flags', setting_value: flags },
      ...(cyy ? [{ org_id: ORG, setting_key: 'hub_cyy', setting_value: cyy }] : []),
      ...(booking ? [{ org_id: ORG, setting_key: 'discovery_booking_url', setting_value: { url: booking } }] : [])],
    sequence_steps: steps,
    contacts: [{ id: CONTACT, org_id: ORG, first_name: 'Shane', last_name: 'Test', email: 'person@example.com', phone: '+18285550100' }],
    contact_attribution: attribution ? [{ contact_id: CONTACT, zoom_join_url: attribution }] : [],
    organizations: [{ id: ORG, name: 'Neuro Progeny' }],
    message_sends: [], hub_drafts: [], contact_timeline: [], conversations: [],
  }
}
function providers(clock) {
  const calls = []
  return {
    calls,
    email: { name: 'fake-email', send: async (m) => { calls.push({ channel: 'email', at: clock.now.toISOString(), ...m }); return { ok: true, provider: 'resend', externalId: 'em' } } },
    sms: { name: 'fake-sms', send: async (m) => { calls.push({ channel: 'sms', at: clock.now.toISOString(), ...m }); return { ok: true, provider: 'twilio', externalId: 'SM' } } },
  }
}
/** Runs the engine like the 5-minute cron until `until`, jumping the clock to the next due enrollment. */
async function runUntil(m, p, clock, until, maxPasses = 200) {
  const outcomes = []
  for (let i = 0; i < maxPasses; i++) {
    const r = await engine.processCampaignSteps({ db: m.db, email: p.email, sms: p.sms, now: () => clock.now, appUrl: 'https://hub.example.com' })
    outcomes.push(...r.map((x) => x.outcome))
    if (r.length) continue
    const next = m.T.sequence_enrollments.filter((e) => e.status === 'active' && e.next_step_at).map((e) => Date.parse(e.next_step_at)).sort((a, b) => a - b)[0]
    if (!next || next > until.getTime()) break
    clock.now = new Date(Math.max(next, clock.now.getTime() + 60_000))
  }
  return outcomes
}
const stepOf = (m, sendId) => (m.T.message_sends.find((s) => s.id === sendId) || {}).step_id
const gatedChannels = (m) => m.rpcs.filter((r) => r.name === 'gate_check').map((r) => r.args.p_channel)

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })

;(async () => {
  // S_CYY: the whole run, only C2, R2, R4, R5 reach the provider, each once
  {
    const clock = { now: T0 }
    const m = memDb(seed({ steps: cyySteps(['C2', 'R2', 'R4', 'R5']) }))
    const p = providers(clock)
    await runUntil(m, p, clock, at(20000))
    const sent = p.calls.map((c) => stepOf(m, c.sendId))
    check('S_CYY', JSON.stringify(sent) === JSON.stringify(['step-C2', 'step-R2', 'step-R4', 'step-R5']) && p.calls.every((c) => c.channel === 'sms')
      && !gatedChannels(m).includes('email') && !m.T.message_sends.some((s) => s.channel === 'email') && m.T.sequence_enrollments[0].status === 'completed',
      { sent, gated: gatedChannels(m), status: m.T.sequence_enrollments[0].status })
  }

  // S_INACTIVE: a switched-off email step, then an active text
  {
    const clock = { now: T0 }
    const steps = [step(1, 'E1', 'email', 'delay', null, false, {}, '<p>Hello</p>'), step(2, 'T1', 'sms', 'at_registration', null, true, SMS, 'Neuro Progeny: hi. Reply STOP to opt out.')]
    const m = memDb(seed({ steps }))
    const p = providers(clock)
    const outs = await runUntil(m, p, clock, new Date(T0.getTime() + 3600_000))
    check('S_INACTIVE', outs.includes('skipped_inactive_advanced') && !gatedChannels(m).includes('email') && !m.T.message_sends.some((s) => s.channel === 'email')
      && p.calls.length === 1 && p.calls[0].channel === 'sms' && stepOf(m, p.calls[0].sendId) === 'step-T1', { outs, calls: p.calls.length, gated: gatedChannels(m) })
  }

  // S_WAIT: one anchored text, enrolled days before it
  {
    const clock = { now: T0 }
    const m = memDb(seed({ steps: [step(1, 'R2', 'sms', 'anchor_offset', -1080, true, SMS, 'Neuro Progeny: Tomorrow. {{join_url}} Reply STOP to opt out.')] }))
    const p = providers(clock)
    // enrolled days before: the step is found not due, so the enrollment waits for start_at + offset
    const outs = await runUntil(m, p, clock, at(-1081))
    const waited = m.T.sequence_enrollments[0].next_step_at === at(-1080).toISOString() && p.calls.length === 0 && m.rpcs.filter((r) => r.name === 'gate_check').length === 0
    await runUntil(m, p, clock, at(-1070))
    check('S_WAIT', waited && outs.includes('waiting_anchor') && p.calls.length === 1
      && Date.parse(p.calls[0].at) >= at(-1080).getTime() && Date.parse(p.calls[0].at) < at(-1080 + 30).getTime(),
      { waited, next: m.T.sequence_enrollments[0].next_step_at, calls: p.calls.map((c) => c.at), outs })
  }

  // S_PASSED: enrolled after R2's time plus grace; and a quiet-hours deferral past the grace
  {
    const clock = { now: at(-1080 + 45) }
    const s1 = memDb(seed({ steps: [step(1, 'R2', 'sms', 'anchor_offset', -1080, true, SMS, 'Neuro Progeny: Tomorrow. {{join_url}}')] }))
    s1.T.sequence_enrollments[0].next_step_at = clock.now.toISOString()
    const p1 = providers(clock)
    const o1 = await runUntil(s1, p1, clock, at(-900))
    let first = true
    const clock2 = { now: at(-2) }
    const s2 = memDb(seed({ steps: [step(1, 'R5', 'sms', 'anchor_offset', -2, true, SMS, "Neuro Progeny: We're live now. {{join_url}}")] }),
      () => (first ? (first = false, { decision: 'defer', mode: 'live', reason: 'outside_send_window', retry_at: at(240).toISOString() }) : { decision: 'allow', mode: 'live', reason: 'passed' }))
    s2.T.sequence_enrollments[0].next_step_at = clock2.now.toISOString()
    const p2 = providers(clock2)
    const o2 = await runUntil(s2, p2, clock2, at(600))
    check('S_PASSED', p1.calls.length === 0 && o1.includes('skipped_anchor_passed_completed') && p2.calls.length === 0 && o2.includes('defer_outside_send_window')
      && o2.includes('skipped_anchor_passed_completed'), { o1, o2, c1: p1.calls.length, c2: p2.calls.length })
  }

  // S_RULES: a P3-like rule set and a repeat step are skipped; an understood rule set runs
  {
    const clock = { now: at(130) }
    const steps = [
      step(1, 'P3', 'sms', 'anchor_offset', 120, true, { ...EX, wait_for: 'attendance_import', attendance: 'attended_or_missed', requires_sms_consent: true, cap_channel: 'sms' }, 'P3 text'),
      step(2, 'X', 'sms', 'repeat_after', null, true, {}, 'repeat text'),
      step(3, 'OK', 'sms', 'at_registration', null, true, SMS, 'Neuro Progeny: ok. Reply STOP to opt out.'),
    ]
    const m = memDb(seed({ steps }))
    m.T.sequence_enrollments[0].next_step_at = clock.now.toISOString()
    const p = providers(clock)
    const outs = await runUntil(m, p, clock, at(200))
    check('S_RULES', outs.includes('skipped_rules_unsupported_advanced') && outs.includes('skipped_repeat_unsupported_advanced') && p.calls.length === 1
      && stepOf(m, p.calls[0].sendId) === 'step-OK', { outs, calls: p.calls.length })
  }

  // S_JOIN: own link first, else the shared link; unset or a non-Zoom host skips, never a blank
  {
    const body = 'Neuro Progeny: Your link: {{join_url}} Reply STOP to opt out.'
    const one = async (opts) => {
      const clock = { now: T0 }
      const m = memDb(seed({ steps: [step(1, 'C2', 'sms', 'at_registration', null, true, SMS, body)], ...opts }))
      const p = providers(clock)
      const outs = await runUntil(m, p, clock, new Date(T0.getTime() + 3600_000))
      return { outs, calls: p.calls, sends: m.T.message_sends }
    }
    const own = await one({ attribution: 'https://us06web.zoom.us/w/82760910631?tk=abc' })
    const shared = await one({})
    const unset = await one({ cyy: { start_at: START, replay_url: '' } })
    const badHost = await one({ cyy: { start_at: START, join_url: 'https://evil.example.com/j/1' } })
    check('S_JOIN', own.calls.length === 1 && own.calls[0].body.includes('https://us06web.zoom.us/w/82760910631?tk=abc')
      && shared.calls.length === 1 && shared.calls[0].body.includes(ZOOM)
      && unset.calls.length === 0 && unset.outs.includes('skipped_join_url_unset_completed') && unset.sends[0]?.skip_reason === 'join_url_unset'
      && badHost.calls.length === 0 && badHost.outs.includes('skipped_join_url_unset_completed'),
      { own: own.calls.map((c) => c.body), shared: shared.calls.length, unset: [unset.calls.length, unset.outs], bad: [badHost.calls.length, badHost.outs] })
  }

  // S_BOOK: booking link only on the University host; an unset replay link skips
  {
    const one = async (opts, body) => {
      const clock = { now: T0 }
      const m = memDb(seed({ steps: [step(1, 'B', 'sms', 'at_registration', null, true, SMS, body)], ...opts }))
      const p = providers(clock)
      const outs = await runUntil(m, p, clock, new Date(T0.getTime() + 3600_000))
      return { outs, calls: p.calls }
    }
    const uni = await one({}, 'Neuro Progeny: Book: {{booking_url}} Reply STOP to opt out.')
    const other = await one({ booking: 'https://api.leadconnectorhq.com/widget/booking/abc' }, 'Neuro Progeny: Book: {{booking_url}} Reply STOP to opt out.')
    const noReplay = await one({}, 'Neuro Progeny: Replay: {{replay_url}} Reply STOP to opt out.')
    check('S_BOOK', uni.calls.length === 1 && uni.calls[0].body.includes(UNI) && other.calls.length === 0 && other.outs.includes('skipped_booking_url_unset_completed')
      && noReplay.calls.length === 0 && noReplay.outs.includes('skipped_replay_url_unset_completed'),
      { uni: uni.calls.length, other: [other.calls.length, other.outs], noReplay: noReplay.outs })
  }

  // S_HELDOFF: held in review, then the step is switched off, then Send
  {
    const clock = { now: T0 }
    const steps = [step(1, 'C2', 'sms', 'at_registration', null, true, SMS, 'Neuro Progeny: Your link: {{join_url}} Reply STOP to opt out.'),
      step(2, 'T2', 'sms', 'at_registration', null, true, SMS, 'Neuro Progeny: second. Reply STOP to opt out.')]
    const m = memDb(seed({ steps, sendMode: 'review', current: 1 }))
    const p = providers(clock)
    const [r] = await engine.processCampaignSteps({ db: m.db, email: p.email, sms: p.sms, now: () => clock.now, appUrl: 'https://hub.example.com' })
    const draft = m.T.hub_drafts[0]
    m.T.sequence_steps[0].is_active = false
    const res = draft ? await approval.sendHeld({ db: m.db, email: p.email, sms: p.sms, now: () => clock.now, appUrl: 'https://hub.example.com' }, draft.id, { userId: USER, orgIds: [ORG] }) : null
    const se = m.T.sequence_enrollments[0]
    check('S_HELDOFF', r?.outcome === 'held_for_review' && !!draft && p.calls.length === 0 && res && res.status === 409 && draft.status !== 'pending' && draft.status !== 'sent'
      && se.current_step === 2 && m.T.message_sends[0]?.skip_reason === 'step_inactive',
      { held: r?.outcome, calls: p.calls.length, res: res && res.status, draft: draft && draft.status, step: se.current_step, skip: m.T.message_sends[0]?.skip_reason })
  }

  // S_TESTDRIVE: a test drive runs the anchored texts at once (only active steps in this fixture)
  {
    const clock = { now: T0 }
    const m = memDb(seed({ steps: cyySteps(['C2', 'R2', 'R4', 'R5']).filter((x) => x.is_active), sourceKey: 'manual:test_drive' }))
    const p = providers(clock)
    await runUntil(m, p, clock, new Date(T0.getTime() + 6 * 3600_000))
    const sent = p.calls.map((c) => stepOf(m, c.sendId))
    check('S_TESTDRIVE', JSON.stringify(sent) === JSON.stringify(['step-C2', 'step-R2', 'step-R4', 'step-R5']) && p.calls.every((c) => Date.parse(c.at) < T0.getTime() + 6 * 3600_000)
      , { sent, at: p.calls.map((c) => c.at) })
  }

  H.report(rows, active, RED_OF, () => fs.rmSync(out, { recursive: true, force: true }))
})().catch((e) => { console.error(e); fs.rmSync(out, { recursive: true, force: true }); process.exit(2) })
