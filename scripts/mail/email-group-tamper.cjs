#!/usr/bin/env node
// scripts/mail/email-group-tamper.cjs   (hub-ops inbox 015: one item per email, not one per mailbox)
//
// Drives the REAL grouping (src/lib/mail/email-group.ts), the Inbox route, Needs review, the drafting cron, Approve and
// triage against an in-memory database. Gmail and the model are recording fakes; nothing reaches the network.
// Checks, declared from intent before any run:
//   G_ONE_ITEM     one email in two mailboxes is ONE item listing both mailboxes, and counts once in Needs review
//   G_SAME_BOX     two emails with the same sender, subject and second in ONE mailbox stay two emails
//   G_MESSAGE_ID   copies with the same Message-ID are one email even when their times differ; different Message-IDs
//                  are two emails even when everything else matches
//   G_HANDLED_ALL  Handled closes every copy and Reopen reopens every copy
//   G_NRN_ALL      No reply needed marks every copy, with ONE timeline entry
//   G_ANY_CLOSED   an email with one copy already closed (answered from that mailbox) is not in Needs review
//   G_ONE_DRAFT    the cron drafts an email once across two mailboxes and two runs: one model call, one draft
//   G_ADDRESSED    the mailbox in To wins over the one in Cc; two in To is 'any'; none is null
//   G_REVIEWER     both mailboxes addressed: the reviewer who owns the second sees their own mailbox and name, and
//                  Approve saves the Gmail draft there
//   G_PRIVATE      a copy in a mailbox the caller may not see is neither returned nor changed
//   G_TRIAGE_ONCE  two copies triaged in the same run cost one classification, and both get it
//
//   peritem     the list no longer marks an email's other copies as shown                 {G_ONE_ITEM}
//   samebox     two rows in one mailbox may be one email                                 {G_SAME_BOX}
//   norfc       the Message-ID no longer joins copies                                    {G_MESSAGE_ID}
//   handleone   Handled and Reopen move only the clicked copy                            {G_HANDLED_ALL}
//   nrnone      No reply needed marks only the clicked copy                              {G_NRN_ALL}
//   allclosed   an email is closed only when every copy is                               {G_ANY_CLOSED}
//   percopy     drafting looks only at its own copy for an earlier draft                 {G_ONE_DRAFT}
//   ccfirst     Cc is read before To                                                     {G_ADDRESSED}
//   nomove      a draft never moves to the reviewer's mailbox                            {G_REVIEWER}
//   peeks       copies are read from every mailbox                                       {G_PRIVATE}
//   retriage    triage is not shared between copies                                      {G_TRIAGE_ONCE}
// TAMPER=1 reddens the sum (11).
const H = require('../agent/lib/harness.cjs')

const G = 'lib/mail/email-group.ts', R = 'app/api/mail/messages/route.ts', S = 'lib/drafts/support.ts', SC = 'lib/drafts/send-copy.ts', SY = 'lib/mail/sync.ts'
const TAMPERS = {
  peritem: [[R, '    for (const c of copies) seen.add(c.id)\n', '    seen.add(first.id)\n']],
  samebox: [[G, '!c.some((x) => x.connection_id === r.connection_id)\n        && ', '']],
  norfc: [[G, '    let g = rfc ? byRfc.get(rfc) : undefined\n', '    let g: T[] | undefined = undefined\n']],
  handleone: [[R, '  const ids = copies.map((c) => c.id)\n', '  const ids = [msg.id as string]\n']],
  nrnone: [[R, '  const ids = (await copiesFor(ctx, [msg.id])).map((c) => c.id)\n', '  const ids = [msg.id as string]\n']],
  allclosed: [[G, "copies.some((c) => c.status === 'done')", "copies.every((c) => c.status === 'done')"]],
  percopy: [[S, 'if (copies.some((c) => seen.has(c.id)))', 'if (seen.has(m.id))'], [S, '    for (const c of copies) seen.add(c.id)\n', '']],
  ccfirst: [[G, 'for (const header of [to, cc]) {', 'for (const header of [cc, to]) {']],
  nomove: [[SC, '  if (!want || !here) return stay\n', '  return stay\n']],
  peeks: [[G, "      if (connectionIds) q = q.in('connection_id', connectionIds)\n", ''],
    [G, '.filter((r) => !connectionIds || connectionIds.includes(r.connection_id))', '']],
  retriage: [[SY, '    let work = running ?? (await triagedCopy(db, self))\n', '    let work: Triage | Promise<Triage> | null = null\n'],
    [SY, '      work = (key ? shared.get(key) : undefined) ?? (async', '      work = (async']],
}
const RED_OF = {
  peritem: ['G_ONE_ITEM'], samebox: ['G_SAME_BOX'], norfc: ['G_MESSAGE_ID'], handleone: ['G_HANDLED_ALL'], nrnone: ['G_NRN_ALL'],
  allclosed: ['G_ANY_CLOSED'], percopy: ['G_ONE_DRAFT'], ccfirst: ['G_ADDRESSED'], nomove: ['G_REVIEWER'], peeks: ['G_PRIVATE'],
  retriage: ['G_TRIAGE_ONCE'],
}
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-email-group')

