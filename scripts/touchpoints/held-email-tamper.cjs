#!/usr/bin/env node
// scripts/touchpoints/held-email-tamper.cjs   (hub-ops outbox 017: every email follow-up draft has ONE place)
//
// Runs the real placement and move (src/lib/touchpoints/held-email.ts), the Inbox's own Needs review rule
// (src/lib/drafts/review-state.ts needsReviewOf) and the real contact route (GET /api/crm/contacts/[id]/waiting) against
// an in-memory database. Checks, from intent:
//   H_MOVE     a held email follow-up whose person has an open Inbox message with no Inbox draft moves there: that
//              message gets ONE Inbox draft (pending, the held subject and text, its thread and mailbox), the Inbox's
//              Needs review rule now lists the message, the held row is rejected and marked moved_to_inbox, and the
//              situation links that message (so the #np-follow-ups line opens it in the Inbox)
//   H_COVER    the person's message already has an Inbox draft in review: no second Inbox draft; the held one is
//              rejected as covered and the situation links the message
//   H_STAY     no Inbox message at all: the held draft stays pending and nothing is written to the Inbox
//   H_CLOSED   a message that is done (handled) never takes a draft: the follow-up stays for the contact's page
//   H_HANDLED  a message whose Inbox draft was already sent, skipped or rejected never takes a second one
//   H_CONTACT  the contact's Waiting on us route marks a situation whose email draft is held (draft: true), and not one
//              whose draft moved to the Inbox
//   H_OFF      a follow-up type switched off in hub_followup_modes (Shane, Dec 5 2:23 PM CST) is left alone: its held
//              draft is not moved to Needs review and not shown on the contact's page; the run retires it (rejected,
//              draft_shape.retired_type_off and retired_from_status for the rollback) and writes nothing else
//   H_NO_TASK  nothing here writes the Task Manager (Shane, hub-ops inbox 010: no board card, column or task for a
//              follow-up, ever)
//
//   nomove      a draft with a thread is left held                         {H_MOVE}
//   nocover     a message already in review is not recognised              {H_COVER}
//   dropnothread  a draft with no thread is retired as if covered          {H_STAY}
//   closedok    a done message takes the draft                             {H_CLOSED}
//   handledok   a message with a handled Inbox draft takes another         {H_HANDLED}
//   nodraftflag the contact route never marks a held draft                 {H_CONTACT}
//   taskwrite   a moved draft also writes a task                           {H_NO_TASK}
//   offsurfaced an off type's draft is placed like any other              {H_OFF}
// TAMPER=1 reddens the sum (8).
const fs = require('fs')
const H = require('../agent/lib/harness.cjs')

const HE = 'lib/touchpoints/held-email.ts', WR = 'app/api/crm/contacts/[id]/waiting/route.ts'
const TAMPERS = {
  nomove: [[HE, "      if (p.to === 'contact') { out.stay++; continue }", "      if (p.to !== 'covered') { out.stay++; continue }"]],
  nocover: [[HE, '  if (t.draftStatus && (REVIEW_STATUSES as readonly string[]).includes(t.draftStatus)) return { to: \'covered\', m: t.m }\n', '']],
  dropnothread: [[HE, "  if (!t || !t.m.gmail_thread_id) return { to: 'contact', why: 'no_thread' }",
    "  if (!t || !t.m.gmail_thread_id) return { to: 'covered', m: { id: 'none', connection_id: '', gmail_thread_id: '', status: null, owner_user_id: null } }"]],
  closedok: [[HE, "  if (t.m.status === 'done') return { to: 'contact', why: 'message_closed' }\n", '']],
  handledok: [[HE, "  return { to: 'contact', why: 'inbox_draft_handled' }", "  return { to: 'inbox', m: t.m }"]],
  nodraftflag: [[WR, 'draft: held.has(r.id) }', 'draft: false }']],
  offsurfaced: [[HE, '      if (isOffKind((sit as any).kind, m)) {', '      if (false) {']],
  taskwrite: [[HE, '      if (((upd ?? []) as any[]).length) await linkInbox(db, sit, p.m.id, now)', "      if (((upd ?? []) as any[]).length) { await linkInbox(db, sit, p.m.id, now); await db.from('kanban_tasks').insert({ title: 'Follow-up' }) }"]],
}
const RED_OF = { nomove: ['H_MOVE'], nocover: ['H_COVER'], dropnothread: ['H_STAY'], closedok: ['H_CLOSED'], handledok: ['H_HANDLED'], nodraftflag: ['H_CONTACT'], taskwrite: ['H_NO_TASK'], offsurfaced: ['H_OFF'] }
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-heldemail')
const load = H.install(out)
const held = load(HE), review = load('lib/drafts/review-state.ts'), route = load(WR)

