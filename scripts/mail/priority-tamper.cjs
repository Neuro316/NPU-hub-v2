#!/usr/bin/env node
// scripts/mail/priority-tamper.cjs   (inbox learning build 1: the priority control and Handled, hub_251,
// docs/plans/hub-inbox-learning-rulings.md)
//
// Drives the REAL PATCH /api/mail/messages route, src/lib/mail/priority.ts, src/lib/mail/sync.ts (triageOne) and the
// Needs review queue (src/lib/drafts/inbox.ts) against an in-memory database. Gmail and the model are recording fakes,
// and global fetch records every call and fails, so nothing can reach the network.
// Checks, declared from intent before any run:
//   P_REJECT_INVALID          an unknown priority, category or reason, or a reason with nothing to set, is a 400 and
//                             writes nothing
//   P_NOCHANGE_NO_ROW         a save that keeps the priority and the category (even with a reason) writes no feedback
//                             row and leaves the message as it was
//   P_SAME_CONNECTION_ONLY    the corrections triage reads, and the lines the model gets, come from the message's own
//                             connection only; another mailbox's corrections for the same sender, domain and category
//                             are never loaded
//   P_AGENT_PRIORITY_KEPT     a person's save changes priority and category and records one feedback row, but
//                             agent_priority and agent_category on the message stay what triage said
//   P_HANDLED_NO_SIDE_EFFECTS marking Handled (status done) sets the status, writes no feedback row, makes no Gmail or
//                             network call, leaves the draft row as it is, and takes the message out of Needs review
//
//   badvalue    the validator takes any priority, category and reason as given           {P_REJECT_INVALID}
//   nochange    the no-change early return is skipped                                     {P_NOCHANGE_NO_ROW}
//   crossconn   the correction lookup drops its connection filter                         {P_SAME_CONNECTION_ONLY}
//   agentwrite  the person's save also writes agent_priority                              {P_AGENT_PRIORITY_KEPT}
//   handledfx   Handled also records a feedback row and calls Gmail                       {P_HANDLED_NO_SIDE_EFFECTS}
// TAMPER=1 reddens the sum (5).
const H = require('../agent/lib/harness.cjs')

const P = 'lib/mail/priority.ts', R = 'app/api/mail/messages/route.ts'
const TAMPERS = {
  badvalue: [
    [P, 'const priority = body.priority === undefined ? null : PRIORITY_VALUES.find((p) => p === body.priority)', 'const priority = body.priority === undefined ? null : body.priority'],
    [P, 'const category = body.category === undefined ? null : CATEGORIES.find((c) => c === body.category)', 'const category = body.category === undefined ? null : body.category'],
    [P, 'const reason = body.reason == null ? null : PRIORITY_REASONS.find((r) => r === body.reason)', 'const reason = body.reason == null ? null : body.reason'],
  ],
  nochange: [[R, '  if (!changed) return NextResponse.json(', '  if (false as boolean) return NextResponse.json(']],
  crossconn: [[P, ".select(COLS).eq('connection_id', connectionId)", '.select(COLS)']],
  agentwrite: [[R, ".update({ priority: toPriority, category: toCategory, priority_source: 'user',", ".update({ priority: toPriority, agent_priority: toPriority, category: toCategory, priority_source: 'user',"]],
  handledfx: [[R, "  const { error } = await ctx.db.from('hub_mail_messages').update({ status: body.status }).eq('id', msg.id)",
    "  await ctx.db.from('hub_priority_feedback').insert({ message_id: msg.id, connection_id: msg.connection_id, user_priority: 'normal', user_category: 'lead' })\n" +
    "  await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/x/modify', { method: 'POST' }).catch(() => null)\n" +
    "  const { error } = await ctx.db.from('hub_mail_messages').update({ status: body.status }).eq('id', msg.id)"]],
}
const RED_OF = {
  badvalue: ['P_REJECT_INVALID'], nochange: ['P_NOCHANGE_NO_ROW'], crossconn: ['P_SAME_CONNECTION_ONLY'],
  agentwrite: ['P_AGENT_PRIORITY_KEPT'], handledfx: ['P_HANDLED_NO_SIDE_EFFECTS'],
}
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-priority')

// every outside call is recorded: Gmail through its modules, anything else through fetch
const OUTSIDE = []
const recorder = (mod) => new Proxy({}, { get: (_t, name) => (...a) => { OUTSIDE.push(`${mod}.${String(name)}`); return Promise.reject(new Error('offline')) } })
global.fetch = async (url) => { OUTSIDE.push(`fetch ${String(url)}`); throw new Error('offline') }
const MODEL = { calls: [] }
const CATEGORIES = ['scheduling', 'lead', 'participant_support', 'partner_outreach', 'personal', 'legal_financial',
  'clinical', 'vendor_billing', 'security_alert', 'newsletter', 'spam']
