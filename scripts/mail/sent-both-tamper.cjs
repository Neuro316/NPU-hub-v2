#!/usr/bin/env node
// scripts/mail/sent-both-tamper.cjs   (Hub-sent emails from BOTH tables: Compose and Send resources; Shane, Dec 29 2026)
//
// Runs the real src/lib/mail/sent-record.ts, comms/history.ts and comms/counts.ts against a fake database. Nothing is sent.
// Checks, each written from what it is for BEFORE any run:
//   B_RES        a Send resources email (hub_resource_sends) is listed with its subject, from, to, who sent it and what went with it
//   B_ORDER      the list is in time order, oldest first, across both kinds
//   B_CONTACT    the resources read is for this contact only
//   B_ONCE_RES  a Send resources email that also has its hub_mail_sent row (every Hub send does) counts as ONE email in the card's count
//   B_ONCE_COMP a Compose email that also has its hub_mail_sent row counts as ONE email in the card's count
// Tamper selectors (red set declared from the intent of each check; disjoint):
//   dropres      a Send resources email is listed as a Compose email         {B_RES}
//   nosort       the list is not put in time order                           {B_ORDER}
//   anycontact   the resources read is not limited to the contact            {B_CONTACT}
//   dupres       the Communications list adds a second email for each Send resources email   {B_ONCE_RES}
//   dupcomp      the Communications list adds a second email for each Compose email           {B_ONCE_COMP}
// TAMPER=1 turns red exactly the sum. The untampered run exits 0.
const H = require('../agent/lib/harness.cjs')
const SR = 'lib/mail/sent-record.ts', HI = 'lib/comms/history.ts', CT = 'lib/comms/counts.ts'
const TAMPERS = {
  dropres: [[SR, "kind: 'resources' as const,", "kind: 'compose' as const,"]],
  nosort: [[SR, "return [...compose, ...resources].sort((a, b) => (Date.parse(a.sent_at) || 0) - (Date.parse(b.sent_at) || 0))", "return [...compose, ...resources]"]],
  anycontact: [[SR, ".eq('contact_id', contactId).order('sent_at', { ascending: true }).limit(200)\n  if (rErr)", ".order('sent_at', { ascending: true }).limit(200)\n  if (rErr)"]],
  dupres: [[HI, "return sortTouches(parts.flat()", "return sortTouches([...parts.flat(), ...((await db.from('hub_resource_sends').select('id, sent_at').in('contact_id', s.ids)).data ?? []).map((x: any) => touch({ id: 'dup:r:' + x.id, type: 'email', direction: 'out', at: x.sent_at, who: null, summary: 'dup' }))]"]],
  dupcomp: [[HI, "Promise<Touch[]> {\n  const parts = await Promise.all([", "Promise<Touch[]> {\n  const dupcomp = ((await db.from('email_sends').select('id, sent_at').in('contact_id', s.ids)).data ?? []).map((x: any) => touch({ id: 'dup:c:' + x.id, type: 'email', direction: 'out', at: x.sent_at, who: null, summary: 'dup' }))\n  const parts = await Promise.all(["], [HI, ".filter((t) => t.at)).slice(0, 500)", ".filter((t) => t.at)).concat(dupcomp).slice(0, 500)"]],
}
const RED_OF = { dropres: ['B_RES'], nosort: ['B_ORDER'], anycontact: ['B_CONTACT'], dupres: ['B_ONCE_RES'], dupcomp: ['B_ONCE_COMP'] }
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-sent-both')
const load = H.install(out, {})
const rec = load(SR), hist = load(HI), counts = load(CT)

