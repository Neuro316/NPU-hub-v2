#!/usr/bin/env node
// scripts/mail/review-tamper.cjs   (Running List q49, Inbox review pane, hub_257)
//
// Drives the REAL review check (src/lib/mail/review-check.ts), the outcome module (src/lib/mail/outcome.ts), the thread
// view (src/lib/mail/thread-view.ts), the PATCH /api/mail/messages route, and the Needs review queue and Learning tab
// (src/lib/drafts/inbox.ts) against an in-memory database. Gmail is a recording fake, and global fetch records every call
// and fails, so nothing can reach the network.
// Checks, declared from intent before any run:
//   Q_REPLY_CLEARS          a message with a Gmail draft (Draft ready) whose draft is gone and whose thread has a reply
//                           sent from the mailbox after it arrived becomes Replied (who, when, the reply's id) and done,
//                           its draft becomes sent, and it leaves Needs review (the count drops by one)
//   Q_REPLY_NO_DRAFT        a message with no Hub draft at all and a reply sent from Gmail becomes Replied with the
//                           reply's id
//   Q_REPLY_BEFORE_IGNORED  a sent message in the thread from BEFORE the message arrived does not mark it Replied
//   Q_REOPEN_HOLDS          Reopen on a Replied message clears the outcome and records reopened_at; the next check does
//                           not close it again with the reply sent before the Reopen
//   Q_GONE_DISMISSES        a Gmail draft gone with no reply, reviewed more than 30 minutes ago, marks the message
//                           Dismissed with the fixed note and the draft rejected; one gone for under 30 minutes, and one
//                           still in Gmail, are left as they are
//   Q_NRN_NO_GMAIL          No reply needed (PATCH {id, no_reply_needed}) on a message whose draft waits in Gmail sets
//                           the outcome, reason, who and done, makes NO Gmail or network call (never sends, never deletes
//                           the Gmail draft), and writes nothing to hub_drafts
//   Q_NRN_BAD_REASON        a reason outside the four is a 400 and writes nothing
//   Q_NRN_TIMELINE          No reply needed writes one contact timeline entry: the message id, the outcome and the
//                           reason, the person who chose it, and no email text
//   Q_BODIES_NOT_STORED     the thread view returns the bodies to the owner, and after the view, the check and No reply
//                           needed, no table row and no log line holds any body text
//   Q_OWNER_SCOPE           bodies are for the owner and Also visible to only: a superadmin who sees a shared mailbox
//                           gets 403 and a private one 404, and Gmail is not called for either; the listed user and the
//                           owner get the thread
//   Q_LEARNING_COUNT        the Learning tab counts No reply needed decisions of the last 30 days per mailbox
//   Q_WITHOUT_REOPENED_AT   on the schema as applied (hub_257, no reopened_at until hub_258), the check still marks a
//                           reply Replied and Reopen still clears the outcome and reopens the message
//
//   keepopen     the Replied write leaves the status as it was                            {Q_REPLY_CLEARS}
//   draftonly    a reply counts only when the message has a Hub draft                     {Q_REPLY_NO_DRAFT}
//   anyreply     the reply's time is not compared with the message's arrival              {Q_REPLY_BEFORE_IGNORED}
//   noreopen     the reply's time is not compared with reopened_at                        {Q_REOPEN_HOLDS}
//   nograce      a draft gone for any time at all dismisses                               {Q_GONE_DISMISSES}
//   nrngmail     No reply needed also deletes the Gmail draft                             {Q_NRN_NO_GMAIL}
//   nrnany       any string is accepted as a reason                                       {Q_NRN_BAD_REASON}
//   notimeline   No reply needed skips the timeline entry                                 {Q_NRN_TIMELINE}
//   storebody    the thread view writes the first body onto the message row               {Q_BODIES_NOT_STORED}
//   sharedbody   the thread view drops the owner rule (anyone who sees the message)       {Q_OWNER_SCOPE}
//   nolearn      Learning reports 0 No reply needed                                       {Q_LEARNING_COUNT}
//   nofallback   the check and Reopen no longer retry without reopened_at                 {Q_WITHOUT_REOPENED_AT}
// TAMPER=1 reddens the sum (12).
const H = require('../agent/lib/harness.cjs')

