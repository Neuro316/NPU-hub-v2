#!/usr/bin/env node
// scripts/touchpoints/followup-tamper.cjs   (Running List q35 Part 2, drafted follow-ups; hub-ops inbox 001)
//
// Runs the REAL code (src/lib/touchpoints: channel.ts, followup.ts, followup-send.ts, run.ts; the real drafting core
// src/lib/drafts/compose.ts and rules.ts; the real learn.lessonFrom) against an in-memory database. The model is a stub
// that returns a fixed draft (and a fixed lesson); the senders are recorders. No network: global fetch is a recorder.
// Now is Friday 2026-12-04, 10:00 AM ET.
//
// Checks, from intent (Shane's channel rule of 2026-12-04 and his answers to decisions 1 to 5, and the no-auto-send rule):
//   F_LAST_OUTBOUND   a card's draft goes on the channel of the latest one-to-one outbound touch: last a Hub text -> a text,
//                     last a mailbox email -> an email, even when their own latest message came the other way
//   F_REPLY_SAME      a waiting text (the alert's text_waiting_1h row) is answered by text, whatever we sent them last
//                     (decision 2); an inbound_no_reply is NOT drafted by the run (hub-ops inbox 009: the Inbox's own drafter
//                     and triage own emails): no follow-up row, no Inbox draft, nothing written on the situation
//   F_BOOK_LINK       a booking link sent by text gets a text, sent by email an email, even when a later touch used the other
//   F_INBOUND_ONLY    with no outbound touch, the channel of their latest inbound message (a text -> a text, an email -> an email)
//   F_NONE            with no history at all, an email
//   F_ENGINE_IGNORED  a campaign or engine text (no person sent it) does not count as the last channel used (decision 1)
//   F_RUN_DRAFTS_ONLY the touchpoint run raises a situation, with NO board card (004), and drafts it in the same run: one hub_drafts row, status pending,
//                     with the text held in the Hub; nothing is sent (no text logged as sent, no network call)
//   F_ONE_SEND        Approve and send sends once: two presses at the same moment send one text, the draft is sent and the
//                     card moves to Done with "Cleared: the follow-up was sent from this card."
//   F_SKIP            Skip sends nothing, marks the draft skipped, and clears the card to Done ("Cleared: the follow-up was skipped.")
//   F_CONSENT         a text to a contact without SMS consent is refused with the reason; nothing is sent, the draft stays pending
//   F_DNC             a contact on do not contact is refused, a reply card's included (inbox 003); nothing is sent
//   F_PRIVATE         an email from a mailbox the viewer may not use: no text in the view, Approve and send is a 404, nothing sent
//   F_LESSON          an edited follow-up, once sent, leaves one lesson on its row (the shared learning); an unedited one none
//   F_FAIL_REVERT     a send that fails puts the draft back to pending with its text, and the card stays open
//   F_MAIL_TAB        the Mail section's Drafts tab (review.listDrafts) lists inbox reply drafts only: a follow-up draft on
//                     the same mailbox is never listed
//   F_REPLY_NO_CONSENT  hub-ops inbox 003, Shane 2026-12-04: a reply to someone who wrote to us, on the channel they
//                     wrote on, needs no marketing consent. A text_no_reply text to a contact without SMS consent and an
//                     inbound_no_reply email to a contact without email consent are sent (do not contact still blocks a reply:
//                     that is F_DNC)
//   F_OTHER_CONSENT   every other card keeps the consent gate (decision 3): a booking_link_not_booked email without email
//                     consent is refused, and a reply card's draft on the OTHER channel (text_no_reply by email) without
//                     email consent is refused; nothing is sent
//   F_CLEARED_REJECTS a card that clears while its follow-up draft still waits on a person sets that draft to rejected
//                     (hub_261's meaning); a sent or skipped draft is never touched; and a situation that cleared earlier
//                     with its draft left pending is rejected by the next touchpoint run
//   F_CLIENT_SAFE     no 'use client' file in src reaches, through src/lib/touchpoints/, any src/lib/mail/ module or a node
//                     built-in (node:crypto and the like): the browser bundle must never pull in Gmail or server code. The
//                     import graph is walked statically: client files as written, lib files as compiled here (type-only
//                     imports erased, as the bundler sees them)
//
//   inboundfirst their latest inbound message decides before our outbound         {F_LAST_OUTBOUND}
//   replylast    reply cards follow the last-outbound rule                         {F_REPLY_SAME}
//   nolink       the booking link's own channel is ignored                         {F_BOOK_LINK}
//   noinbound    their inbound texts and emails are not read                       {F_INBOUND_ONLY}
//   nonesms      with no history, a text                                           {F_NONE}
//   countengine  engine texts count as one-to-one                                  {F_ENGINE_IGNORED}
//   autosent     the run records each new draft as already sent                    {F_RUN_DRAFTS_ONLY}
//   noclaim      the send does not claim the row first                             {F_ONE_SEND}
//   skipkeeps    Skip leaves the card open                                         {F_SKIP}
//   noconsent    SMS consent is not checked                                        {F_CONSENT}
//   nodnc        do not contact is not checked                                     {F_DNC}
//   showprivate  a draft from a mailbox the viewer may not use is shown            {F_PRIVATE}
//   nolesson     an edit is not marked as an edit                                  {F_LESSON}
//   norevert     a failed send stays marked sent                                   {F_FAIL_REVERT}
//   listfollowup the Drafts tab lists every kind                                   {F_MAIL_TAB}
//   replyconsent reply cards still need consent                                  {F_REPLY_NO_CONSENT}
//   anyreply     the exemption ignores the channel and covers booking links       {F_OTHER_CONSENT}
//   keepopen     a cleared card's open draft is left as it was                    {F_CLEARED_REJECTS}
//   clientreach  check.ts imports the run again, and the run imports followup.ts   {F_CLIENT_SAFE}
//
// hub-ops inbox 004 and 005:
//   F_COVERED_SKIP    a situation a funnel campaign covers (ctx.skip) is never drafted; the others are
//   F_CONV_SEND       a text sent from Conversations closes the pending text follow-up as sent, with the sent message's id
//                     and edited when the text differs (unedited when the same); the waiting row clears "answered from
//                     Conversations"; the run's learning leaves one lesson on the edited one only
//   F_CONV_CONSENT    the Conversations send skips SMS consent only for a reply to their waiting text (an open
//                     text_waiting_1h with its pending draft): not for a text follow-up on another situation, nor with no draft
//   F_NOT_NEEDED      No reply needed on a waiting text skips its pending drafted reply with the one not-needed lesson
//                     (the reason named); a draft on another situation, and one already sent, are untouched
//
//   draftcovered  covered situations are drafted too                               {F_COVERED_SKIP}
//   convkeeps     the draft stays pending after the Conversations send             {F_CONV_SEND}
//   convanyreply  any pending text draft lifts the consent check                   {F_CONV_CONSENT}
//   notneededkeeps No reply needed leaves the draft pending                       {F_NOT_NEEDED}
// TAMPER=1 reddens the sum (23).
const H = require('../agent/lib/harness.cjs')