// A fake database that applies the contact filter, status filter and body filter the way the real one would.
const COMPOSE = [
  { id: 'c-ok', contact_id: 'k1', send_kind: 'compose', status: 'sent', subject: 'Hello', to_email: 'a@example.com', from_email: 'cameron.allen@neuroprogeny.com', sent_by_name: 'Shane', sent_at: '2026-12-29T20:00:00Z', body_html: '<p>Hi</p>' },
  { id: 'c-old', contact_id: 'k1', send_kind: 'compose', status: 'sent', subject: 'Earlier', to_email: 'a@example.com', from_email: 'x', sent_by_name: null, sent_at: '2026-12-10T20:00:00Z', body_html: '<p>e</p>' },
  { id: 'c-nobody', contact_id: 'k1', send_kind: 'compose', status: 'sent', subject: 'Old', to_email: 'a@example.com', from_email: 'cameron.allen@neuroprogeny.com', sent_by_name: null, sent_at: '2026-12-20T20:00:00Z', body_html: null },
  { id: 'c-failed', contact_id: 'k1', send_kind: 'compose', status: 'failed', subject: 'Bad', to_email: 'a@example.com', from_email: 'x', sent_by_name: null, sent_at: '2026-12-21T20:00:00Z', body_html: '<p>no</p>' },
  { id: 'c-merged', contact_id: 'k2', send_kind: 'compose', status: 'sent', subject: 'Merged', to_email: 'b@example.com', from_email: 'x', sent_by_name: null, sent_at: '2026-12-22T20:00:00Z', body_html: '<p>m</p>' },
]
const RES = [
  { id: 'r1', contact_id: 'k1', sent_by: 'u1', from_address: 'shane@neuroprogeny.com', to_address: 'a@example.com', subject: 'Your resources', attached: [{ id: 'f', name: 'Guide.pdf' }], linked: [{ id: 'l', name: 'Workbook' }], sent_at: '2026-12-29T15:00:00Z' },
  { id: 'r2', contact_id: 'other', sent_by: 'u1', from_address: 'shane@neuroprogeny.com', to_address: 'z@example.com', subject: 'Not theirs', attached: [], linked: [], sent_at: '2026-12-29T16:00:00Z' },
]
const has = (ops, m, col, val) => ops.some((o) => o[0] === m && o[1][0] === col && (val === undefined || JSON.stringify(o[1][1]) === JSON.stringify(val)))
const makeDb = () => H.stubDb({}, {
  table: (table, ops) => {
    if (table === 'email_sends') {
      const ids = ops.find((o) => o[0] === 'in' && o[1][0] === 'contact_id')
      const one = ops.find((o) => o[0] === 'eq' && o[1][0] === 'contact_id')
      let rows = COMPOSE.filter((r) => (ids ? ids[1][1].includes(r.contact_id) : one ? r.contact_id === one[1][1] : true))
      if (has(ops, 'eq', 'status', 'sent')) rows = rows.filter((r) => r.status === 'sent')
      if (ops.some((o) => o[0] === 'not' && o[1][0] === 'body_html')) rows = rows.filter((r) => r.body_html !== null)
      return { data: rows, error: null }
    }
    if (table === 'hub_resource_sends') {
      const ids = ops.find((o) => o[0] === 'in' && o[1][0] === 'contact_id')
      const one = ops.find((o) => o[0] === 'eq' && o[1][0] === 'contact_id')
      return { data: RES.filter((r) => (ids ? ids[1][1].includes(r.contact_id) : one ? r.contact_id === one[1][1] : true)), error: null }
    }
    if (table === 'profiles') return { data: [{ id: 'u1', full_name: 'Shane Granau', email: 's@example.com' }], error: null }
    return undefined
  },
})

;(async () => {
  const rows = []
  const row = (id, ok, got) => rows.push({ id, ok: !!ok, got })
  const list = await rec.loadSentEmails(makeDb(), 'k1')
  const r1 = list.find((e) => e.id === 'r1')
  row('B_RES', r1 && r1.kind === 'resources' && r1.subject === 'Your resources' && r1.from_email === 'shane@neuroprogeny.com' && r1.to_email === 'a@example.com' && r1.sent_by_name === 'Shane Granau' && r1.resources.join('|') === 'Guide.pdf|Workbook', list)
  row('B_ORDER', list.length >= 1 && list.every((e, i) => i === 0 || Date.parse(list[i - 1].sent_at) <= Date.parse(e.sent_at)), list.map((e) => `${e.kind}:${e.id}`))
  row('B_CONTACT', list.length > 0 && !list.some((e) => e.id === 'r2'), list.map((e) => e.id))

  // the card's count: the Communications list for one contact with ONE Hub send and its hub_mail_sent row
  const countFor = async (sendTable, sendRow) => {
    const db = H.stubDb({}, {
      table: (table, ops) => {
        if (table === 'contacts') return { data: [{ id: 'k1', org_id: 'o', email: 'a@example.com', phone: null, custom_fields: {}, merged_into_id: null }], error: null }
        if (table === 'hub_mail_connections') return { data: [{ id: 'box', org_id: 'o', owner_user_id: 'u1', email_address: 'cameron.allen@neuroprogeny.com', visibility: 'shared' }], error: null }
        if (table === 'hub_mail_sent') return { data: [{ id: 'ms', connection_id: 'box', to_address: 'a@example.com', sent_at: '2026-12-29T15:00:00Z' }], error: null }
        if (table === sendTable) return { data: [sendRow], error: null }
        return undefined
      },
    })
    const touches = await hist.loadCommunications(db, { userId: 'u1', isSuperadmin: true }, { ids: ['k1'], orgId: 'o', emails: ['a@example.com'], phones: [] })
    return { emails: counts.countTouches(touches).emails, ids: touches.map((x) => x.id) }
  }
  let n = await countFor('hub_resource_sends', { ...RES[0], contact_id: 'k1' })
  row('B_ONCE_RES', n.emails === 1, n)
  n = await countFor('email_sends', { ...COMPOSE[0] })
  row('B_ONCE_COMP', n.emails === 1, n)
  H.report(rows, active, RED_OF)
})()