const RC = 'lib/mail/review-check.ts', O = 'lib/mail/outcome.ts', TV = 'lib/mail/thread-view.ts', I = 'lib/drafts/inbox.ts'
const TAMPERS = {
  keepopen: [[RC, ".update({ status: 'done', outcome: 'replied',", ".update({ outcome: 'replied',"]],
  draftonly: [[RC, '    if (reply) {', '    if (reply && d) {']],
  anyreply: [[RC, 't(m.received_at ?? m.created_at)', '0']],
  noreopen: [[RC, 't(m.reopened_at))', '0)']],
  nograce: [[RC, '    if (now - t(d.reviewed_at ?? d.created_at) <= GONE_AFTER_MS) continue\n', '']],
  nrngmail: [[O, "  const { data: d } = await db.from('hub_drafts').select('contact_id')",
    "  await fetch('https://gmail.googleapis.com/gmail/v1/users/me/drafts/x', { method: 'DELETE' }).catch(() => null)\n  const { data: d } = await db.from('hub_drafts').select('contact_id')"]],
  nrnany: [[O, '  return NO_REPLY_REASONS.find((r) => r === v) ?? null', "  return (typeof v === 'string' ? v : null) as NoReplyReason | null"]],
  notimeline: [[O, '  await logOutcome(db, { orgId: box.org_id, messageId: msg.id', '  if (false as boolean) await logOutcome(db, { orgId: box.org_id, messageId: msg.id']],
  storebody: [[TV, '    thread = await read(box.id, msg.gmail_thread_id)\n',
    "    thread = await read(box.id, msg.gmail_thread_id)\n    await ctx.db.from('hub_mail_messages').update({ summary: thread[0]?.body ?? null }).eq('id', msg.id)\n"]],
  sharedbody: [[TV, '  if (!ownerEquivalent(ctx, box)) return', '  if (false as boolean) return']],
  nolearn: [[I, '      no_reply_needed: noReply.get(b.id) ?? 0,', '      no_reply_needed: 0,']],
  nofallback: [
    [RC, '  if (outcomeMissing(error)) ({ data: msgs, error } = await read(BASE))\n', ''],
    [O, '  if (outcomeMissing(error)) ({ error } = await write(cleared))\n', ''],
  ],
}
const RED_OF = {
  keepopen: ['Q_REPLY_CLEARS'], draftonly: ['Q_REPLY_NO_DRAFT'], anyreply: ['Q_REPLY_BEFORE_IGNORED'], noreopen: ['Q_REOPEN_HOLDS'],
  nograce: ['Q_GONE_DISMISSES'], nrngmail: ['Q_NRN_NO_GMAIL'], nrnany: ['Q_NRN_BAD_REASON'], notimeline: ['Q_NRN_TIMELINE'],
  storebody: ['Q_BODIES_NOT_STORED'], sharedbody: ['Q_OWNER_SCOPE'], nolearn: ['Q_LEARNING_COUNT'], nofallback: ['Q_WITHOUT_REOPENED_AT'],
}
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-review')

// every outside call is recorded: Gmail draft calls through their module, anything else through fetch
const OUTSIDE = []
const recorder = (mod) => new Proxy({}, { get: (_t, name) => (...a) => { OUTSIDE.push(`${mod}.${String(name)}`); return Promise.reject(new Error('offline')) } })
global.fetch = async (url) => { OUTSIDE.push(`fetch ${String(url)}`); throw new Error('offline') }
const load = H.install(out, {
  '@/lib/drafts/gmail-drafts': recorder('gmail-drafts'),
  '@/lib/mail/triage': {
    CATEGORIES: ['scheduling', 'lead', 'participant_support', 'partner_outreach', 'personal', 'legal_financial', 'clinical', 'vendor_billing', 'security_alert', 'newsletter', 'spam'],
    PRIORITIES: ['urgent', 'normal', 'low'], classifyEmail: async () => { throw new Error('offline') },
  },
})
const check = load(RC), outcome = load(O), thread = load(TV), inbox = load(I), route = load('app/api/mail/messages/route.ts')

// every log line is kept, to prove no body is ever logged
const LOGS = []
const orig = { log: console.log, error: console.error, warn: console.warn }
for (const k of ['log', 'error', 'warn']) console[k] = (...a) => { LOGS.push(a.map(String).join(' ')); }

