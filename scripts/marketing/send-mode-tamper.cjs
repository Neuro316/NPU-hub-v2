#!/usr/bin/env node
// scripts/marketing/send-mode-tamper.cjs   (hub-ops inbox 005 Part B: a campaign in review holds each live step)
//
// Runs the real engine (src/lib/marketing/engine.ts), the real hold and approval (held.ts, approval.ts), the real
// Conversations end (touchpoints/text-state.ts) and the real #np-follow-ups list (touchpoints/run.ts campaignItems)
// against an in-memory database, with a recording send gate, claim and providers. Checks, from intent:
//   M_HOLD     send_mode 'review': a live step is not sent. One pending campaign_step draft holds the person's rendered
//              copy (name merged, the STOP line), the send row is skipped held_for_review, the enrollment waits on the
//              step (next_step_at null, same step) and the next engine pass does nothing
//   M_DEFAULT  a missing or unknown send_mode is review, never auto; only 'auto' is auto; an unreadable campaign is review
//   M_SEND     Send: one provider call with the held copy on the step's own send row, the row sent, the draft sent by
//              that person, the enrollment on its next step; a second Send is refused and sends nothing
//   M_RECHECK  Send runs the send gate again: deny sends nothing and closes the step (the person moves on); defer sends
//              nothing and leaves the step held
//   M_EXIT     Send runs the exit rules again: a person who left (a cancelled booking rule) is sent nothing and exits
//   M_SKIP     Not needed: nothing sent, the draft skipped with its one lesson, the enrollment on its next step
//   M_TEXT     a text sent from Conversations closes the held text as sent (changed or not), marks the send row
//              sent_by_person and moves the enrollment on
//   M_CONSENT  the held text is in the Conversations reply box, and it is NOT a reply to their text (no SMS consent
//              exemption)
//   M_SWEEP    a held step whose person has left the campaign is rejected, its enrollment completed, and it leaves the
//              reply box
//   M_POST     each held step is listed in #np-follow-ups once, with its link: a text to its conversation, an email
//              to the campaign page
//   M_AUTO     control: send_mode 'auto' sends as before (one provider call, no draft)
//   M_DRY      control: a dry run is unchanged (no draft, the step moves on)
//
//   nohold       the engine never holds                                    {M_HOLD}
//   autodefault  a missing send_mode means auto                            {M_DEFAULT}
//   noadvance    Send does not move the enrollment on                      {M_SEND}
//   nogate       Send ignores the gate's deny and defer                    {M_RECHECK}
//   noexit       Send skips the exit rules                                 {M_EXIT}
//   nolesson     Not needed writes no lesson                               {M_SKIP}
//   noclose      a Conversations text leaves the held text open            {M_TEXT}
//   consentfree  a held campaign text counts as a reply to their text      {M_CONSENT}
//   keepended    a held step stays live after its person left              {M_SWEEP}
//   relist       a listed held step is listed again                        {M_POST}
// TAMPER=1 reddens the sum (10).
const fs = require('fs')
const H = require('../agent/lib/harness.cjs')