const RUN = 'lib/touchpoints/run.ts', CK = 'lib/resolve/check.ts', RV = 'lib/drafts/review.ts', CH = 'lib/touchpoints/channel.ts', FU = 'lib/touchpoints/followup.ts', FS = 'lib/touchpoints/followup-send.ts', TS = 'lib/touchpoints/text-state.ts'
const TAMPERS = {
  inboundfirst: [[CH, "  const out = latest('outbound')\n", "  const out = latest('inbound') ?? latest('outbound')\n"]],
  replylast: [[CH, "  if (kind === 'text_no_reply') return { channel: 'sms', why: 'they texted us' }\n  if (kind === 'inbound_no_reply') return { channel: 'email', why: 'they emailed us' }\n", '']],
  nolink: [[CH, "if (kind === 'booking_link_not_booked' && link) return", 'if (false && link) return']],
  noinbound: [[FU, ".eq('direction', 'inbound')", ".eq('direction', 'none')"], [FU, ".in('from_address', s.emails)", ".in('from_address', [] as string[])"]],
  nonesms: [[CH, "return { channel: 'email', why: 'no earlier messages, so email' }", "return { channel: 'sms', why: 'no earlier messages, so email' }"]],
  countengine: [[FU, ".in('status', TEXT_SENT).not('sent_by', 'is', null)", ".in('status', TEXT_SENT)"]],
  autosent: [[FU, "{ ...base, status: 'pending', subject:", "{ ...base, status: 'sent', sent_at: iso(now), subject:"]],
  noclaim: [[FS, ".update({ status: 'sent', sent_at: at, ...reviewed }).eq('id', r.id).eq('status', 'pending')", ".update({ status: 'sent', sent_at: at, ...reviewed }).eq('id', r.id)"]],
  skipkeeps: [[FS, '    await clear(FOLLOWUP_SKIPPED)\n', '']],
  noconsent: [[FS, "    if (!reply && !contact.sms_consent) return 'This contact has not given SMS consent, so the text cannot be sent.'\n", '']],
  nodnc: [[FS, "  if (await d.isDnc(row.org_id, contact)) return 'This contact is on the do not contact list. Nothing can be sent.'\n", '']],
  showprivate: [[FS, "const hidden = !!row && (row as any).channel === 'email' && !!(row as any).connection_id && !box", 'const hidden = false']],
  nolesson: [[FS, '{ ...(r.draft_shape ?? {}), edited: true }', '{ ...(r.draft_shape ?? {}) }']],
  clientreach: [[CK, "from '@/lib/touchpoints/board'", "from '@/lib/touchpoints/run'"],
    [RUN, "import type { FollowupRunOut, DraftCtx } from './followup'", "import { draftFollowups as staticDraft, type FollowupRunOut, type DraftCtx } from './followup'\nexport const STATIC_DRAFT = staticDraft"]],
  listfollowup: [[RV, ".eq('kind', 'support').neq('status', 'skipped')", ".neq('status', 'skipped')"]],
  replyconsent: [[FS, '  const reply = isReplyToThem(kind, row.channel)', '  const reply = false && isReplyToThem(kind, row.channel)']],
  anyreply: [[FS, "export const REPLY_CHANNEL: Record<string, 'sms' | 'email'> = { text_no_reply: 'sms', inbound_no_reply: 'email' }",
    "export const REPLY_CHANNEL: Record<string, 'sms' | 'email'> = { text_no_reply: 'sms', inbound_no_reply: 'email', booking_link_not_booked: 'email' }"],
    [FS, '!!kind && REPLY_CHANNEL[kind] === channel', '!!kind && !!REPLY_CHANNEL[kind] && !!channel']],
  keepopen: [[RUN, '  if (!situationIds.length) return\n', '  return\n']],
  draftcovered: [[FU, '.filter((r) => !ctx.skip?.has(r.id) && ', '.filter((r) => ']],
  convkeeps: [[TS, ".update({ status: 'sent', sent_at: at, reviewed_at: at, draft_shape: shape, updated_at: at })", ".update({ status: 'pending', draft_shape: shape, updated_at: at })"]],
  convanyreply: [[TS, '  return d?.kind === TEXT_WAIT_KIND', '  return !!d']],
  notneededkeeps: [[TS, ".update({ status: 'skipped', reviewed_at: at, lesson: notNeededLesson(reason), updated_at: at })", ".update({ updated_at: at })"]],
  norevert: [[FS, "    await db.from('hub_drafts').update({ status: 'pending', sent_at: null, reviewed_at: null, reviewed_by: null, updated_at: at }).eq('id', r.id).eq('status', 'sent')\n", '']],
}
const RED_OF = {
  inboundfirst: ['F_LAST_OUTBOUND'], replylast: ['F_REPLY_SAME'], nolink: ['F_BOOK_LINK'], noinbound: ['F_INBOUND_ONLY'], nonesms: ['F_NONE'],
  countengine: ['F_ENGINE_IGNORED'], autosent: ['F_RUN_DRAFTS_ONLY'], noclaim: ['F_ONE_SEND'], skipkeeps: ['F_SKIP'], noconsent: ['F_CONSENT'],
  nodnc: ['F_DNC'], showprivate: ['F_PRIVATE'], nolesson: ['F_LESSON'], norevert: ['F_FAIL_REVERT'], listfollowup: ['F_MAIL_TAB'], clientreach: ['F_CLIENT_SAFE'],
  replyconsent: ['F_REPLY_NO_CONSENT'], anyreply: ['F_OTHER_CONSENT'], keepopen: ['F_CLEARED_REJECTS'],
  draftcovered: ['F_COVERED_SKIP'], convkeeps: ['F_CONV_SEND'], convanyreply: ['F_CONV_CONSENT'], notneededkeeps: ['F_NOT_NEEDED'],
}
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-followups')
const load = H.install(out)
const run = load('lib/touchpoints/run.ts')
const fu = load(FU)
const fs = load(FS)
const chan = load(CH)
const review = load(RV)
const ts = load(TS)