const ORG = '00000000-0000-0000-0000-0000000000a1'
const ME = '00000000-0000-4000-8000-0000000000a1', OTHER = '00000000-0000-4000-8000-0000000000a2', LISTED = '00000000-0000-4000-8000-0000000000a3'
const BOX_A = '00000000-0000-4000-8000-00000000b0a1', BOX_B = '00000000-0000-4000-8000-00000000b0a2'
const CONTACT = '00000000-0000-4000-8000-0000000000c1'
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const NOW = Date.now()
const ago = (h) => new Date(NOW - h * 3_600_000).toISOString()
const SECRET = 'SECRETBODY'

function world() {
  const msg = (n, thread, h, extra = {}) => ({ id: U(n), connection_id: BOX_A, gmail_message_id: `a${n}`, gmail_thread_id: thread, from_address: 'lee@example.com',
    subject: `SECRETSUBJECT ${n}`, summary: 'A question.', status: 'new', received_at: ago(h), created_at: ago(h), ...extra })
  const draft = (id, n, status, extra = {}) => ({ id, source_table: 'hub_mail_messages', source_id: U(n), connection_id: BOX_A, contact_id: null, status, created_at: ago(3), ...extra })
  const sent = (id, thread, h) => ({ connection_id: BOX_A, gmail_message_id: id, gmail_thread_id: thread, to_address: 'lee@example.com', sent_at: ago(h) })
  return {
    hub_mail_connections: [
      { id: BOX_A, org_id: ORG, owner_user_id: ME, email_address: 'a@neuroprogeny.com', visibility: 'shared', status: 'active', also_visible_to: [] },
      { id: BOX_B, org_id: ORG, owner_user_id: ME, email_address: 'b@neuroprogeny.com', visibility: 'private', status: 'active', also_visible_to: [LISTED] },
    ],
    contacts: [{ id: CONTACT, org_id: ORG, email: 'lee@example.com', merged_into_id: null }],
    hub_mail_messages: [
      msg(1, 'b1', 3), msg(2, 'b2', 3), msg(3, 'b3', 3),
      msg(4, 'b4', 6, { status: 'done', outcome: 'replied', outcome_at: ago(4), replied_from: 'a@neuroprogeny.com', replied_gmail_message_id: 'c4' }),
      msg(5, 'b5', 3), msg(6, 'b6', 3), msg(7, 'b7', 3), msg(8, 'b8', 3),
      msg(9, 'b9', 3, { connection_id: BOX_B }),
    ],
    hub_drafts: [
      draft('d1', 1, 'drafted', { gmail_draft_id: 'gd1', reviewed_at: null }),
      draft('d5', 5, 'approved', { gmail_draft_id: 'gd5', reviewed_at: ago(2) }),
      draft('d6', 6, 'approved', { gmail_draft_id: 'gd6', reviewed_at: new Date(NOW - 10 * 60_000).toISOString() }),
      draft('d7', 7, 'approved', { gmail_draft_id: 'gd7', reviewed_at: ago(2) }),
      draft('d8', 8, 'approved', { gmail_draft_id: 'gd8', reviewed_at: ago(1), contact_id: CONTACT }),
      // 3 and 4 carry a draft (rejected: not in Needs review, no Gmail draft) so draftonly cannot hide anyreply or noreopen
      draft('d3', 3, 'rejected'), draft('d4', 4, 'rejected'),
    ],
    hub_mail_sent: [sent('c1', 'b1', 1), sent('c2', 'b2', 1), sent('c3', 'b3', 5), sent('c4', 'b4', 4)],
    activity_log: [],
    hub_priority_feedback: [],
  }
}