global.fetch = async () => { throw new Error('offline') }
const CLASSIFY = []
const MAIL = {}
const load = H.install(out, {
  '@/lib/mail/gmail': {
    parseAddressList: (raw) => Array.from(new Set((String(raw ?? '').match(/[^\s<>",;:()]+@[^\s<>",;:()]+/g) ?? []).map((a) => a.toLowerCase()))),
    parseFrom: (raw) => ({ name: null, address: raw ?? null }),
    getMessageForTriage: async (_t, id) => MAIL[id],
    getThreadFull: async () => [],
  },
  '@/lib/mail/triage': {
    CATEGORIES: ['scheduling', 'lead', 'participant_support', 'personal'], PRIORITIES: ['urgent', 'normal', 'low'],
    classifyEmail: async () => { CLASSIFY.push(1); await new Promise((r) => setTimeout(r, 5)); return { category: 'lead', priority: 'normal', summary: 'A question.', suggested_action: 'Reply.' } },
  },
})
const group = load(G), route = load(R), support = load(S), review = load('lib/drafts/review.ts'), inbox = load('lib/drafts/inbox.ts'), sync = load(SY)

const ORG = '00000000-0000-0000-0000-0000000000a1'
const CAM = '00000000-0000-4000-8000-0000000000a1', SHANE = '00000000-0000-4000-8000-0000000000a2'
const A = '00000000-0000-4000-8000-00000000b0a1', B = '00000000-0000-4000-8000-00000000b0a2', HIDDEN = '00000000-0000-4000-8000-00000000b0a3'
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const NOW = Date.now()
const AT = new Date(Math.floor((NOW - 3_600_000) / 1000) * 1000).toISOString()

const row = (n, box, extra = {}) => ({ id: U(n), connection_id: box, gmail_message_id: `a${n}`, gmail_thread_id: `b${n}`, from_address: 'karen@example.com',
  from_name: 'Karen', subject: 'Re: Giveaway', received_at: AT, created_at: AT, status: 'new', category: 'lead', priority: 'normal', summary: 'A question.',
  suggested_action: 'Reply.', triaged_at: AT, triage_attempts: 1, ...extra })
const held = (id, n, box, extra = {}) => ({ id, org_id: ORG, source_table: 'hub_mail_messages', source_id: U(n), connection_id: box, gmail_thread_id: `b${n}`, kind: 'support',
  contact_id: null, status: 'pending', subject: 'Re: Giveaway', body: 'Hi Karen,\n\nThe draw is Friday.\n\nWarmly,\nCameron', to_header: 'karen@example.com', cc_header: null,
  draft_shape: {}, created_at: AT, ...extra })
const world = (messages, drafts = []) => ({
  hub_mail_connections: [
    { id: A, org_id: ORG, owner_user_id: CAM, email_address: 'cameron.allen@neuroprogeny.com', visibility: 'shared', status: 'active', also_visible_to: [] },
    { id: B, org_id: ORG, owner_user_id: SHANE, email_address: 'shane@neuroprogeny.com', visibility: 'shared', status: 'active', also_visible_to: [] },
    { id: HIDDEN, org_id: ORG, owner_user_id: '00000000-0000-4000-8000-0000000000a9', email_address: 'private@neuroprogeny.com', visibility: 'private', status: 'active', also_visible_to: [] },
  ],
  hub_mail_messages: messages, hub_drafts: drafts, activity_log: [], hub_mail_sent: [], hub_priority_feedback: [],
  contacts: [{ id: U(900), org_id: ORG, email: 'karen@example.com', first_name: 'Karen', merged_into_id: null }],
  team_profiles: [{ org_id: ORG, user_id: CAM, display_name: 'Cameron Allen' }, { org_id: ORG, user_id: SHANE, display_name: 'Shane G' }],
  org_settings: [{ org_id: ORG, setting_key: 'hub_drafts_mode', setting_value: 'on' }],
})