const E = 'lib/marketing/engine.ts', HE = 'lib/marketing/held.ts', A = 'lib/marketing/approval.ts', TS = 'lib/touchpoints/text-state.ts', R = 'lib/touchpoints/run.ts'
const TAMPERS = {
  nohold: [[E, "    if (await campaignSendMode(db, camp.id) === 'review') {", '    if (false) {']],
  autodefault: [[HE, "export const sendModeOf = (v: unknown): SendMode => (v === 'auto' ? 'auto' : 'review')", "export const sendModeOf = (v: unknown): SendMode => (v === 'review' ? 'review' : 'auto')"]],
  noadvance: [[A, '    await advance(db, se, now, testDrive)\n    return ok({ sent: true, channel })', '    return ok({ sent: true, channel })']],
  nogate: [
    [A, "  if (g.decision === 'defer') return no(", '  if (false) return no('],
    [A, "  if (g.decision === 'deny') {", '  if (false) {'],
  ],
  noexit: [[A, '  const exit = testDrive ? null : await exitReason(db, { orgId: ce.org_id', '  const exit = true ? null : await exitReason(db, { orgId: ce.org_id']],
  nolesson: [[A, 'reviewed_by: actor.userId, lesson: NOT_NEEDED_LESSON, updated_at: at', 'reviewed_by: actor.userId, updated_at: at']],
  noclose: [[TS, '  out.held = await closeHeldTexts(db, orgId, contactId, now, sent)\n', '']],
  consentfree: [[TS, '  return d?.kind === TEXT_WAIT_KIND\n', "  return d?.kind === TEXT_WAIT_KIND || d?.kind === 'campaign_step'\n"]],
  keepended: [[HE, "(se as any).status === 'active' && (ce as any).status === 'active' && ", "(se as any).status === 'active' && "]],
  relist: [[R, '  const held = (await heldItems(db, orgId)).filter((h) => !h.listed)', '  const held = await heldItems(db, orgId)']],
}
const RED_OF = { nohold: ['M_HOLD'], autodefault: ['M_DEFAULT'], noadvance: ['M_SEND'], nogate: ['M_RECHECK'], noexit: ['M_EXIT'], nolesson: ['M_SKIP'],
  noclose: ['M_TEXT'], consentfree: ['M_CONSENT'], keepended: ['M_SWEEP'], relist: ['M_POST'] }
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-sendmode')
const load = H.install(out, { '@/lib/sms-split': { SMS_PART_MAX: 320 } })
process.env.HUB_UNSUBSCRIBE_SECRET = 'u'.repeat(48)
const engine = load(E), held = load(HE), approval = load(A), textState = load(TS), run = load(R)

const ORG = '00000000-0000-0000-0000-000000000001', CAMP = 'camp-1', SEQ = 'seq-1', CONTACT = 'contact-1', USER = 'user-1'
const NOW = new Date('2026-12-05T18:00:00.000Z')
const HUB = 'https://hub.example.com'
const SID = 'a0000000-0000-4000-8000-000000000001'   // a uuid: the unsubscribe token needs one

const val = (row, key) => {
  const m = /^(\w+)->>(\w+)$/.exec(key)
  return m ? (row[m[1]]?.[m[2]] == null ? null : String(row[m[1]][m[2]])) : row[key]
}
/** In-memory tables: eq/neq/is/not is/lt/lte/gt/gte/in (with a->>b keys), order, limit, insert, update, delete. */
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
        T.message_sends.push({ id, status: args.p_mode === 'live' ? 'sending' : 'dry_run', contact_id: args.p_contact, channel: args.p_channel, kind: args.p_kind, dedupe_key: args.p_dedupe_key, dry_run: args.p_mode !== 'live' })
        return { data: id, error: null }
      }
      if (name === 'hub_send_policy') return { data: { from_address: 'hello@neuroprogeny.com', from_domain: 'neuroprogeny.com', reply_to: 'hello@neuroprogeny.com' }, error: null }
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

const flags = { engine: 'on', gate_live_sends: 'on', provider_email: 'on', provider_sms: 'on' }
const seed = ({ sendMode = 'review', channel = 'sms', goal = {}, sourceKey = 'lifecycle:checkout_started' } = {}) => ({
  sequence_enrollments: [{ id: 'se-1', sequence_id: SEQ, contact_id: CONTACT, current_step: 1, status: 'active', next_step_at: '2026-12-05T17:00:00.000Z', campaign_enrollment_id: 'ce-1' }],
  campaign_enrollments: [{ id: 'ce-1', status: 'active', campaign_id: CAMP, org_id: ORG, contact_id: CONTACT, enrolled_at: '2026-12-05T17:00:00.000Z', source_key: sourceKey }],
  funnel_campaigns: [{ id: CAMP, org_id: ORG, status: 'active', name: 'Checkout recovery', entry_pipeline_id: null, entry_stage_id: null, goal, ...(sendMode === undefined ? {} : { send_mode: sendMode }) }],
  org_settings: [{ org_id: ORG, setting_key: 'hub_marketing_flags', setting_value: flags }],
  sequence_steps: [
    channel === 'sms'
      ? { id: 'step-1', sequence_id: SEQ, step_order: 1, channel: 'sms', kind: 'marketing', step_type: 'message', delay_minutes: 0, subject: null, body: 'Hi {{first_name}}, your seat is still held.' }
      : { id: 'step-1', sequence_id: SEQ, step_order: 1, channel: 'email', kind: 'marketing', step_type: 'message', delay_minutes: 0, subject: 'Your seat', body: '<p>Hi {{first_name}},</p><p>Your seat is still held.</p>' },
    { id: 'step-2', sequence_id: SEQ, step_order: 2, channel: 'email', kind: 'marketing', step_type: 'message', delay_minutes: 1440, subject: 'Second', body: '<p>Two.</p>' },
  ],
  contacts: [{ id: CONTACT, org_id: ORG, first_name: 'Cameron', last_name: 'Test', email: 'person@example.com', phone: '+18285550100' }],
  organizations: [{ id: ORG, name: 'Neuro Progeny' }],
  hub_booking_syncs: [{ contact_id: CONTACT, status: 'cancelled', first_synced_at: '2026-10-01T00:00:00.000Z' }],
  conversations: [], message_sends: [], hub_drafts: [], contact_timeline: [], hub_touchpoint_situations: [],
})
function providers() {
  const calls = []
  return {
    calls,
    email: { name: 'fake-email', send: async (m) => { calls.push({ channel: 'email', ...m }); return { ok: true, provider: 'resend', externalId: 'em-1' } } },
    sms: { name: 'fake-sms', send: async (m) => { calls.push({ channel: 'sms', ...m }); return { ok: true, provider: 'twilio', externalId: 'SM1' } } },
  }
}
const deps = (db, p) => ({ db, email: p.email, sms: p.sms, now: () => NOW, appUrl: HUB })
const actor = { userId: USER, orgIds: [ORG] }