// missing: columns the database does not have (a select naming one, or an update writing one, fails with 42703)
function memDb(T, missing = []) {
  const cmp = (a, b) => { const x = Date.parse(a), y = Date.parse(b); return Number.isNaN(x) || Number.isNaN(y) ? String(a).localeCompare(String(b)) : x - y }
  const writes = []
  return {
    writes,
    rpc: async () => ({ data: null, error: null }),
    from(table) {
      const ops = []
      const b = {}
      for (const m of ['select', 'eq', 'neq', 'is', 'not', 'in', 'gt', 'gte', 'lt', 'lte', 'ilike', 'order', 'limit', 'insert', 'update']) b[m] = (...a) => { ops.push([m, a]); return b }
      const filt = (rows) => {
        for (const [m, a] of ops) {
          if (m === 'eq') rows = rows.filter((r) => r[a[0]] === a[1])
          if (m === 'neq') rows = rows.filter((r) => r[a[0]] !== a[1])
          if (m === 'is') rows = rows.filter((r) => (r[a[0]] ?? null) === a[1])
          if (m === 'not' && a[1] === 'is') rows = rows.filter((r) => (r[a[0]] ?? null) !== a[2])
          if (m === 'in') rows = rows.filter((r) => a[1].includes(r[a[0]]))
          if (m === 'gt') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) > 0)
          if (m === 'gte') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) >= 0)
          if (m === 'lte') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) <= 0)
          if (m === 'lt') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) < 0)
          if (m === 'ilike') rows = rows.filter((r) => String(r[a[0]] ?? '').toLowerCase() === String(a[1]).replace(/\\(.)/g, '$1').toLowerCase())
        }
        return rows
      }
      const exec = (mode) => {
        T[table] = T[table] || []
        const sel = ops.find((o) => o[0] === 'select'), up = ops.find((o) => o[0] === 'update')
        if (missing.some((c) => (sel && String(sel[1][0] ?? '').includes(c)) || (up && c in up[1][0]))) return { data: null, error: { code: '42703' } }
        const ins = ops.find((o) => o[0] === 'insert'), upd = ops.find((o) => o[0] === 'update')
        if (ins) { const row = { id: `${table}-${T[table].length + 1}`, created_at: new Date().toISOString(), ...ins[1][0] }; T[table].push(row); writes.push({ table, row: ins[1][0] }); return { data: row, error: null } }
        if (upd) { const rows = filt(T[table]); for (const r of rows) Object.assign(r, upd[1][0]); writes.push({ table, row: upd[1][0] }); return { data: rows.map((r) => ({ ...r })), error: null } }
        let rows = filt(T[table].slice())
        const ord = ops.find((o) => o[0] === 'order')
        if (ord) rows.sort((x, y) => (ord[1][1]?.ascending === false ? -1 : 1) * cmp(x[ord[1][0]], y[ord[1][0]]))
        const lim = ops.find((o) => o[0] === 'limit'); if (lim) rows = rows.slice(0, lim[1][0])
        return { data: mode === 'one' ? rows[0] ?? null : rows.map((r) => ({ ...r })), error: null }
      }
      b.single = () => ({ then: (res, rej) => Promise.resolve(exec('one')).then(res, rej) })
      b.maybeSingle = b.single
      b.then = (res, rej) => Promise.resolve(exec('many')).then(res, rej)
      return b
    },
  }
}

// Gmail for the check: headers and draft existence only
const GONE = new Set(['gd1', 'gd5', 'gd6'])
const fakeGmail = () => ({ replyFrom: async () => 'a@neuroprogeny.com', draftExists: async (id) => !GONE.has(id) })
// Gmail for the thread view: records every read
const READS = []
const reader = async (connectionId, threadId) => {
  READS.push(`${connectionId}/${threadId}`)
  return [
    { id: 'a1', from: 'Lee <lee@example.com>', to: 'a@neuroprogeny.com', date: ago(3), subject: 'Hello', body: `${SECRET} the question` },
    { id: 'c1', from: 'A <a@neuroprogeny.com>', to: 'lee@example.com', date: ago(1), subject: 'Re: Hello', body: `${SECRET} the answer` },
  ]
}

const rows = []
const check_ = (id, ok, got) => rows.push({ id, ok: !!ok, got })
const viewer = (db, userId = ME) => ({ db, userId, isSuperadmin: true, orgIds: [ORG], orgRoles: {} })
const runCheck = (W) => check.checkMailbox(memDb(W), { id: BOX_A, org_id: ORG }, fakeGmail(), NOW, NOW + 60_000)
const patch = async (W, body, userId = ME) => { const db = memDb(W); global.__ctx = viewer(db, userId); const r = await route.PATCH({ json: async () => body }); return { ...r, db } }
const msgOf = (W, n) => W.hub_mail_messages.find((m) => m.id === U(n))
const draftOf = (W, id) => W.hub_drafts.find((d) => d.id === id)