function memDb(T) {
  const cmp = (a, b) => { const x = Date.parse(a), y = Date.parse(b); return Number.isNaN(x) || Number.isNaN(y) ? String(a).localeCompare(String(b)) : x - y }
  return {
    rpc: async () => ({ data: null, error: null }),
    from(table) {
      const ops = []
      const b = {}
      for (const m of ['select', 'eq', 'neq', 'is', 'not', 'in', 'gt', 'gte', 'lt', 'lte', 'ilike', 'or', 'order', 'limit', 'insert', 'update']) b[m] = (...a) => { ops.push([m, a]); return b }
      const filt = (rows) => {
        for (const [m, a] of ops) {
          if (m === 'eq') rows = rows.filter((r) => r[a[0]] === a[1])
          if (m === 'neq') rows = rows.filter((r) => r[a[0]] !== a[1])
          if (m === 'is') rows = rows.filter((r) => (r[a[0]] ?? null) === a[1])
          if (m === 'not' && a[1] === 'is') rows = rows.filter((r) => (r[a[0]] ?? null) !== a[2])
          if (m === 'in') rows = rows.filter((r) => a[1].includes(r[a[0]]))
          if (m === 'gt') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) > 0)
          if (m === 'gte') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) >= 0)
          if (m === 'lt') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) < 0)
          if (m === 'lte') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) <= 0)
          if (m === 'ilike') rows = rows.filter((r) => String(r[a[0]] ?? '').toLowerCase() === String(a[1]).replace(/\\(.)/g, '$1').toLowerCase())
        }
        return rows
      }
      const exec = (mode) => {
        T[table] = T[table] || []
        const ins = ops.find((o) => o[0] === 'insert'), upd = ops.find((o) => o[0] === 'update')
        if (ins) { const r = { id: `${table}-${T[table].length + 1}`, created_at: new Date().toISOString(), ...ins[1][0] }; T[table].push(r); return { data: r, error: null } }
        if (upd) { const rows = filt(T[table]); for (const r of rows) Object.assign(r, upd[1][0]); return { data: rows.map((r) => ({ ...r })), error: null } }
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
const viewer = (db, userId = CAM) => ({ db, userId, isSuperadmin: true, orgIds: [ORG], orgRoles: {} })
const GMAIL = []
const mailbox = (connectionId) => Promise.resolve({
  gmail: async (method, path) => { GMAIL.push({ connectionId, method, path }); return { status: 200, data: { id: 'gd1', message: { id: 'gm1' } } } },
  read: async (id) => MAIL[id],
})
const mail = (to, cc = null) => ({ threadId: 't', fromName: 'Karen', fromAddress: 'karen@example.com', subject: 'Re: Giveaway', receivedAt: AT, body: 'When is the draw?', rfcMessageId: null, references: null, replyTo: null, to, cc })
let modelCalls = 0
const model = { create: async () => { modelCalls++; return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ is_question: true, subject: 'Re: Giveaway', body: 'Hi Karen,\n\nThe draw is on Friday afternoon.\n\nWarmly,\nCameron' }) }] } } }
const call = async (W, method, req, userId = CAM) => { global.__ctx = viewer(memDb(W), userId); return route[method](req) }
const get = (W, view) => call(W, 'GET', { nextUrl: { searchParams: new URLSearchParams(view ? { view } : {}) } })
const patch = (W, body) => call(W, 'PATCH', { json: async () => body })

