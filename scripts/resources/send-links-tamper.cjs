#!/usr/bin/env node
// scripts/resources/send-links-tamper.cjs   (inbox 019, Running List q61: Send resources with links and saved emails)
//
// Runs the real POST /api/resources/send, createShareLink and composeEmail against an in-memory database, signed in
// as a superadmin, with the mailbox and Gmail stubbed. Red sets are declared from the intent of each check, before
// any run. Checks:
//   L_ONE      a ticked link makes exactly one tracked link for THIS contact, and its /r/<code> URL is in the sent
//              text and html; the send row records it with the files
//   L_FILL     {first_name} becomes the contact's first name ("there" when blank), {link} the primary tracked link
//              where it sits, and the other ticked links follow as a list; nothing is left unfilled
//   L_RETIRED  a retired link is refused: nothing minted, nothing sent
//   L_FILES    a send with files only still works as today: same text and html as emailBodies, nothing minted
//   L_PREVIEW  send=false mints nothing and sends nothing
//   L_FAIL     when the email does not go, the links made for it are revoked
//   L_SIG      the signature the person left in the editor goes in below the note (html and text), with no script in it
//   L_SEED     the seed file adds the three saved emails with {link}, the exact checkout URLs and no promo code
//
//   othercontact the link is made for another contact                   {L_ONE}
//   nofirst      {first_name} is left as it is                          {L_FILL}
//   retiredok    a retired link is sent                                 {L_RETIRED}
//   previewmint  the preview mints and sends                            {L_PREVIEW}
//   keeplinks    a failed send leaves its links live                    {L_FAIL}
//   filesbreak   a files-only email's text changes                      {L_FILES}
//   nosig        the signature is dropped from the email               {L_SIG}
//   promo        the seed puts a promo code in an email                 {L_SEED}
// TAMPER=1 reddens the sum (8).
const fs = require('fs'), path = require('path')
const H = require('../agent/lib/harness.cjs')

const ROUTE = 'app/api/resources/send/route.ts', PLAN = 'lib/resources/plan.ts', LINKS = 'lib/resources/links.ts'
const TAMPERS = {
  othercontact: [[ROUTE, 'contactId: contact.id, resourceId: l.id', 'contactId: ctx.userId, resourceId: l.id']],
  nofirst: [[PLAN, "export const fillFirstName = (text: string, first: unknown) => text.split('{first_name}').join(firstNameOf(first))", 'export const fillFirstName = (text: string, _first: unknown) => text']],
  retiredok: [
    [ROUTE, ".eq('org_id', orgId).is('archived_at', null).in('id', ids as string[])", ".eq('org_id', orgId).in('id', ids as string[])"],
    [LINKS, 'if (!res || (res as any).archived_at) return', 'if (!res) return'],
  ],
  previewmint: [[ROUTE, 'if (body.send !== true) {', 'if (false) {']],
  keeplinks: [[ROUTE, '    await revokeMinted()\n    return NextResponse.json({ error: safeMessage(e) }', '    return NextResponse.json({ error: safeMessage(e) }']],
  filesbreak: [[PLAN, "  let text = bodyText + '\\n'\n", "  let text = bodyText + '\\n\\n'\n"]],
  nosig: [[ROUTE, 'const sigHtml = cleanSignatureHtml(body.signature_html)', "const sigHtml = ''"]],
  promo: [],
}
const RED_OF = { othercontact: ['L_ONE'], nofirst: ['L_FILL'], retiredok: ['L_RETIRED'], previewmint: ['L_PREVIEW'], keeplinks: ['L_FAIL'], filesbreak: ['L_FILES'], nosig: ['L_SIG'], promo: ['L_SEED'] }
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-sendlinks', [ROUTE])

const ORG = '00000000-0000-0000-0000-000000000001', ME = '00000000-0000-4000-8000-0000000000b2'
const C = '00000000-0000-4000-8000-000000000001', C_BLANK = '00000000-0000-4000-8000-000000000002'
const F1 = '00000000-0000-4000-8000-0000000000f1', L1 = '00000000-0000-4000-8000-0000000000a1', L2 = '00000000-0000-4000-8000-0000000000a2', L3 = '00000000-0000-4000-8000-0000000000a3'
const MB = '00000000-0000-4000-8000-0000000000e1'