;(async () => {
  // one check run over messages 1, 2, 3, 5, 6, 7
  {
    const W = world()
    const before = await inbox.reviewQueue(viewer(memDb(W)))
    const res = await runCheck(W)
    const after = await inbox.reviewQueue(viewer(memDb(W)))
    const m1 = msgOf(W, 1), m2 = msgOf(W, 2), m3 = msgOf(W, 3), m5 = msgOf(W, 5), m6 = msgOf(W, 6), m7 = msgOf(W, 7)
    const sentAt = W.hub_mail_sent.find((s) => s.gmail_message_id === 'c1').sent_at

    check_('Q_REPLY_CLEARS', m1.outcome === 'replied' && m1.status === 'done' && m1.replied_from === 'a@neuroprogeny.com' && m1.replied_gmail_message_id === 'c1'
      && m1.outcome_at === sentAt && m1.outcome_by === null && draftOf(W, 'd1').status === 'sent'
      && before.messageIds.includes(U(1)) && !after.messageIds.includes(U(1)) && after.count === before.count - 1,
      { m1: { o: m1.outcome, s: m1.status, from: m1.replied_from, id: m1.replied_gmail_message_id }, d1: draftOf(W, 'd1').status, before: before.count, after: after.count })

    check_('Q_REPLY_NO_DRAFT', m2.outcome === 'replied' && m2.replied_gmail_message_id === 'c2', { m2: { o: m2.outcome, id: m2.replied_gmail_message_id } })

    check_('Q_REPLY_BEFORE_IGNORED', (m3.outcome ?? null) === null && m3.status === 'new', { m3: { o: m3.outcome, s: m3.status } })

    check_('Q_GONE_DISMISSES', m5.outcome === 'dismissed' && m5.status === 'done' && m5.outcome_note === outcome.DISMISSED_NOTE && draftOf(W, 'd5').status === 'rejected'
      && (m6.outcome ?? null) === null && m6.status === 'new' && draftOf(W, 'd6').status === 'approved'
      && (m7.outcome ?? null) === null && m7.status === 'new' && draftOf(W, 'd7').status === 'approved' && res.dismissed === 1,
      { m5: [m5.outcome, m5.outcome_note], d5: draftOf(W, 'd5').status, m6: m6.outcome, d6: draftOf(W, 'd6').status, m7: m7.outcome, res })
  }

  // Q_REOPEN_HOLDS
  {
    const W = world()
    const r = await patch(W, { id: U(4), status: 'new' })
    const m4 = msgOf(W, 4)
    const cleared = r.status === 200 && (m4.outcome ?? null) === null && m4.replied_gmail_message_id === null && m4.status === 'new' && !!m4.reopened_at
    await runCheck(W)
    check_('Q_REOPEN_HOLDS', cleared && (msgOf(W, 4).outcome ?? null) === null && msgOf(W, 4).status === 'new',
      { status: r.status, cleared, after: { o: msgOf(W, 4).outcome, s: msgOf(W, 4).status, reopened: msgOf(W, 4).reopened_at } })
  }

  // Q_NRN_NO_GMAIL
  {
    const W = world()
    const d8 = { ...draftOf(W, 'd8') }
    OUTSIDE.length = 0
    const r = await patch(W, { id: U(8), no_reply_needed: 'handled_elsewhere' })
    const m8 = msgOf(W, 8)
    check_('Q_NRN_NO_GMAIL', r.status === 200 && m8.outcome === 'no_reply_needed' && m8.outcome_reason === 'handled_elsewhere' && m8.outcome_by === ME && m8.status === 'done'
      && !!m8.outcome_at && OUTSIDE.length === 0 && JSON.stringify(draftOf(W, 'd8')) === JSON.stringify(d8) && !r.db.writes.some((w) => w.table === 'hub_drafts'),
      { status: r.status, m8: [m8.outcome, m8.outcome_reason, m8.status], outside: OUTSIDE, writes: r.db.writes.map((w) => w.table) })
  }

  // Q_NRN_BAD_REASON
  {
    const W = world()
    const res = [await patch(W, { id: U(8), no_reply_needed: 'later' }), await patch(W, { id: U(8), no_reply_needed: '' })]
    check_('Q_NRN_BAD_REASON', res.every((r) => r.status === 400) && res.every((r) => r.db.writes.length === 0) && msgOf(W, 8).status === 'new' && (msgOf(W, 8).outcome ?? null) === null,
      { statuses: res.map((r) => r.status), writes: res.map((r) => r.db.writes.length) })
  }

  // Q_NRN_TIMELINE
  {
    const W = world()
    await patch(W, { id: U(8), no_reply_needed: 'fyi' })
    const log = W.activity_log
    const e = log[0]
    check_('Q_NRN_TIMELINE', log.length === 1 && e.action === 'email_no_reply_needed' && e.contact_id === CONTACT && e.org_id === ORG && e.entity_id === U(8)
      && JSON.stringify(e.details?.event_data) === JSON.stringify({ outcome: 'no_reply_needed', reason: 'fyi' }) && e.details?.actor_user_id === ME
      && !/SECRETSUBJECT|SECRETBODY|A question/.test(JSON.stringify(e)), { log })
  }

  // Q_BODIES_NOT_STORED
  {
    const W = world()
    LOGS.length = 0
    const v = await thread.threadForViewer(viewer(memDb(W)), U(1), reader)
    await runCheck(W)
    await patch(W, { id: U(8), no_reply_needed: 'spam' })
    const returned = v.ok && v.messages.length === 2 && v.messages.every((x) => x.body.includes(SECRET)) && v.messages.find((x) => x.is_this)?.id === 'a1'
    check_('Q_BODIES_NOT_STORED', returned && !JSON.stringify(W).includes(SECRET) && !LOGS.some((l) => l.includes(SECRET)),
      { returned, stored: JSON.stringify(W).includes(SECRET), logged: LOGS.filter((l) => l.includes(SECRET)).length })
  }

  // Q_OWNER_SCOPE
  {
    const W = world()
    READS.length = 0
    const shared = await thread.threadForViewer(viewer(memDb(W), OTHER), U(1), reader)
    const priv = await thread.threadForViewer(viewer(memDb(W), OTHER), U(9), reader)
    const refused = READS.length
    const listed = await thread.threadForViewer(viewer(memDb(W), LISTED), U(9), reader)
    const owner = await thread.threadForViewer(viewer(memDb(W), ME), U(1), reader)
    check_('Q_OWNER_SCOPE', !shared.ok && shared.status === 403 && shared.error === thread.NOT_OWNER && !priv.ok && priv.status === 404 && refused === 0
      && listed.ok && owner.ok && READS.length === 2,
      { shared: shared.ok ? 'ok' : shared.status, priv: priv.ok ? 'ok' : priv.status, refused, listed: listed.ok, owner: owner.ok, reads: READS })
  }

  // Q_LEARNING_COUNT
  {
    const W = world()
    const nrn = (n, box, days) => ({ id: U(n), connection_id: box, gmail_message_id: `a${n}`, gmail_thread_id: `b${n}`, status: 'done', outcome: 'no_reply_needed',
      outcome_reason: 'fyi', outcome_at: new Date(NOW - days * 86_400_000).toISOString(), created_at: ago(24 * days) })
    W.hub_mail_messages.push(nrn(20, BOX_A, 1), nrn(21, BOX_A, 2), nrn(22, BOX_A, 40), nrn(23, BOX_B, 1))
    const L = await inbox.learning(viewer(memDb(W)), NOW)
    const of = (id) => L.mailboxes.find((b) => b.id === id)?.no_reply_needed
    check_('Q_LEARNING_COUNT', of(BOX_A) === 2 && of(BOX_B) === 1, { a: of(BOX_A), b: of(BOX_B) })
  }

  // Q_WITHOUT_REOPENED_AT
  {
    const W = world()
    const NO = ['reopened_at']
    const res = await check.checkMailbox(memDb(W, NO), { id: BOX_A, org_id: ORG }, fakeGmail(), NOW, NOW + 60_000)
    const db = memDb(W, NO); global.__ctx = viewer(db)
    const r = await route.PATCH({ json: async () => ({ id: U(4), status: 'new' }) })
    const m4 = msgOf(W, 4)
    check_('Q_WITHOUT_REOPENED_AT', res.error === null && msgOf(W, 1).outcome === 'replied' && r.status === 200 && (m4.outcome ?? null) === null && m4.status === 'new',
      { res, m1: msgOf(W, 1).outcome, reopen: r.status, m4: [m4.outcome, m4.status] })
  }

  Object.assign(console, orig)
  H.report(rows, active, RED_OF)
})().catch((e) => { Object.assign(console, orig); console.error(e); process.exit(2) })