const ORG = 'org-1', OWNER = 'owner-1', USER = 'user-1'
const NOW = Date.parse('2026-12-04T15:00:00Z') // 10:00 AM ET
const ago = (h) => new Date(NOW - h * 3_600_000).toISOString()

// ── network: none. Any fetch is recorded and refused ──
const fetches = []
global.fetch = async (url) => { fetches.push(String(url)); throw new Error('no network in the harness') }

function memDb(T) {
  let seq = 0
  const cmp = (a, b) => { const x = Date.parse(a), y = Date.parse(b); return Number.isNaN(x) || Number.isNaN(y) ? String(a).localeCompare(String(b)) : x - y }
  const like = (pat) => new RegExp('^' + String(pat).split('%').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i')
  return {
    auth: { admin: { getUserById: async () => ({ data: { user: null }, error: null }) } },
    rpc: async () => ({ data: null, error: null }),
    from(table) {
      const ops = []
      const b = {}
      for (const m of ['select', 'eq', 'neq', 'is', 'not', 'in', 'gte', 'gt', 'lte', 'lt', 'like', 'ilike', 'order', 'limit', 'range', 'insert', 'update', 'upsert', 'delete']) b[m] = (...a) => { ops.push([m, a]); return b }
      const filt = (rows) => {
        for (const [m, a] of ops) {
          if (m === 'eq') rows = rows.filter((r) => r[a[0]] === a[1])
          if (m === 'neq') rows = rows.filter((r) => r[a[0]] !== a[1])
          if (m === 'is') rows = rows.filter((r) => (r[a[0]] ?? null) === a[1])
          if (m === 'not' && a[1] === 'is') rows = rows.filter((r) => (r[a[0]] ?? null) !== a[2])
          if (m === 'in') rows = rows.filter((r) => a[1].includes(r[a[0]]))
          if (m === 'gte') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) >= 0)
          if (m === 'gt') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) > 0)
          if (m === 'lte') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) <= 0)
          if (m === 'lt') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) < 0)
          if (m === 'ilike') rows = rows.filter((r) => like(String(a[1]).replace(/\\(.)/g, '$1')).test(String(r[a[0]] ?? '')))
        }
        return rows
      }
      const exec = (mode) => {
        T[table] = T[table] || []
        const ins = ops.find((o) => o[0] === 'insert'), upd = ops.find((o) => o[0] === 'update')
        if (ins) {
          const list = (Array.isArray(ins[1][0]) ? ins[1][0] : [ins[1][0]]).map((r) => ({ id: `${table}-${++seq}`, ...(table === 'hub_touchpoint_situations' ? { cleared_at: null } : {}), ...r }))
          if (table === 'hub_drafts' && list.some((r) => T.hub_drafts.some((x) => x.source_table === r.source_table && x.source_id === r.source_id && x.kind === r.kind))) return { data: null, error: { code: '23505' } }
          T[table].push(...list)
          return { data: mode === 'one' ? list[0] : list, error: null }
        }
        if (upd) { const rows = filt(T[table]); for (const r of rows) Object.assign(r, upd[1][0]); return mode === 'one' ? (rows[0] ? { data: rows[0], error: null } : { data: null, error: { code: 'PGRST116' } }) : { data: rows, error: null } }
        let rows = filt(T[table].slice())
        const ord = ops.find((o) => o[0] === 'order')
        if (ord) rows.sort((x, y) => (ord[1][1]?.ascending === false ? -1 : 1) * cmp(x[ord[1][0]], y[ord[1][0]]))
        const rg = ops.find((o) => o[0] === 'range'); if (rg) rows = rows.slice(rg[1][0], rg[1][1] + 1)
        const lim = ops.find((o) => o[0] === 'limit'); if (lim) rows = rows.slice(0, lim[1][0])
        return { data: mode === 'one' ? rows[0] ?? null : rows, error: null }
      }
      b.single = () => ({ then: (res, rej) => Promise.resolve(exec('one')).then(res, rej) })
      b.maybeSingle = b.single
      b.then = (res, rej) => Promise.resolve(exec('many')).then(res, rej)
      return b
    },
  }
}

// the model: one fixed draft for compose, one fixed lesson for lessonFrom
const modelCalls = []
const model = { create: async (req) => {
  modelCalls.push(req)
  const isLesson = /habit of his/.test(String(req.system?.[0]?.text ?? ''))
  const json = isLesson ? { lesson: 'Cameron keeps follow-ups to two sentences.' }
    : { is_question: true, subject: 'Checking in', body: 'Hi there, just checking in after our last note. Would a short call this week help?' }
  return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(json) }] }
} }
const mailbox = async () => ({ gmail: async () => ({ status: 500, data: {} }), read: async () => ({ threadId: 'th-r2', fromName: 'R Two', fromAddress: 'cr2@example.com', subject: 'Question', receivedAt: ago(30), body: 'Can you tell me more?' }) })

const contact = (id, extra = {}) => ({ id, org_id: ORG, first_name: id, last_name: null, email: `${id}@example.com`, phone: '+15555550100', tags: [], custom_fields: {},
  do_not_contact: false, merged_into_id: null, archived_at: null, sms_consent: true, email_consent: true, ...extra })

const rows = []
let sweptOld = null, dnc4 = false
const dncInfo = {}
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })

;(async () => {
  // ══ the channel rule, through the real drafting step on nine open cards ══
  {
    const sit = (id, contactId, kind, detail = {}) => ({ id, org_id: ORG, contact_id: contactId, kind, situation_key: `${contactId}:${kind}:x`, waiting_since: ago(60), opened_at: ago(1), cleared_at: null, detail, task_id: `task-${id}`, severity: 'low' })
    const T = {
      contacts: ['cA', 'cB', 'cR1', 'cR2', 'cBT', 'cBE', 'cI', 'cI2', 'cC', 'cN'].map((c) => contact(c)),
      hub_mail_connections: [{ id: 'box1', org_id: ORG, owner_user_id: OWNER, email_address: 'cameron@neuroprogeny.com', status: 'active' }],
      conversations: ['cA', 'cB', 'cR1', 'cR2', 'cBT', 'cBE', 'cI', 'cC'].map((c) => ({ id: `cv-${c}`, org_id: ORG, contact_id: c })),
      crm_messages: [
        { id: 'm-a', conversation_id: 'cv-cA', direction: 'outbound', status: 'delivered', sent_by: USER, created_at: ago(10), body: 'hi' },
        { id: 'm-b', conversation_id: 'cv-cB', direction: 'outbound', status: 'delivered', sent_by: USER, created_at: ago(50), body: 'hi' },
        { id: 'm-b2', conversation_id: 'cv-cB', direction: 'inbound', status: 'received', created_at: ago(8), body: 'hi back' },
        { id: 'm-r1', conversation_id: 'cv-cR1', direction: 'inbound', status: 'received', created_at: ago(30), body: 'Are you there?' },
        { id: 'm-r2', conversation_id: 'cv-cR2', direction: 'outbound', status: 'delivered', sent_by: USER, created_at: ago(5), body: 'hi' },
        { id: 'm-bt', conversation_id: 'cv-cBT', direction: 'outbound', status: 'delivered', sent_by: USER, created_at: ago(72 - 1 / 6), body: 'Book here: https://hub.example/r/CODEtext00001' },
        { id: 'm-be', conversation_id: 'cv-cBE', direction: 'outbound', status: 'delivered', sent_by: USER, created_at: ago(20), body: 'hi' },
        { id: 'm-i', conversation_id: 'cv-cI', direction: 'inbound', status: 'received', created_at: ago(30), body: 'hello' },
        { id: 'm-c', conversation_id: 'cv-cC', direction: 'outbound', status: 'delivered', sent_by: null, created_at: ago(5), body: 'campaign' },
        // contrast, so each check stays red whichever other tampers run with it (TAMPER=1)
        { id: 'm-c0', conversation_id: 'cv-cC', direction: 'outbound', status: 'delivered', sent_by: null, created_at: ago(100), body: 'campaign' },
        { id: 'm-be0', conversation_id: 'cv-cBE', direction: 'outbound', status: 'delivered', sent_by: USER, created_at: ago(100), body: 'hi' },
      ],
      hub_mail_sent: [
        { connection_id: 'box1', to_address: 'ca@example.com', sent_at: ago(50) }, { connection_id: 'box1', to_address: 'cb@example.com', sent_at: ago(10) },
        { connection_id: 'box1', to_address: 'cr1@example.com', sent_at: ago(5) }, { connection_id: 'box1', to_address: 'cbt@example.com', sent_at: ago(20) },
        { connection_id: 'box1', to_address: 'cbe@example.com', sent_at: ago(72 - 1 / 12) }, { connection_id: 'box1', to_address: 'cc@example.com', sent_at: ago(50) },
        { connection_id: 'box1', to_address: 'cbt@example.com', sent_at: ago(100) },
      ],
      hub_mail_messages: [{ id: 'mm-r2', connection_id: 'box1', gmail_message_id: 'g-r2', gmail_thread_id: 'th-r2', from_address: 'cr2@example.com', received_at: ago(30) },
        { id: 'mm-a2', connection_id: 'box1', gmail_message_id: 'g-a2', gmail_thread_id: 'th-a2', from_address: 'ca@example.com', received_at: ago(8) },
        { id: 'mm-i2', connection_id: 'box1', gmail_message_id: 'g-i2', gmail_thread_id: 'th-i2', from_address: 'ci2@example.com', received_at: ago(30) }],
      hub_resource_links: [{ id: 'L1', org_id: ORG, contact_id: 'cBT', code: 'CODEtext00001', created_at: ago(72) }, { id: 'L2', org_id: ORG, contact_id: 'cBE', code: 'CODEmail00002', created_at: ago(72) }],
      hub_touchpoint_situations: [
        sit('sA', 'cA', 'coursework_quiet'), sit('sB', 'cB', 'discovery_no_followup'), sit('sR1', 'cR1', 'text_waiting_1h', { message_id: 'm-r1' }),
        sit('sR2', 'cR2', 'inbound_no_reply', { message_id: 'mm-r2', mailbox_id: 'box1' }), sit('sBT', 'cBT', 'booking_link_not_booked', { link_id: 'L1' }),
        sit('sBE', 'cBE', 'booking_link_not_booked', { link_id: 'L2' }), sit('sI', 'cI', 'coursework_quiet'), sit('sI2', 'cI2', 'coursework_quiet'), sit('sC', 'cC', 'discovery_no_followup'), sit('sN', 'cN', 'coursework_quiet'),
      ],
      hub_drafts: [], team_profiles: [], profiles: [], sequences: [],
    }
    for (const c of T.contacts) c.email = `${c.id.toLowerCase()}@example.com`
    const r = await fu.draftFollowups({ db: memDb(T), orgId: ORG, now: NOW, owner: OWNER, hubUrl: 'https://hub.example' }, { model, mailbox, budgetMs: 60_000 })
    // a follow-up row's channel; an email placed on their Inbox message (the situation names it) is 'email'
    const ch = (s) => T.hub_drafts.find((d) => d.source_id === s)?.channel ?? (T.hub_touchpoint_situations.find((x) => x.id === s)?.detail?.inbox_message_id ? 'email' : null)
    const all = { sA: ch('sA'), sB: ch('sB'), sR1: ch('sR1'), sR2: ch('sR2'), sBT: ch('sBT'), sBE: ch('sBE'), sI: ch('sI'), sI2: ch('sI2'), sC: ch('sC'), sN: ch('sN'), run: r }
    // and the rule itself, on touches given directly (so no other tamper of the reads can hide it)
    const pure = [
      chan.resolveChannel('coursework_quiet', [{ channel: 'sms', direction: 'outbound', at: 10 }, { channel: 'email', direction: 'outbound', at: 5 }, { channel: 'email', direction: 'inbound', at: 20 }]).channel,
      chan.resolveChannel('discovery_no_followup', [{ channel: 'email', direction: 'outbound', at: 10 }, { channel: 'sms', direction: 'outbound', at: 5 }, { channel: 'sms', direction: 'inbound', at: 20 }]).channel,
    ]
    check('F_LAST_OUTBOUND', all.sA === 'sms' && all.sB === 'email' && pure[0] === 'sms' && pure[1] === 'email', { ...all, pure })
    const r2 = T.hub_touchpoint_situations.find((x) => x.id === 'sR2')
    check('F_REPLY_SAME', all.sR1 === 'sms' && !r2.detail.inbox_message_id && !T.hub_drafts.some((d) => d.source_id === 'sR2' || d.source_id === 'mm-r2'), { ...all, r2: r2.detail })
    check('F_BOOK_LINK', all.sBT === 'sms' && all.sBE === 'email', all)
    check('F_INBOUND_ONLY', all.sI === 'sms' && all.sI2 === 'email', all)
    check('F_NONE', all.sN === 'email', all)
    check('F_ENGINE_IGNORED', all.sC === 'email', all)
  }

  // ══ the run raises a card and drafts it, and sends nothing ══
  {
    const T = {
      contacts: [contact('cbook')], team_profiles: [{ org_id: ORG, user_id: OWNER, role: 'super_admin', status: 'active', display_name: 'Cameron Allen' }],
      profiles: [], org_members: [], hub_mail_connections: [{ id: 'box1', org_id: ORG, owner_user_id: OWNER, email_address: 'cameron@neuroprogeny.com', status: 'active' }],
      hub_resources: [{ id: 'res-book', org_id: ORG, kind: 'booking_link' }],
      hub_resource_links: [{ id: 'link1', org_id: ORG, resource_id: 'res-book', contact_id: 'cbook', code: 'CODEbook0001', created_at: ago(72), revoked_at: null }],
      hub_booking_syncs: [], hub_mail_messages: [], hub_mail_sent: [], conversations: [], crm_messages: [], hub_lifecycle_events: [],
      kanban_columns: [{ id: 'col-act', org_id: ORG, title: 'Action Steps', sort_order: 1 }, { id: 'col-done', org_id: ORG, title: 'Done', sort_order: 4 }],
      kanban_tasks: [], job_runs: [],
      // cleared before this fix with its draft left pending: the run rejects it (F_CLEARED_REJECTS)
      hub_touchpoint_situations: [{ id: 'sOld', org_id: ORG, contact_id: 'cgone', kind: 'coursework_quiet', situation_key: 'old', task_id: null, cleared_at: ago(5), waiting_since: ago(200) }],
      hub_drafts: [{ id: 'dOld', org_id: ORG, contact_id: 'cgone', source_table: 'hub_touchpoint_situations', source_id: 'sOld', kind: 'followup', channel: 'sms', status: 'pending', body: 'Hi' }],
    }
    const before = fetches.length
    const out = await run.runTouchpoints({ db: memDb(T), orgId: ORG, now: NOW, enrolledPipeline: 'enrolled', owner: OWNER, hubUrl: 'https://hub.example',
      isTest: () => false, slack: async () => ({ ok: true, code: null }), followups: { draft: (ctx) => fu.draftFollowups(ctx, { model, mailbox, budgetMs: 60_000 }) } })
    const s = T.hub_touchpoint_situations.find((x) => x.id !== 'sOld')
    const d = T.hub_drafts.filter((x) => x.source_id === s?.id)
    sweptOld = T.hub_drafts.find((x) => x.id === 'dOld')?.status
    check('F_RUN_DRAFTS_ONLY', out.raised === 1 && s && !s.task_id && T.kanban_tasks.length === 0 && d.length === 1 && d[0].status === 'pending' && !d[0].sent_at && d[0].kind === 'followup'
      && /\/r\/CODEbook0001/.test(String(modelCalls.map((m) => m.system?.[0]?.text).join(' '))) && typeof d[0].body === 'string' && d[0].body.length > 10
      && T.crm_messages.length === 0 && fetches.length === before && out.followups?.drafted === 1, { out, d })
  }

  // ══ Approve and send, Edit, Skip ══
  {
    const T = {
      contacts: [contact('c1'), contact('c2'), contact('c3', { sms_consent: false }), contact('c4', { do_not_contact: true }), contact('c5'), contact('c6'), contact('c7')],
      kanban_columns: [{ id: 'col-rev', org_id: ORG, title: 'Follow-ups to review', sort_order: 1 }, { id: 'col-done', org_id: ORG, title: 'Done', sort_order: 4 }, { id: 'col-trash', org_id: ORG, title: 'Trash', sort_order: 6 }],
      kanban_tasks: [], hub_touchpoint_situations: [], hub_drafts: [],
    }
    for (let i = 1; i <= 7; i++) {
      T.kanban_tasks.push({ id: `k${i}`, org_id: ORG, column_id: 'col-rev', title: `c${i}`, description: 'Why' })
      T.hub_touchpoint_situations.push({ id: `s${i}`, org_id: ORG, contact_id: `c${i}`, kind: 'coursework_quiet', task_id: `k${i}`, cleared_at: null })
      const email = i === 5
      T.hub_drafts.push({ id: `d${i}`, org_id: ORG, contact_id: `c${i}`, source_table: 'hub_touchpoint_situations', source_id: `s${i}`, kind: 'followup',
        channel: email ? 'email' : 'sms', status: 'pending', subject: email ? 'Checking in' : null, body: 'Hi, checking in on your practice this week. - Cameron',
        to_header: email ? 'c5@example.com' : null, connection_id: email ? 'box-private' : null, gmail_thread_id: null, draft_shape: { words: 9 } })
    }
    const sms = [], mails = []
    const deps = () => ({ db: memDb(T), userId: USER, orgIds: [ORG], now: new Date(NOW),
      visibleMailbox: async () => null, isDnc: async (_o, c) => !!c.do_not_contact,
      sendSms: async (a) => { if (a.contactId === 'c7') throw new Error('twilio down'); sms.push(a) },
      sendEmail: async (a) => { mails.push(a) }, model })
    const draft = (id) => T.hub_drafts.find((x) => x.id === id)
    const card = (id) => T.kanban_tasks.find((x) => x.id === id)

    // F_ONE_SEND: two presses at once
    const [a, b] = await Promise.all([fs.actFollowup(deps(), 's1', 'send'), fs.actFollowup(deps(), 's1', 'send')])
    const sentC1 = sms.filter((x) => x.contactId === 'c1').length
    check('F_ONE_SEND', sentC1 === 1 && [a.status, b.status].sort().join() === '200,409' && draft('d1').status === 'sent' && card('k1').column_id === 'col-done'
      && /Cleared: the follow-up was sent from this card\./.test(card('k1').description), { a, b, sentC1, d: draft('d1'), k: card('k1') })

    // F_SKIP
    const n0 = sms.length
    const sk = await fs.actFollowup(deps(), 's2', 'skip')
    check('F_SKIP', sk.status === 200 && sms.length === n0 && draft('d2').status === 'skipped' && card('k2').column_id === 'col-done'
      && /Cleared: the follow-up was skipped\./.test(card('k2').description), { sk, d: draft('d2'), k: card('k2') })

    // F_CONSENT
    const n1 = sms.length
    const v3 = await fs.viewFollowup(deps(), 's3')
    const c3 = await fs.actFollowup(deps(), 's3', 'send')
    check('F_CONSENT', c3.status === 403 && /SMS consent/.test(c3.body.error) && /SMS consent/.test(String(v3.body.draft?.block)) && sms.length === n1 && draft('d3').status === 'pending', { c3, v3 })

    // F_DNC
    const n2 = sms.length
    const c4 = await fs.actFollowup(deps(), 's4', 'send')
    dnc4 = c4.status === 403 && /do not contact/.test(c4.body.error) && sms.length === n2 && draft('d4').status === 'pending'
    dncInfo.c4 = c4

    // F_PRIVATE
    const v5 = await fs.viewFollowup(deps(), 's5')
    const c5 = await fs.actFollowup(deps(), 's5', 'send')
    check('F_PRIVATE', v5.body.draft?.hidden === true && v5.body.draft?.text === undefined && c5.status === 404 && mails.length === 0 && draft('d5').status === 'pending', { v5, c5 })

    // F_LESSON: edit, then send; the unedited send (d1) has no lesson
    const e6 = await fs.actFollowup(deps(), 's6', 'edit', { text: 'Hi, how is practice going? - Cameron' })
    const s6 = await fs.actFollowup(deps(), 's6', 'send')
    check('F_LESSON', e6.status === 200 && s6.status === 200 && draft('d6').lesson === 'Cameron keeps follow-ups to two sentences.' && !draft('d1').lesson
      && sms.some((x) => x.contactId === 'c6' && x.text === 'Hi, how is practice going? - Cameron'), { e6, s6, d6: draft('d6') })

    // F_FAIL_REVERT
    const s7 = await fs.actFollowup(deps(), 's7', 'send')
    const sit7 = T.hub_touchpoint_situations.find((x) => x.id === 's7')
    check('F_FAIL_REVERT', s7.status === 502 && draft('d7').status === 'pending' && !draft('d7').sent_at && draft('d7').body && !sit7.cleared_at && card('k7').column_id === 'col-rev', { s7, d7: draft('d7') })
  }

  // ══ hub-ops inbox 003: reply cards need no consent; other cards keep it; a cleared card rejects its open draft ══
  {
    const T = {
      contacts: [contact('r1', { sms_consent: false }), contact('r2', { email_consent: false }), contact('r3', { sms_consent: false, email_consent: false, do_not_contact: true }),
        contact('o1', { email_consent: false }), contact('o2', { email_consent: false }), contact('x1'), contact('x2'), contact('x3')],
      kanban_columns: [{ id: 'col-rev', org_id: ORG, title: 'Follow-ups to review', sort_order: 1 }, { id: 'col-done', org_id: ORG, title: 'Done', sort_order: 4 }],
      kanban_tasks: [], hub_touchpoint_situations: [], hub_drafts: [],
    }
    const add = (sid, cid, kind, channel, status = 'pending') => {
      T.kanban_tasks.push({ id: `k-${sid}`, org_id: ORG, column_id: 'col-rev', title: cid, description: 'Why' })
      T.hub_touchpoint_situations.push({ id: sid, org_id: ORG, contact_id: cid, kind, task_id: `k-${sid}`, cleared_at: null })
      T.hub_drafts.push({ id: `d-${sid}`, org_id: ORG, contact_id: cid, source_table: 'hub_touchpoint_situations', source_id: sid, kind: 'followup', channel, status,
        subject: channel === 'email' ? 'Re: Question' : null, body: 'Hi, thanks for writing. Happy to help. - Cameron', to_header: channel === 'email' ? `${cid}@example.com` : null,
        connection_id: channel === 'email' ? 'box-send' : null, gmail_thread_id: null, draft_shape: { words: 8 } })
    }
    add('sr1', 'r1', 'text_no_reply', 'sms'); add('sr2', 'r2', 'inbound_no_reply', 'email'); add('sr3', 'r3', 'inbound_no_reply', 'email')
    add('so1', 'o1', 'booking_link_not_booked', 'email'); add('so2', 'o2', 'text_no_reply', 'email')
    add('sx1', 'x1', 'coursework_quiet', 'sms'); add('sx2', 'x2', 'coursework_quiet', 'sms', 'sent'); add('sx3', 'x3', 'coursework_quiet', 'email', 'needs_person')
    const sms = [], mails = []
    const box = { id: 'box-send', email_address: 'cameron@neuroprogeny.com', status: 'active', scopes: [fs.SEND_SCOPE] }
    const deps = () => ({ db: memDb(T), userId: USER, orgIds: [ORG], now: new Date(NOW), visibleMailbox: async () => box, isDnc: async (_o, c) => !!c.do_not_contact,
      sendSms: async (a) => { sms.push(a) }, sendEmail: async (a) => { mails.push(a) } })
    const draft = (sid) => T.hub_drafts.find((x) => x.source_id === sid)

    const vr1 = await fs.viewFollowup(deps(), 'sr1')
    const r1 = await fs.actFollowup(deps(), 'sr1', 'send')
    const r2 = await fs.actFollowup(deps(), 'sr2', 'send')
    const r3 = await fs.actFollowup(deps(), 'sr3', 'send')
    check('F_REPLY_NO_CONSENT', vr1.body.draft?.block === null && r1.status === 200 && r2.status === 200 && sms.filter((x) => x.contactId === 'r1').length === 1
      && mails.filter((x) => x.contactId === 'r2').length === 1 && draft('sr1').status === 'sent' && draft('sr2').status === 'sent', { vr1, r1, r2 })
    // do not contact still blocks a reply card (F_DNC covers both: a coursework text, and this inbound_no_reply email)
    check('F_DNC', dnc4 && r3.status === 403 && /do not contact/.test(r3.body.error) && !mails.some((x) => x.contactId === 'r3') && draft('sr3').status === 'pending', { ...dncInfo, r3 })

    const o1 = await fs.actFollowup(deps(), 'so1', 'send')
    const o2 = await fs.actFollowup(deps(), 'so2', 'send')
    // and the rule itself, called directly, so a tamper of the send path cannot hide it
    const pureOther = [fs.isReplyToThem('booking_link_not_booked', 'email'), fs.isReplyToThem('text_no_reply', 'email'), fs.isReplyToThem('coursework_quiet', 'sms'), fs.isReplyToThem('inbound_no_reply', 'sms')]
    check('F_OTHER_CONSENT', pureOther.every((x) => x === false) && o1.status === 403 && /email consent/.test(o1.body.error) && o2.status === 403 && /email consent/.test(o2.body.error)
      && !mails.some((x) => x.contactId === 'o1') && !mails.some((x) => x.contactId === 'o2') && draft('so1').status === 'pending' && draft('so2').status === 'pending', { o1, o2, pureOther })

    // a card clears on its own (the run's path) with a pending draft, one with a sent draft, one with needs_person
    const sit = (id) => T.hub_touchpoint_situations.find((x) => x.id === id)
    for (const id of ['sx1', 'sx2', 'sx3']) await run.clearSituation(memDb(T), NOW, sit(id), 'no longer applies', 'col-done', null)
    check('F_CLEARED_REJECTS', draft('sx1').status === 'rejected' && draft('sx2').status === 'sent' && draft('sx3').status === 'rejected' && !!sit('sx1').cleared_at
      && sweptOld === 'rejected', { sx1: draft('sx1').status, sx2: draft('sx2').status, sx3: draft('sx3').status, sweptOld })
  }

  // ══ the Mail section's Drafts tab never lists a follow-up ══
  {
    const T = {
      org_settings: [],
      hub_mail_connections: [{ id: 'box1', org_id: ORG, owner_user_id: OWNER, email_address: 'cameron@neuroprogeny.com', visibility: 'private' }],
      hub_drafts: [
        { id: 'ds', org_id: ORG, connection_id: 'box1', kind: 'support', source_table: 'hub_mail_messages', source_id: 'm1', status: 'pending', gmail_thread_id: 'a1', created_at: ago(2) },
        { id: 'df', org_id: ORG, connection_id: 'box1', kind: 'followup', source_table: 'hub_touchpoint_situations', source_id: 's1', status: 'pending', channel: 'email', gmail_thread_id: null, created_at: ago(1) },
      ],
      contacts: [],
    }
    const r = await review.listDrafts(memDb(T), { userId: OWNER, isSuperadmin: true }, [ORG])
    const ids = r.drafts.map((x) => x.id)
    check('F_MAIL_TAB', ids.length === 1 && ids[0] === 'ds', { ids })
  }

  // ══ the browser bundle: client files never reach Gmail or node built-ins through src/lib/touchpoints/ ══
  {
    const path = require('path'), fsx = require('fs')
    const BUILTIN = new Set(require('module').builtinModules)
    const isBuiltin = (m) => m.startsWith('node:') || BUILTIN.has(m)
    const resolveFile = (base) => {
      for (const c of [`${base}.js`, `${base}/index.js`]) if (fsx.existsSync(path.join(out, c))) return { kind: 'out', rel: c }
      for (const c of [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`, base]) if (fsx.existsSync(path.join(H.SRC, c)) && fsx.statSync(path.join(H.SRC, c)).isFile()) return { kind: 'src', rel: c }
      return null
    }
    const key = (f) => f.rel.replace(/\.(js|tsx?)$/, '').replace(/\/index$/, '')
    const depsOf = (f) => {
      const text = fsx.readFileSync(path.join(f.kind === 'out' ? out : H.SRC, f.rel), 'utf8')
      const specs = f.kind === 'out' ? Array.from(text.matchAll(/require\("([^"]+)"\)/g)).map((m) => m[1])
        : Array.from(text.matchAll(/^\s*(?:import|export)\s+(?!type\b)(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm)).map((m) => m[1])
      return specs.map((sp) => {
        if (isBuiltin(sp)) return { builtin: sp }
        if (sp.startsWith('@/')) return resolveFile(sp.slice(2))
        if (sp.startsWith('.')) return resolveFile(path.posix.join(path.posix.dirname(f.rel), sp))
        return null // a package: not followed
      }).filter(Boolean)
    }
    const graph = new Map()
    const walk = (f) => {
      const k = key(f)
      if (graph.has(k)) return
      graph.set(k, [])
      for (const d of depsOf(f)) { graph.get(k).push(d.builtin ? `builtin:${d.builtin}` : key(d)); if (!d.builtin) walk(d) }
    }
    const clients = []
    const scan = (dir) => { for (const e of fsx.readdirSync(path.join(H.SRC, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`
      if (e.isDirectory()) scan(rel)
      else if (/\.tsx?$/.test(e.name) && /^\s*['"]use client['"]/.test(fsx.readFileSync(path.join(H.SRC, rel), 'utf8'))) clients.push({ kind: 'src', rel })
    } }
    for (const d of ['app', 'components', 'lib']) scan(d)
    for (const c of clients) walk(c)
    const reach = (from) => { const seen = new Set([from]); const st = [from]; while (st.length) { for (const n of graph.get(st.pop()) ?? []) if (!seen.has(n)) { seen.add(n); st.push(n) } } return seen }
    const reached = new Set(); for (const c of clients) for (const n of reach(key(c))) reached.add(n)
    const bad = []
    for (const t of Array.from(reached).filter((n) => n.startsWith('lib/touchpoints/'))) for (const n of reach(t)) if (n.startsWith('lib/mail/') || n.startsWith('builtin:')) bad.push(`${t} -> ${n}`)
    check('F_CLIENT_SAFE', clients.length > 50 && reached.has('lib/resolve/check') && bad.length === 0, { clients: clients.length, bad: Array.from(new Set(bad)).slice(0, 6) })
  }

  // ══ hub-ops inbox 005: a covered situation is not drafted ══
  {
    var sit = (id, contactId, kind, detail = {}) => ({ id, org_id: ORG, contact_id: contactId, kind, situation_key: `${contactId}:${kind}:x`, waiting_since: ago(60), opened_at: ago(1), cleared_at: null, detail, task_id: null, severity: 'low' })
    const T = {
      contacts: [contact('cv1'), contact('cv2')], hub_mail_connections: [{ id: 'box1', org_id: ORG, owner_user_id: OWNER, email_address: 'cameron@neuroprogeny.com', status: 'active' }],
      conversations: [], crm_messages: [], hub_mail_sent: [], hub_mail_messages: [], hub_resource_links: [], team_profiles: [], profiles: [], sequences: [], hub_drafts: [],
      hub_touchpoint_situations: [sit('sV1', 'cv1', 'coursework_quiet'), sit('sV2', 'cv2', 'coursework_quiet')],
    }
    for (const c of T.contacts) c.email = `${c.id}@example.com`
    const r = await fu.draftFollowups({ db: memDb(T), orgId: ORG, now: NOW, owner: OWNER, hubUrl: 'https://hub.example', skip: new Set(['sV1']) }, { model, mailbox, budgetMs: 60_000 })
    check('F_COVERED_SKIP', !T.hub_drafts.some((d) => d.source_id === 'sV1') && T.hub_drafts.filter((d) => d.source_id === 'sV2').length === 1, { r, d: T.hub_drafts.map((d) => d.source_id) })
  }

  // ══ hub-ops inbox 004 step 3: the Conversations end ══
  {
    const mk = () => ({
      contacts: [contact('cw'), contact('cq'), contact('cz')],
      hub_touchpoint_situations: [sit('sW', 'cw', 'text_waiting_1h', { message_id: 'm-w' }), sit('sQ', 'cq', 'coursework_quiet')],
      hub_drafts: [
        { id: 'dW', org_id: ORG, contact_id: 'cw', source_table: 'hub_touchpoint_situations', source_id: 'sW', kind: 'followup', channel: 'sms', status: 'pending', body: 'Hi, yes, Tuesday works.', draft_shape: { words: 4 }, created_at: ago(1) },
        { id: 'dQ', org_id: ORG, contact_id: 'cq', source_table: 'hub_touchpoint_situations', source_id: 'sQ', kind: 'followup', channel: 'sms', status: 'pending', body: 'Checking in.', draft_shape: {}, created_at: ago(1) },
      ],
      crm_messages: [{ id: 'sent-1', body: 'Hi! Tuesday at 3 works, see you then.' }],
      kanban_columns: [{ id: 'col-done', org_id: ORG, title: 'Done', sort_order: 4 }, { id: 'col-trash', org_id: ORG, title: 'Trash', sort_order: 6 }], kanban_tasks: [],
    })
    // edited: what was sent differs from the draft
    const T = mk()
    const o = await ts.textSent(memDb(T), ORG, 'cw', NOW, { messageId: 'sent-1', text: 'Hi! Tuesday at 3 works, see you then.' })
    const dW = T.hub_drafts.find((d) => d.id === 'dW'), sW = T.hub_touchpoint_situations.find((x) => x.id === 'sW')
    const n = await fu.learnSentTexts({ db: memDb(T), orgId: ORG, now: NOW, owner: OWNER, hubUrl: 'https://hub.example' }, { model, mailbox, budgetMs: 60_000 })
    // unedited: sent as drafted
    const T2 = mk()
    await ts.textSent(memDb(T2), ORG, 'cw', NOW, { messageId: 'sent-2', text: 'Hi, yes, Tuesday works.' })
    const n2 = await fu.learnSentTexts({ db: memDb(T2), orgId: ORG, now: NOW, owner: OWNER, hubUrl: 'https://hub.example' }, { model, mailbox, budgetMs: 60_000 })
    const dW2 = T2.hub_drafts.find((d) => d.id === 'dW')
    check('F_CONV_SEND', o.closed === 1 && o.waiting === 1 && dW.status === 'sent' && dW.draft_shape.edited === true && dW.draft_shape.sent_message_id === 'sent-1'
      && sW.cleared_at && sW.cleared_reason === 'answered from Conversations' && T.hub_drafts.find((d) => d.id === 'dQ').status === 'pending'
      && n === 1 && dW.lesson === 'Cameron keeps follow-ups to two sentences.' && dW2.status === 'sent' && dW2.draft_shape.edited === false && n2 === 0 && !dW2.lesson,
      { o, dW, sW: [sW.cleared_at, sW.cleared_reason], n, dW2, n2 })
  }
  {
    const T = {
      contacts: [contact('cw'), contact('cq'), contact('cz')],
      hub_touchpoint_situations: [sit('sW', 'cw', 'text_waiting_1h', { message_id: 'm-w' }), sit('sQ', 'cq', 'coursework_quiet')],
      hub_drafts: [
        { id: 'dW', org_id: ORG, contact_id: 'cw', source_table: 'hub_touchpoint_situations', source_id: 'sW', kind: 'followup', channel: 'sms', status: 'pending', body: 'a', created_at: ago(1) },
        { id: 'dQ', org_id: ORG, contact_id: 'cq', source_table: 'hub_touchpoint_situations', source_id: 'sQ', kind: 'followup', channel: 'sms', status: 'pending', body: 'b', created_at: ago(1) },
      ],
    }
    const db = memDb(T)
    const got = [await ts.replyToTheirText(db, ORG, 'cw'), await ts.replyToTheirText(db, ORG, 'cq'), await ts.replyToTheirText(db, ORG, 'cz')]
    check('F_CONV_CONSENT', got[0] === true && got[1] === false && got[2] === false, { got })
    T.hub_drafts.push({ id: 'dS', org_id: ORG, contact_id: 'cw', source_table: 'hub_touchpoint_situations', source_id: 'sW', kind: 'followup', channel: 'sms', status: 'sent', body: 'c' })
    const n = await ts.textNotNeeded(memDb(T), ['sW'], 'a personal contact', NOW)
    const st = (id) => T.hub_drafts.find((d) => d.id === id)
    check('F_NOT_NEEDED', n === 1 && st('dW').status === 'skipped' && st('dW').lesson === 'A person marked a text like this as needing no reply (a personal contact).'
      && st('dQ').status === 'pending' && !st('dQ').lesson && st('dS').status === 'sent' && !st('dS').lesson, { n, d: T.hub_drafts.map((d) => [d.id, d.status, d.lesson]) })
  }

  H.report(rows, active, RED_OF)
})().catch((e) => { console.error(e); process.exit(1) })