let seq = 0
function memDb() {
  const data = {
    contacts: [
      { id: C, org_id: ORG, first_name: 'Pat', last_name: 'Lee', email: 'pat@example.com', merged_into_id: null },
      { id: C_BLANK, org_id: ORG, first_name: '', last_name: 'Doe', email: 'blank@example.com', merged_into_id: null },
      { id: ME, org_id: ORG, first_name: 'Someone', last_name: 'Else', email: 'else@example.com', merged_into_id: null },
    ],
    hub_resources: [
      { id: F1, org_id: ORG, name: 'Guide', file_name: 'guide.pdf', mime_type: 'application/pdf', size_bytes: 1000, storage_path: 'o/guide.pdf', is_default_followup: false, url: null, archived_at: null },
      { id: L1, org_id: ORG, name: 'Capacity Protocol checkout', url: 'https://university.neuroprogeny.com/checkout/capacity-protocol', storage_path: null, archived_at: null },
      { id: L2, org_id: ORG, name: 'Old checkout', url: 'https://university.neuroprogeny.com/checkout/old', storage_path: null, archived_at: '2026-12-01T00:00:00Z' },
      { id: L3, org_id: ORG, name: 'Free course', url: 'https://neuroprogeny.com/courses/free', storage_path: null, archived_at: null },
    ],
    hub_resource_links: [], hub_resource_sends: [], contact_timeline: [],
  }
  const db = {
    data,
    storage: { from: () => ({
      download: async () => ({ data: { arrayBuffer: async () => new ArrayBuffer(4) }, error: null }),
      createSignedUrl: async () => ({ data: { signedUrl: 'https://signed.example/x' }, error: null }),
    }) },
    from(table) {
      const ops = []
      const b = {}
      for (const m of ['select', 'eq', 'is', 'in', 'not', 'order', 'limit', 'insert', 'update', 'upsert']) b[m] = (...a) => { ops.push([m, a]); return b }
      const run = (mode) => {
        const all = (data[table] = data[table] || [])
        const match = (r) => ops.every(([m, a]) => (m === 'eq' ? r[a[0]] === a[1] : m === 'is' ? (r[a[0]] ?? null) === a[1] : m === 'in' ? a[1].includes(r[a[0]]) : true))
        const write = ops.find((o) => o[0] === 'insert' || o[0] === 'update')
        let rows
        if (write && write[0] === 'insert') { const row = { id: `${table}-${++seq}`, ...write[1][0] }; all.push(row); rows = [row] }
        else { rows = all.filter(match); if (write) rows.forEach((r) => Object.assign(r, write[1][0])) }
        return { data: mode === 'many' ? rows : rows[0] || null, error: null }
      }
      b.maybeSingle = () => Promise.resolve(run('one'))
      b.single = () => Promise.resolve(run('one'))
      b.then = (res, rej) => Promise.resolve(run('many')).then(res, rej)
      return b
    },
  }
  return db
}

let db, sent = [], failSend = false
const MAILBOX = { id: MB, email_address: 'cameron.allen@neuroprogeny.com', visibility: 'private', status: 'active', scopes: ['https://www.googleapis.com/auth/gmail.send'] }
function NextResponse() {}
NextResponse.json = (body, init) => ({ status: (init && init.status) || 200, body })
const load = H.install(out, {
  'next/server': { NextResponse },
  '@/lib/api-guard': {
    withStaff: (h) => (req, route) => h(req, { userId: ME, orgIds: [ORG], orgRoles: { [ORG]: 'super_admin' }, isSuperadmin: true, db }, (route && route.params) || {}),
    requireOrg: (_c, orgId) => orgId,
    forbidden: (msg) => ({ status: 403, body: { error: msg } }),
    bad: (msg) => ({ status: 400, body: { error: msg } }),
  },
  '@/lib/mail/google': {
    listVisible: async () => [MAILBOX], loadVisible: async () => MAILBOX, accessTokenFor: async () => 't', refreshTokenFor: async () => 'r', safeMessage: () => 'The email could not be sent.',
  },
  '@/lib/resources/send': {
    buildMime: (o) => o,
    gmailSendRaw: async (_t, raw) => { if (failSend) throw new Error('down'); sent.push(raw); return 'gm1' },
  },
  '@/lib/resources/thumb-store': { thumbUrls: async () => new Map() },
})
const req = (body) => ({ json: async () => body, nextUrl: { origin: 'https://hub.test', searchParams: new URLSearchParams() } })
const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })
const base = { mailbox_id: MB, subject: 'Hello' }
const reset = () => { db = memDb(); sent = []; failSend = false }