const ORG = '00000000-0000-0000-0000-000000000001', BOX = 'box-1', USER = 'user-1'
const NOW = Date.parse('2026-12-05T19:00:00Z')

/** In-memory tables: eq/neq/is/in/order/limit, insert, update with select. Records every write. */
function memDb(seed) {
  const T = JSON.parse(JSON.stringify(seed))
  const writes = []
  const match = (rows, ops) => {
    let r = rows
    for (const [m, a] of ops) {
      if (m === 'eq') r = r.filter((x) => x[a[0]] === a[1])
      if (m === 'neq') r = r.filter((x) => x[a[0]] !== a[1])
      if (m === 'is') r = r.filter((x) => (x[a[0]] ?? null) === a[1])
      if (m === 'in') r = r.filter((x) => a[1].includes(x[a[0]]))
    }
    const ord = ops.find((o) => o[0] === 'order')
    if (ord) { const [k, opt] = ord[1]; const asc = !opt || opt.ascending !== false; r = r.slice().sort((p, q) => (p[k] > q[k] ? 1 : p[k] < q[k] ? -1 : 0) * (asc ? 1 : -1)) }
    const lim = ops.find((o) => o[0] === 'limit')
    return lim ? r.slice(0, lim[1][0]) : r
  }
  const db = H.stubDb({}, {
    table: (table, ops, mode) => {
      T[table] = T[table] || []
      const w = ops.find((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))
      if (w) {
        writes.push({ table, op: w[0] })
        if (w[0] === 'insert') {
          const row = { id: `${table}-${T[table].length + 1}`, ...w[1][0] }
          // hub_drafts_once: unique (source_table, source_id, kind)
          if (table === 'hub_drafts' && T[table].some((x) => x.source_table === row.source_table && x.source_id === row.source_id && x.kind === row.kind)) return { data: null, error: { code: '23505' } }
          T[table].push(row); return { data: mode === 'many' ? [row] : row, error: null }
        }
        const hit = match(T[table], ops)
        for (const r of hit) Object.assign(r, w[1][0])
        return { data: hit.map((r) => ({ id: r.id })), error: null }
      }
      const rows = match(T[table], ops)
      return mode === 'maybeSingle' || mode === 'single' ? { data: rows[0] ?? null, error: null } : { data: rows, error: null }
    },
  })
  return { db, T, writes }
}