const load = H.install(out, {
  '@/lib/mail/gmail': {
    ...recorder('gmail'),
    getMessageForTriage: async (_t, id) => ({ threadId: 't', fromName: 'Lee', fromAddress: 'Lee@Example.com', subject: `SECRETSUBJECT ${id}`, receivedAt: new Date().toISOString(), body: 'SECRETBODY', rfcMessageId: null, references: null }),
  },
  '@/lib/drafts/gmail-drafts': recorder('gmail-drafts'),
  '@/lib/mail/triage': {
    CATEGORIES, PRIORITIES: ['urgent', 'normal', 'low'],
    classifyEmail: async (_msg, lines = []) => { MODEL.calls.push(lines); return { category: 'lead', priority: 'normal', summary: 'A question.', suggested_action: 'Reply.' } },
  },
})
const route = load(R), priority = load(P), sync = load('lib/mail/sync.ts'), inbox = load('lib/drafts/inbox.ts')

const ORG = '00000000-0000-0000-0000-0000000000a1'
const ME = '00000000-0000-4000-8000-0000000000a1'
const BOX_A = '00000000-0000-4000-8000-00000000b0a1', BOX_B = '00000000-0000-4000-8000-00000000b0a2'
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const ago = (h) => new Date(Date.now() - h * 3_600_000).toISOString()

function world() {
  const msg = (n, extra = {}) => ({ id: U(n), connection_id: BOX_A, from_address: 'lee@example.com', priority: 'normal', category: 'lead',
    agent_priority: 'normal', agent_category: 'lead', priority_source: 'agent', priority_reason: null, status: 'new', triaged_at: ago(1), created_at: ago(1), ...extra })
  const fb = (id, conn, h, extra = {}) => ({ id, message_id: U(90), connection_id: conn, sender_address: 'lee@example.com', sender_domain: 'example.com',
    agent_priority: 'normal', user_priority: 'urgent', agent_category: 'lead', user_category: 'lead', reason: 'key_relationship', created_by: ME, created_at: ago(h), ...extra })
  return {
    hub_mail_connections: [
      { id: BOX_A, org_id: ORG, owner_user_id: ME, email_address: 'a@neuroprogeny.com', visibility: 'shared', status: 'active' },
      { id: BOX_B, org_id: ORG, owner_user_id: ME, email_address: 'b@neuroprogeny.com', visibility: 'private', status: 'active' },
    ],
    hub_mail_messages: [msg(1), msg(2), msg(3), msg(4), { id: U(5), connection_id: BOX_A, gmail_message_id: 'gm5', triage_attempts: 0, triaged_at: null, status: 'new', created_at: ago(1) }],
    hub_priority_feedback: [
      fb('a-sender', BOX_A, 5),
      fb('a-domain', BOX_A, 6, { sender_address: 'kim@example.com' }),
      fb('b-sender', BOX_B, 1, { user_category: 'newsletter' }),
      fb('b-domain', BOX_B, 2, { sender_address: 'pat@example.com', user_category: 'newsletter' }),
      fb('b-category', BOX_B, 3, { sender_address: 'x@elsewhere.org', sender_domain: 'elsewhere.org', user_category: 'newsletter' }),
    ],
    hub_drafts: [{ id: 'd3', source_table: 'hub_mail_messages', source_id: U(3), connection_id: BOX_A, status: 'drafted' }],
  }
}

function memDb(T) {
  const cmp = (a, b) => { const x = Date.parse(a), y = Date.parse(b); return Number.isNaN(x) || Number.isNaN(y) ? String(a).localeCompare(String(b)) : x - y }
  const writes = []
  return {
    writes,
    rpc: async () => ({ data: null, error: null }),
    from(table) {
      const ops = []
      const b = {}
      for (const m of ['select', 'eq', 'neq', 'is', 'not', 'in', 'gt', 'gte', 'lt', 'ilike', 'or', 'order', 'limit', 'insert', 'update']) b[m] = (...a) => { ops.push([m, a]); return b }
      const filt = (rows) => {
        for (const [m, a] of ops) {
          if (m === 'eq') rows = rows.filter((r) => r[a[0]] === a[1])
          if (m === 'neq') rows = rows.filter((r) => r[a[0]] !== a[1])
          if (m === 'is') rows = rows.filter((r) => (r[a[0]] ?? null) === a[1])
          if (m === 'in') rows = rows.filter((r) => a[1].includes(r[a[0]]))
          if (m === 'lt') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) < 0)
        }
        return rows
      }
      const exec = (mode) => {
        T[table] = T[table] || []
        const ins = ops.find((o) => o[0] === 'insert'), upd = ops.find((o) => o[0] === 'update')
        if (ins) { const row = { id: `${table}-${T[table].length + 1}`, created_at: new Date().toISOString(), ...ins[1][0] }; T[table].push(row); writes.push(table); return { data: row, error: null } }
        if (upd) { const rows = filt(T[table]); for (const r of rows) Object.assign(r, upd[1][0]); writes.push(table); return { data: rows, error: null } }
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

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })

;(async () => {
  const ctxFor = (db) => ({ db, userId: ME, isSuperadmin: true, orgIds: [ORG], orgRoles: {} })
  const patch = async (W, body) => { const db = memDb(W); global.__ctx = ctxFor(db); const r = await route.PATCH({ json: async () => body }); return { ...r, db } }
  const msgOf = (W, n) => W.hub_mail_messages.find((m) => m.id === U(n))

  // P_REJECT_INVALID
  {
    const W = world()
    const bad = [
      { id: U(1), priority: 'critical' },
      { id: U(1), category: 'sales' },
      { id: U(1), priority: 'urgent', reason: 'because' },
      { id: U(1), reason: 'can_wait' },
    ]
    const res = []
    for (const b of bad) res.push(await patch(W, b))
    check('P_REJECT_INVALID', res.every((r) => r.status === 400) && res.every((r) => r.db.writes.length === 0) && W.hub_priority_feedback.length === 5 && msgOf(W, 1).priority === 'normal',
      { statuses: res.map((r) => r.status), writes: res.map((r) => r.db.writes.length) })
  }

  // P_NOCHANGE_NO_ROW
  {
    const W = world()
    const r = await patch(W, { id: U(1), priority: 'normal', category: 'lead', reason: 'can_wait' })
    const m = msgOf(W, 1)
    check('P_NOCHANGE_NO_ROW', r.status === 200 && r.body.changed === false && W.hub_priority_feedback.length === 5 && r.db.writes.length === 0
      && m.priority_source === 'agent' && m.priority_reason === null, { status: r.status, body: r.body, rows: W.hub_priority_feedback.length, writes: r.db.writes })
  }

  // P_SAME_CONNECTION_ONLY
  {
    const W = world()
    const db = memDb(W)
    const loaded = await priority.loadCorrections(db, BOX_A, 'Lee@Example.com')
    MODEL.calls.length = 0
    const ok = await sync.triageOne(db, 'token', { id: U(5), connection_id: BOX_A, gmail_message_id: 'gm5', triage_attempts: 0 })
    const lines = MODEL.calls[0] ?? []
    const ids = loaded.map((c) => c.id).sort()
    check('P_SAME_CONNECTION_ONLY', ok && JSON.stringify(ids) === JSON.stringify(['a-domain', 'a-sender']) && lines.length === 2 && !lines.some((l) => /newsletter|pat@|elsewhere/.test(l))
      && !lines.some((l) => /SECRETSUBJECT|SECRETBODY/.test(l)), { ids, lines })
  }

  // P_AGENT_PRIORITY_KEPT
  {
    const W = world()
    const r = await patch(W, { id: U(2), priority: 'urgent', category: 'partner_outreach', reason: 'key_relationship' })
    const m = msgOf(W, 2)
    const row = W.hub_priority_feedback.find((f) => f.message_id === U(2))
    check('P_AGENT_PRIORITY_KEPT', r.status === 200 && r.body.changed === true && m.priority === 'urgent' && m.category === 'partner_outreach' && m.priority_source === 'user'
      && m.priority_reason === 'key_relationship' && m.agent_priority === 'normal' && m.agent_category === 'lead' && W.hub_priority_feedback.length === 6
      && row && row.agent_priority === 'normal' && row.user_priority === 'urgent' && row.agent_category === 'lead' && row.user_category === 'partner_outreach'
      && row.sender_address === 'lee@example.com' && row.sender_domain === 'example.com' && row.created_by === ME,
      { status: r.status, msg: { p: m.priority, ap: m.agent_priority, c: m.category, ac: m.agent_category, src: m.priority_source }, row })
  }

  // P_HANDLED_NO_SIDE_EFFECTS
  {
    const W = world()
    const viewer = { db: memDb(W), userId: ME, isSuperadmin: true, orgIds: [ORG] }
    const before = await inbox.reviewQueue(viewer)
    OUTSIDE.length = 0
    const r = await patch(W, { id: U(3), status: 'done' })
    const after = await inbox.reviewQueue({ ...viewer, db: memDb(W) })
    const draft = W.hub_drafts.find((d) => d.id === 'd3')
    check('P_HANDLED_NO_SIDE_EFFECTS', r.status === 200 && msgOf(W, 3).status === 'done' && W.hub_priority_feedback.length === 5 && OUTSIDE.length === 0
      && draft.status === 'drafted' && before.messageIds.includes(U(3)) && !after.messageIds.includes(U(3)) && after.count === before.count - 1
      && JSON.stringify(r.db.writes) === JSON.stringify(['hub_mail_messages']),
      { status: r.status, outside: OUTSIDE, rows: W.hub_priority_feedback.length, writes: r.db.writes, before: before.count, after: after.count })
  }

  H.report(rows, active, RED_OF)
})().catch((e) => { console.error(e); process.exit(2) })