;(async () => {
  const { POST } = load(ROUTE)
  const { emailBodies, linkExpiry } = load(PLAN)

  // L_ONE
  reset()
  let r = await POST(req({ ...base, contact_id: C, resource_ids: [F1, L1], note: 'Here is your link: {link}', send: true }))
  const mail = sent[0] || {}
  const mine = db.data.hub_resource_links
  const url = mine[0] ? `https://hub.test/r/${mine[0].code}` : 'none'
  const rec = (db.data.hub_resource_sends[0] || {}).linked || []
  check('L_ONE', r.status === 200 && mine.length === 1 && mine[0].contact_id === C && mine[0].resource_id === L1
    && (mail.text || '').includes(url) && (mail.html || '').includes(url) && rec.some((x) => x.tracked && x.link_id === mine[0].id), { status: r.status, links: mine, text: mail.text, rec })

  // L_FILL
  reset()
  await POST(req({ ...base, contact_id: C, resource_ids: [L1, L3], primary_link_id: L1, note: 'Hi {first_name},\n\nEnroll: {link}', send: true }))
  let m = sent[0] || {}
  const [a, b2] = db.data.hub_resource_links
  const u1 = a ? `https://hub.test/r/${a.code}` : 'none', u3 = b2 ? `https://hub.test/r/${b2.code}` : 'none'
  const filled = (m.text || '').includes('Hi Pat,') && (m.text || '').includes(`Enroll: ${u1}`) && (m.text || '').includes(`Free course: ${u3}`) && !/\{(link|first_name)\}/.test(`${m.text}${m.html}`)
  reset()
  await POST(req({ ...base, contact_id: C_BLANK, resource_ids: [L1], note: 'Hi {first_name}: {link}', send: true }))
  const blank = (sent[0] || {}).text || ''
  check('L_FILL', filled && blank.startsWith('Hi there:'), { text: m.text, blank })

  // L_RETIRED
  reset()
  r = await POST(req({ ...base, contact_id: C, resource_ids: [L2], note: 'Here: {link}', send: true }))
  check('L_RETIRED', r.status >= 400 && sent.length === 0 && db.data.hub_resource_links.length === 0, { status: r.status, sent: sent.length, links: db.data.hub_resource_links.length })

  // L_FILES
  reset()
  r = await POST(req({ ...base, contact_id: C, resource_ids: [F1], note: 'Plain note.', send: true }))
  m = sent[0] || {}
  const want = emailBodies('Plain note.', [], linkExpiry(new Date()))
  check('L_FILES', r.status === 200 && m.text === want.text && m.html === want.html && db.data.hub_resource_links.length === 0 && m.attachments.length === 1, { status: r.status, text: m.text, want: want.text })

  // L_PREVIEW
  reset()
  r = await POST(req({ ...base, contact_id: C, resource_ids: [L1], note: 'Here: {link}', send: false }))
  check('L_PREVIEW', r.status === 200 && sent.length === 0 && db.data.hub_resource_links.length === 0 && db.data.hub_resource_sends.length === 0 && String(r.body.text).includes('[tracked link'), { status: r.status, sent: sent.length, links: db.data.hub_resource_links.length, text: r.body && r.body.text })

  // L_FAIL
  reset(); failSend = true
  r = await POST(req({ ...base, contact_id: C, resource_ids: [L1], note: 'Here: {link}', send: true }))
  const ls = db.data.hub_resource_links
  check('L_FAIL', r.status === 502 && ls.length === 1 && !!ls[0].revoked_at && db.data.hub_resource_sends.length === 0, { status: r.status, ls })

  // L_SIG
  reset()
  r = await POST(req({ ...base, contact_id: C, resource_ids: [L1], note: 'Here: {link}', signature_html: '<div>Cameron Allen<br>Neuro Progeny</div><script>alert(1)</script>', send: true }))
  m = sent[0] || {}
  check('L_SIG', r.status === 200 && (m.html || '').includes('data-hub-signature') && (m.html || '').includes('Neuro Progeny') && !/<script/i.test(m.html || '')
    && (m.text || '').includes('Cameron Allen\nNeuro Progeny') && (m.html || '').indexOf('Here:') < (m.html || '').indexOf('Cameron Allen'), { status: r.status, html: m.html, text: m.text })

  // L_SEED
  let sql = fs.readFileSync(path.join(H.ROOT, 'supabase/data/2026-12-28_seed_send_resources_links_and_saved_emails.sql'), 'utf8').replace(/\r\n/g, '\n')
  if (active.includes('promo')) sql = sql.replace('Reply here with any questions.', 'Use code NEWYOU at checkout.')
  const bodies = sql.split('$b$').filter((_x, i) => i % 2 === 1)
  const urls = ['https://university.neuroprogeny.com/checkout/wne-in-office-neuro-program', 'https://university.neuroprogeny.com/checkout/wnw-home-capacity-protocol', 'https://university.neuroprogeny.com/checkout/capacity-protocol']
  const noDash = !sql.includes('\u2014') && !sql.includes('\u2013')
  check('L_SEED', bodies.length === 3 && bodies.every((x) => x.includes('{link}') && x.includes('{first_name}')) && !/newyou/i.test(sql.replace(/-- .*\n/g, '').replace(/ilike '%newyou%'/i, ''))
    && urls.every((x) => sql.includes(x)) && noDash && sql.includes('Phase 2 and 3 or individual coaching, you can select them at checkout.'), { bodies: bodies.length })

  H.report(rows, active, RED_OF, () => fs.rmSync(out, { recursive: true, force: true }))
})()