/** One person waiting on a coursework follow-up, its email draft held in the Hub; msg: their latest Inbox message. */
function world({ msg = null, inboxDraft = null } = {}) {
  return memDb({
    contacts: [{ id: 'c-1', org_id: ORG, email: 'person@example.com', phone: null, custom_fields: {} }],
    hub_mail_connections: [{ id: BOX, org_id: ORG, owner_user_id: USER, status: 'active', email_address: 'cameron@example.com', scopes: [] }],
    hub_mail_messages: msg ? [{ id: 'm-1', connection_id: BOX, gmail_thread_id: 'abc123', from_address: 'person@example.com', received_at: '2026-12-04T12:00:00Z', status: msg }] : [],
    hub_touchpoint_situations: [{ id: 's-1', org_id: ORG, contact_id: 'c-1', kind: 'coursework_quiet', waiting_since: '2026-11-22T00:00:00Z', severity: 'amber', detail: {}, task_id: null, cleared_at: null }],
    hub_drafts: [
      { id: 'd-1', org_id: ORG, kind: 'followup', source_table: 'hub_touchpoint_situations', source_id: 's-1', contact_id: 'c-1', channel: 'email', status: 'pending',
        connection_id: BOX, gmail_thread_id: null, subject: 'Checking in', body: 'Hi, how are the lessons going?', to_header: 'person@example.com', draft_shape: { words: 6 }, created_at: '2026-12-04T13:00:00Z' },
      ...(inboxDraft ? [{ id: 'd-2', org_id: ORG, kind: 'support', source_table: 'hub_mail_messages', source_id: 'm-1', contact_id: 'c-1', connection_id: BOX, gmail_thread_id: 'abc123', status: inboxDraft, created_at: '2026-12-04T12:05:00Z' }] : []),
    ],
  })
}

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })
const allWrites = []