;(async () => {
  {
    const W = world([row(1, A), row(2, B)], [held('d1', 1, A)])
    const all = await get(W), rev = await get(W, 'review')
    const m = all.body.messages
    check('G_ONE_ITEM', m.length === 1 && JSON.stringify(m[0].mailboxes) === JSON.stringify(['cameron.allen@neuroprogeny.com', 'shane@neuroprogeny.com'])
      && rev.body.messages.length === 1 && rev.body.needs_review === 1, { all: m.map((x) => x.mailboxes), review: rev.body.messages.length, count: rev.body.needs_review })
  }
  check('G_SAME_BOX', group.groupCopies([row(1, A), row(2, A)]).length === 2, group.groupCopies([row(1, A), row(2, A)]).map((g) => g.length))
  {
    const later = new Date(Date.parse(AT) + 5000).toISOString()
    const same = group.groupCopies([row(1, A, { rfc_message_id: '<x@m>' }), row(2, B, { rfc_message_id: '<x@m>', received_at: later })])
    const other = group.groupCopies([row(1, A, { rfc_message_id: '<x@m>' }), row(2, B, { rfc_message_id: '<y@m>' })])
    check('G_MESSAGE_ID', same.length === 1 && other.length === 2, { same: same.length, other: other.length })
  }
  {
    const W = world([row(1, A), row(2, B)])
    await patch(W, { id: U(1), status: 'done' })
    const closed = W.hub_mail_messages.map((m) => m.status)
    await patch(W, { id: U(1), status: 'new' })
    const reopened = W.hub_mail_messages.map((m) => m.status)
    check('G_HANDLED_ALL', closed.every((s) => s === 'done') && reopened.every((s) => s === 'new'), { closed, reopened })
  }
  {
    const W = world([row(1, A), row(2, B)])
    await patch(W, { id: U(1), no_reply_needed: 'fyi' })
    check('G_NRN_ALL', W.hub_mail_messages.every((m) => m.outcome === 'no_reply_needed' && m.status === 'done') && W.activity_log.length === 1,
      { rows: W.hub_mail_messages.map((m) => [m.outcome ?? null, m.status]), log: W.activity_log.length })
  }
  {
    const W = world([row(1, A), row(2, B, { status: 'done' })], [held('d1', 1, A)])
    const q = await inbox.reviewQueue(viewer(memDb(W)))
    check('G_ANY_CLOSED', q.count === 0, q)
  }
  {
    const W = world([row(1, A), row(2, B)])
    MAIL.a1 = MAIL.a2 = mail('cameron.allen@neuroprogeny.com, shane@neuroprogeny.com')
    modelCalls = 0
    const run = () => support.runSupportDrafts({ db: memDb(W), orgId: ORG, now: NOW, model, mailbox })
    await run(); await run()
    check('G_ONE_DRAFT', modelCalls === 1 && W.hub_drafts.length === 1, { modelCalls, drafts: W.hub_drafts.map((d) => [d.source_id, d.status]) })
  }
  {
    const boxes = [{ id: A, email_address: 'cameron.allen@neuroprogeny.com' }, { id: B, email_address: 'shane@neuroprogeny.com' }]
    const got = [group.addressedTo('shane@neuroprogeny.com', 'cameron.allen@neuroprogeny.com', boxes),
      group.addressedTo('cameron.allen@neuroprogeny.com, shane@neuroprogeny.com', null, boxes), group.addressedTo('list@example.com', null, boxes)]
    check('G_ADDRESSED', got[0] === B && got[1] === 'any' && got[2] === null, got)
  }
  {
    const W = world([row(1, A), row(2, B)], [held('d1', 1, A, { draft_shape: { send_box: 'any' } })])
    MAIL.a1 = MAIL.a2 = mail('cameron.allen@neuroprogeny.com, shane@neuroprogeny.com')
    const pane = await inbox.reviewPane(viewer(memDb(W), SHANE), U(1), mailbox, NOW)
    GMAIL.length = 0
    const ap = await review.act(memDb(W), { userId: SHANE, isSuperadmin: true }, [ORG], 'd1', 'approve', mailbox, new Date(NOW))
    const d = W.hub_drafts[0]
    const post = GMAIL.find((c) => c.method === 'POST')
    check('G_REVIEWER', pane.draft.live.from === 'shane@neuroprogeny.com' && /Warmly,\nShane$/.test(pane.draft.live.text) && ap.status === 200
      && post?.connectionId === B && d.connection_id === B && d.source_id === U(2) && /Warmly,\nShane$/.test(d.body),
      { from: pane.draft.live.from, status: ap.status, post: post?.connectionId, row: [d.connection_id, d.source_id] })
  }
  {
    const W = world([row(1, A), row(2, HIDDEN)])
    const found = (await group.loadCopies(memDb(W), [U(1)], [A, B])).get(U(1))
    await patch(W, { id: U(1), status: 'done' })
    check('G_PRIVATE', found.length === 1 && W.hub_mail_messages[1].status === 'new', { found: found.length, hidden: W.hub_mail_messages[1].status })
  }
  {
    const blank = { from_address: null, subject: null, received_at: null, category: null, priority: null, summary: null, suggested_action: null, triaged_at: null, triage_attempts: 0 }
    const W = world([row(1, A, blank), row(2, B, blank)])
    MAIL.a1 = MAIL.a2 = mail('cameron.allen@neuroprogeny.com')
    CLASSIFY.length = 0
    const shared = new Map()
    await Promise.all(W.hub_mail_messages.map((m) => sync.triageOne(memDb(W), 'token', { id: m.id, connection_id: m.connection_id, gmail_message_id: m.gmail_message_id, triage_attempts: 0 }, shared)))
    check('G_TRIAGE_ONCE', CLASSIFY.length === 1 && W.hub_mail_messages.every((m) => m.summary === 'A question.' && !!m.triaged_at),
      { classified: CLASSIFY.length, summaries: W.hub_mail_messages.map((m) => m.summary) })
  }
  H.report(rows, active, RED_OF)
})().catch((e) => { console.error(e); process.exit(2) })