/** A step held the way the engine holds it: its claimed send row, then held.holdStep. */
async function heldState(opts = {}, gate) {
  const m = memDb(seed(opts), gate)
  const channel = opts.channel ?? 'sms'
  const text = channel === 'sms' ? 'Hi Cameron, your seat is still held. Reply STOP to opt out.' : 'Hi Cameron,\n\nYour seat is still held.'
  m.T.message_sends.push({ id: SID, status: 'sending', contact_id: CONTACT, channel, kind: 'marketing', dedupe_key: 'campaign:camp-1:enr:ce-1:step:step-1',
    subject: channel === 'email' ? 'Your seat' : null, rendered_body: channel === 'email' ? '<p>Hi Cameron,</p><p>Your seat is still held.</p>' : text, dry_run: false })
  m.T.sequence_enrollments[0].next_step_at = '2026-12-05T18:10:00.000Z'
  const draftId = await held.holdStep(m.db, { orgId: ORG, contactId: CONTACT, sendId: SID, channel, kind: 'marketing', subject: channel === 'email' ? 'Your seat' : null, text,
    sequenceEnrollmentId: 'se-1', campaignId: CAMP, campaignEnrollmentId: 'ce-1', stepId: 'step-1', stepOrder: 1, testDrive: false }, NOW)
  return { ...m, draftId, text }
}

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })

;(async () => {
  // M_HOLD
  {
    const m = memDb(seed({ sendMode: 'review' }))
    const p = providers()
    const [r] = await engine.processCampaignSteps(deps(m.db, p))
    const d = m.T.hub_drafts[0] ?? {}
    const s = m.T.message_sends[0] ?? {}
    const se = m.T.sequence_enrollments[0]
    const again = await engine.processCampaignSteps(deps(m.db, p))
    check('M_HOLD', r.outcome === 'held_for_review' && p.calls.length === 0 && m.T.hub_drafts.length === 1 && d.kind === 'campaign_step' && d.status === 'pending'
      && d.source_table === 'message_sends' && d.source_id === s.id && d.channel === 'sms' && /^Hi Cameron, your seat/.test(d.body ?? '') && /Reply STOP/.test(d.body ?? '')
      && d.draft_shape?.sequence_enrollment_id === 'se-1' && d.draft_shape?.step_order === 1
      && s.status === 'skipped' && s.skip_reason === 'held_for_review' && se.next_step_at === null && se.current_step === 1 && again.length === 0,
      { outcome: r.outcome, calls: p.calls.length, drafts: m.T.hub_drafts.length, status: d.status, send: [s.status, s.skip_reason], se: [se.current_step, se.next_step_at], again: again.length })
  }

  // M_DEFAULT
  {
    const m = memDb(seed({ sendMode: undefined }))
    check('M_DEFAULT', held.sendModeOf(undefined) === 'review' && held.sendModeOf(null) === 'review' && held.sendModeOf('weird') === 'review' && held.sendModeOf('auto') === 'auto'
      && (await held.campaignSendMode(m.db, CAMP)) === 'review' && (await held.campaignSendMode(m.db, 'no-such-campaign')) === 'review',
      { undef: held.sendModeOf(undefined), weird: held.sendModeOf('weird'), absent: await held.campaignSendMode(m.db, CAMP) })
  }

  // M_SEND
  {
    const h = await heldState({ channel: 'email' })
    const p = providers()
    const r1 = await approval.sendHeld(deps(h.db, p), h.draftId, actor)
    const r2 = await approval.sendHeld(deps(h.db, p), h.draftId, actor)
    const c = p.calls[0] ?? {}
    const d = h.T.hub_drafts[0], s = h.T.message_sends[0], se = h.T.sequence_enrollments[0]
    check('M_SEND', r1.status === 200 && r2.status === 409 && p.calls.length === 1 && c.channel === 'email' && c.sendId === SID && c.subject === 'Your seat'
      && c.html === '<p>Hi Cameron,</p><p>Your seat is still held.</p>' && c.text === h.text && c.to === 'person@example.com' && (c.unsubscribeUrl ?? '').startsWith(`${HUB}/api/email/unsubscribe?t=${SID}.`)
      && c.idempotencyKey === engine.emailIdempotencyKey(CONTACT, 'campaign:camp-1:enr:ce-1:step:step-1')
      && s.status === 'sent' && d.status === 'sent' && d.reviewed_by === USER && !!d.sent_at && se.current_step === 2 && se.next_step_at === new Date(NOW.getTime() + 1440 * 60_000).toISOString(),
      { r1: r1.status, r2: r2.status, calls: p.calls.length, send: s.status, draft: d.status, se: [se.current_step, se.next_step_at] })
  }

  // M_RECHECK
  {
    const deny = await heldState({}, () => ({ decision: 'deny', mode: 'live', reason: 'marketing_revoked' }))
    const p1 = providers()
    const rd = await approval.sendHeld(deps(deny.db, p1), deny.draftId, actor)
    const defer = await heldState({}, () => ({ decision: 'defer', mode: 'live', reason: 'outside_send_window', retry_at: '2026-12-06T13:00:00.000Z' }))
    const p2 = providers()
    const rf = await approval.sendHeld(deps(defer.db, p2), defer.draftId, actor)
    check('M_RECHECK', rd.status === 409 && p1.calls.length === 0 && deny.T.hub_drafts[0].status === 'rejected' && deny.T.sequence_enrollments[0].current_step === 2
      && rf.status === 409 && p2.calls.length === 0 && defer.T.hub_drafts[0].status === 'pending' && defer.T.message_sends[0].skip_reason === 'held_for_review' && defer.T.sequence_enrollments[0].current_step === 1,
      { deny: [rd.status, p1.calls.length, deny.T.hub_drafts[0].status], defer: [rf.status, p2.calls.length, defer.T.hub_drafts[0].status] })
  }

  // M_EXIT
  {
    const h = await heldState({ goal: { exit: { booking_cancelled: true } } })
    const p = providers()
    const r = await approval.sendHeld(deps(h.db, p), h.draftId, actor)
    const ce = h.T.campaign_enrollments[0]
    check('M_EXIT', r.status === 409 && p.calls.length === 0 && ce.status === 'exited' && h.T.hub_drafts[0].status === 'rejected' && h.T.sequence_enrollments[0].status === 'completed',
      { status: r.status, calls: p.calls.length, ce: ce.status, draft: h.T.hub_drafts[0].status })
  }

  // M_SKIP
  {
    const h = await heldState()
    const r = await approval.skipHeld(h.db, h.draftId, actor, NOW)
    const d = h.T.hub_drafts[0]
    check('M_SKIP', r.status === 200 && d.status === 'skipped' && d.lesson === approval.NOT_NEEDED_LESSON && d.reviewed_by === USER
      && h.T.message_sends[0].skip_reason === 'not_needed' && h.T.sequence_enrollments[0].current_step === 2 && !h.rpcs.some((x) => x.name === 'gate_check'),
      { status: r.status, draft: d.status, lesson: d.lesson, step: h.T.sequence_enrollments[0].current_step })
  }

  // M_TEXT
  {
    const h = await heldState()
    const o = await textState.textSent(h.db, ORG, CONTACT, NOW.getTime(), { messageId: 'msg-1', text: 'Hi Cameron, your seat is still held for you.' })
    const d = h.T.hub_drafts[0]
    check('M_TEXT', o.held === 1 && d.status === 'sent' && !!d.sent_at && d.draft_shape?.edited === true && d.draft_shape?.sent_message_id === 'msg-1'
      && h.T.message_sends[0].skip_reason === 'sent_by_person' && h.T.sequence_enrollments[0].current_step === 2,
      { held: o.held, draft: d.status, shape: d.draft_shape, step: h.T.sequence_enrollments[0].current_step })
  }

  // M_CONSENT
  {
    const h = await heldState()
    const box = await textState.pendingTextDraft(h.db, [ORG], CONTACT)
    const reply = await textState.replyToTheirText(h.db, ORG, CONTACT)
    check('M_CONSENT', box && box.id === h.draftId && box.text === h.text && box.kind === 'campaign_step' && reply === false, { box, reply })
  }

  // M_SWEEP
  {
    const h = await heldState()
    h.T.campaign_enrollments[0].status = 'exited'
    const n = await held.sweepHeld(h.db, NOW)
    const box = await held.pendingCampaignText(h.db, [ORG], CONTACT)
    check('M_SWEEP', n === 1 && h.T.hub_drafts[0].status === 'rejected' && h.T.sequence_enrollments[0].status === 'completed' && box === null,
      { swept: n, draft: h.T.hub_drafts[0].status, se: h.T.sequence_enrollments[0].status, box })
  }

  // M_POST
  {
    const t = await heldState()
    t.T.conversations.push({ id: 'conv-1', contact_id: CONTACT, last_message_at: '2026-12-05T10:00:00.000Z' })
    const first = await run.campaignItems(t.db, ORG, NOW.getTime(), HUB, new Map())
    await held.markHeldListed(t.db, first.map((i) => i.draftId), NOW.getTime())
    const second = await run.campaignItems(t.db, ORG, NOW.getTime(), HUB, new Map())
    const e = await heldState({ channel: 'email' })
    const mail = await run.campaignItems(e.db, ORG, NOW.getTime(), HUB, new Map())
    const i = first[0] ?? {}, j = mail[0] ?? {}
    check('M_POST', first.length === 1 && i.draftId === t.draftId && i.who === 'Cameron Test' && i.drafted === true && /Checkout recovery step 1 \(text\)/.test(i.why)
      && i.href === `${HUB}/crm/conversations?id=conv-1` && second.length === 0
      && mail.length === 1 && j.href === `${HUB}/campaigns?tab=funnels&campaign=${CAMP}` && /\(email\)/.test(j.why),
      { first: first.map((x) => [x.href, x.why]), second: second.length, mail: mail.map((x) => x.href) })
  }

  // M_AUTO (control)
  {
    const m = memDb(seed({ sendMode: 'auto' }))
    const p = providers()
    const [r] = await engine.processCampaignSteps(deps(m.db, p))
    check('M_AUTO', r.outcome === 'sent_advanced' && p.calls.length === 1 && p.calls[0].channel === 'sms' && m.T.hub_drafts.length === 0 && m.T.message_sends[0].status === 'sent',
      { outcome: r.outcome, calls: p.calls.length, drafts: m.T.hub_drafts.length })
  }

  // M_DRY (control)
  {
    const m = memDb(seed({ sendMode: 'review' }), () => ({ decision: 'allow', mode: 'dry_run', reason: 'passed' }))
    const p = providers()
    const [r] = await engine.processCampaignSteps(deps(m.db, p))
    check('M_DRY', r.outcome === 'dry_run_advanced' && p.calls.length === 0 && m.T.hub_drafts.length === 0 && m.T.sequence_enrollments[0].current_step === 2,
      { outcome: r.outcome, drafts: m.T.hub_drafts.length })
  }

  H.report(rows, active, RED_OF, () => fs.rmSync(out, { recursive: true, force: true }))
})().catch((e) => { console.error(e); fs.rmSync(out, { recursive: true, force: true }); process.exit(2) })