;(async () => {
  // H_MOVE
  {
    const w = world({ msg: 'new' })
    const r = await held.rehomeHeldEmails(w.db, ORG, NOW)
    allWrites.push(...w.writes)
    const inbox = w.T.hub_drafts.filter((d) => d.kind === 'support' && d.source_id === 'm-1')
    const d1 = w.T.hub_drafts.find((d) => d.id === 'd-1')
    const listed = await review.needsReviewOf(w.db, { messageIds: ['m-1'] })
    const i = inbox[0] ?? {}
    check('H_MOVE', r.moved === 1 && inbox.length === 1 && i.status === 'pending' && i.body === 'Hi, how are the lessons going?' && i.subject === 'Checking in'
      && i.gmail_thread_id === 'abc123' && i.connection_id === BOX && listed.get('m-1') === 'pending'
      && d1.status === 'rejected' && d1.draft_shape.moved_to_inbox === 'm-1' && w.T.hub_touchpoint_situations[0].detail.inbox_message_id === 'm-1',
      { r, inbox: inbox.length, held: d1.status, listed: listed.get('m-1') ?? null })
  }

  // H_COVER
  {
    const w = world({ msg: 'new', inboxDraft: 'pending' })
    const r = await held.rehomeHeldEmails(w.db, ORG, NOW)
    allWrites.push(...w.writes)
    const inbox = w.T.hub_drafts.filter((d) => d.kind === 'support')
    const d1 = w.T.hub_drafts.find((d) => d.id === 'd-1')
    const drafted = held.placeOf({ m: { id: 'm-1', connection_id: BOX, gmail_thread_id: 'abc123', status: 'new', owner_user_id: USER }, draft: 'other', draftStatus: 'drafted' })
    check('H_COVER', r.covered === 1 && inbox.length === 1 && d1.status === 'rejected' && w.T.hub_touchpoint_situations[0].detail.inbox_message_id === 'm-1' && drafted.to === 'covered',
      { r, inbox: inbox.length, held: d1.status, drafted: drafted.to })
  }

  // H_STAY
  {
    const w = world()
    const r = await held.rehomeHeldEmails(w.db, ORG, NOW)
    allWrites.push(...w.writes)
    check('H_STAY', r.stay === 1 && w.T.hub_drafts[0].status === 'pending' && w.T.hub_drafts.length === 1 && !w.writes.length,
      { r, held: w.T.hub_drafts[0].status, writes: w.writes })
  }

  // H_CLOSED and H_HANDLED: the placement rule itself (pure), so no other tamper can hide them
  {
    const m = (status) => ({ id: 'm-1', connection_id: BOX, gmail_thread_id: 'abc123', status, owner_user_id: USER })
    const p = held.placeOf({ m: m('done'), draft: null, draftStatus: null })
    const open = held.placeOf({ m: m('new'), draft: null, draftStatus: null })
    check('H_CLOSED', p.to === 'contact' && p.why === 'message_closed' && open.to === 'inbox', { done: p, open: open.to })
  }
  {
    const m = { id: 'm-1', connection_id: BOX, gmail_thread_id: 'abc123', status: 'new', owner_user_id: USER }
    const got = ['sent', 'skipped', 'rejected', 'approved', 'edited'].map((st) => [st, held.placeOf({ m, draft: 'other', draftStatus: st })])
    check('H_HANDLED', got.every(([, p]) => p.to === 'contact' && p.why === 'inbox_draft_handled'), got)
  }

  // H_CONTACT
  {
    const w = world()
    w.T.hub_touchpoint_situations.push({ id: 's-2', org_id: ORG, contact_id: 'c-1', kind: 'discovery_no_followup', waiting_since: '2026-12-01T00:00:00Z', severity: 'amber', detail: {}, task_id: null, cleared_at: null })
    w.T.hub_drafts.push({ id: 'd-3', org_id: ORG, kind: 'followup', source_table: 'hub_touchpoint_situations', source_id: 's-2', contact_id: 'c-1', channel: 'email', status: 'rejected', draft_shape: { moved_to_inbox: 'm-9' } })
    // the route wants a uuid contact id
    const CID = '11111111-1111-4111-8111-111111111111'
    w.T.contacts[0].id = CID
    for (const s of w.T.hub_touchpoint_situations) s.contact_id = CID
    global.__ctx = { userId: USER, orgIds: [ORG], orgRoles: { [ORG]: 'admin' }, isSuperadmin: false, db: w.db }
    const r = await route.GET({}, { params: { id: CID } })
    const by = new Map(((r.body && r.body.waiting) || []).map((x) => [x.id, x.draft]))
    check('H_CONTACT', r.status === 200 && by.get('s-1') === true && by.get('s-2') === false, { status: r.status, waiting: r.body })
  }

  // H_OFF
  {
    const CID = '22222222-2222-4222-8222-222222222222'
    const w = world({ msg: 'new' })
    w.T.contacts[0].id = CID
    const sit = w.T.hub_touchpoint_situations[0]
    Object.assign(sit, { contact_id: CID, kind: 'inbound_no_reply', detail: { message_id: 'm-1' } })
    w.T.hub_drafts[0].contact_id = CID
    w.T.org_settings = [{ org_id: ORG, setting_key: 'hub_followup_modes', setting_value: { inbound_no_reply: 'off' } }]
    global.__ctx = { userId: USER, orgIds: [ORG], orgRoles: { [ORG]: 'admin' }, isSuperadmin: false, db: w.db }
    const view = await route.GET({}, { params: { id: CID } })
    const shown = ((view.body && view.body.waiting) || []).find((x) => x.id === 's-1')
    const r = await held.rehomeHeldEmails(w.db, ORG, NOW)
    allWrites.push(...w.writes)
    const d1 = w.T.hub_drafts.find((d) => d.id === 'd-1')
    check('H_OFF', shown && shown.draft === false && r.retired === 1 && r.moved === 0 && d1.status === 'rejected'
      && d1.draft_shape.retired_type_off === 'inbound_no_reply' && d1.draft_shape.retired_from_status === 'pending'
      && !w.T.hub_drafts.some((d) => d.kind === 'support') && !sit.detail.inbox_message_id,
      { shown, r, held: d1.status, shape: d1.draft_shape })
  }

  // H_NO_TASK
  {
    const tasks = allWrites.filter((x) => /^kanban_/.test(x.table))
    check('H_NO_TASK', allWrites.length > 0 && tasks.length === 0, { writes: allWrites.length, tasks })
  }

  H.report(rows, active, RED_OF, () => fs.rmSync(out, { recursive: true, force: true }))
})().catch((e) => { console.error(e); fs.rmSync(out, { recursive: true, force: true }); process.exit(2) })
