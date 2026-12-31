#!/usr/bin/env node
// scripts/mail/sent-both-tamper.cjs   (Hub-sent emails from BOTH tables: Compose and Send resources; Shane, Dec 29 2026)
//
// Runs the real src/lib/mail/sent-record.ts, comms/hub-sent.ts and comms/counts.ts against a fake database. Nothing is sent.
// Checks, each written from what it is for BEFORE any run:
//   B_RES        a Send resources email (hub_resource_sends) is listed with its subject, from, to, who sent it and what went with it
//   B_ORDER      the list is in time order, oldest first, across both kinds
//   B_CONTACT    the resources read is for this contact only
//   B_N_RES      a Send resources email counts as one email in the card's Emails count
//   B_N_COMPOSE  a sent Compose email counts as one email, whether or not a body was stored
//   B_N_FAILED   a Compose send that did not succeed is not counted
//   B_N_IDS      the count reads this contact and the contacts merged into it
// Tamper selectors (red set declared from the intent of each check; disjoint):
//   dropres      a Send resources email is listed as a Compose email         {B_RES}
//   nosort       the list is not put in time order                           {B_ORDER}
//   anycontact   the resources read is not limited to the contact            {B_CONTACT}
//   nocountres   Send resources emails are left out of the count             {B_N_RES}
//   needbody     a Compose email counts only when its body was stored        {B_N_COMPOSE}
//   countfailed  failed Compose sends count too                              {B_N_FAILED}
//   firstid      the count reads only the first contact id                   {B_N_IDS}
// TAMPER=1 turns red exactly the sum. The untampered run exits 0.
const H = require('../agent/lib/harness.cjs')
const SR = 'lib/mail/sent-record.ts', HS = 'lib/comms/hub-sent.ts', CT = 'lib/comms/counts.ts'
const TAMPERS = {
  dropres: [[SR, "kind: 'resources' as const,", "kind: 'compose' as const,"]],
  nosort: [[SR, "return [...compose, ...resources].sort((a, b) => (Date.parse(a.sent_at) || 0) - (Date.parse(b.sent_at) || 0))", "return [...compose, ...resources]"]],
  anycontact: [[SR, ".eq('contact_id', contactId).order('sent_at', { ascending: true }).limit(200)\n  if (rErr)", ".order('sent_at', { ascending: true }).limit(200)\n  if (rErr)"]],
  nocountres: [[HS, "if (!r.error) for", "if (false) for"]],
  needbody: [[HS, ".in('contact_id', s.ids).eq('send_kind', 'compose')\n", ".in('contact_id', s.ids).eq('send_kind', 'compose').not('body_html', 'is', null)\n"]],
  countfailed: [[HS, "      .eq('status', 'sent')\n", "\n"]],
  firstid: [[HS, "db.from('email_sends').select('id, from_email, sent_by_name, sent_at')\n      .in('contact_id', s.ids)", "db.from('email_sends').select('id, from_email, sent_by_name, sent_at')\n      .in('contact_id', s.ids.slice(0, 1))"]],
}
const RED_OF = { dropres: ['B_RES'], nosort: ['B_ORDER'], anycontact: ['B_CONTACT'], nocountres: ['B_N_RES'], needbody: ['B_N_COMPOSE'], countfailed: ['B_N_FAILED'], firstid: ['B_N_IDS'] }
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-sent-both')
const load = H.install(out, {})
const rec = load(SR), hs = load(HS), counts = load(CT)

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

  const t = await hs.hubSentTouches(makeDb(), { ids: ['k1', 'k2'], orgId: 'o', emails: [], phones: [] })
  row('B_N_RES', counts.countTouches(t.filter((x) => x.id === 'hubsent:resources:r1')).emails === 1, t.map((x) => x.id))
  row('B_N_COMPOSE', counts.countTouches(t.filter((x) => x.id === 'hubsent:compose:c-nobody' || x.id === 'hubsent:compose:c-ok')).emails === 2, t.map((x) => x.id))
  row('B_N_FAILED', !t.some((x) => x.id === 'hubsent:compose:c-failed'), t.map((x) => x.id))
  row('B_N_IDS', t.some((x) => x.id === 'hubsent:compose:c-merged') && !t.some((x) => x.id === 'hubsent:resources:r2'), t.map((x) => x.id))
  H.report(rows, active, RED_OF)
})()
