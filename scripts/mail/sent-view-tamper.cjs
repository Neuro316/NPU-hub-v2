#!/usr/bin/env node
// scripts/mail/sent-view-tamper.cjs   (hub-campaigns inbox 033: Compose Email signature, and what was sent is visible in the Hub)
//
// Runs the real src/lib/mail/signature.ts, signature-html.ts, sent-record.ts and email-html.ts. Google's token endpoint and
// Gmail are a fake fetch, the vault and the database are fakes. Nothing is sent. Checks, each written from what it is for
// BEFORE any run, each on its own fixture:
//   S_BODY       after a successful send the stored body is exactly the body that was sent, signature included
//   S_FAILED     a failed send stores nothing as sent (no update at all)
//   S_WHO        the stored record names who pressed Send (user id and name) and the address it came from
//   S_SIGPLACE   the signature goes below the message, inside the marked signature block
//   S_NOSIG      with no signature the body is unchanged
//   S_SIG_OK     the signature is read from the sender's own mailbox connection through Gmail
//   S_SIG_ADDR   the sendAs entry asked for is the sender's own address, not another
//   S_SIG_SCOPE  a 403 from Gmail reads scope_missing, with no signature, never an error thrown
//   S_SIG_BLANK  an empty signature (Gmail's blank div) is no signature
//   S_VIEW_CLEAN the shown body is rebuilt through the email sanitizer (a script in the body does not come out)
//   S_VIEW_SENT  the Hub lists only this contact's Compose emails that were sent
// Tamper selectors (red set declared from the intent of each check; disjoint):
//   storealtered  the stored body loses its signature                        {S_BODY}
//   storefailed   a failed send is stored too                                {S_FAILED}
//   nowho         the stored record does not name who pressed Send           {S_WHO}
//   sigfirst      the signature is put above the message                     {S_SIGPLACE}
//   nosigempty    a missing signature still adds an empty block              {S_NOSIG}
//   sigignored    a signature in Gmail's answer is never used                {S_SIG_OK}
//   sigaddr       the signature asked for is another address's               {S_SIG_ADDR}
//   sigscope      a 403 is read as any other failure                         {S_SIG_SCOPE}
//   blanksig      a blank signature counts as a signature                    {S_SIG_BLANK}
//   viewraw       the shown body is the stored HTML, unsanitized             {S_VIEW_CLEAN}
//   viewall       a failed or queued send is listed too                      {S_VIEW_SENT}
// TAMPER=1 turns red exactly the sum. The untampered run exits 0.
const H = require('../agent/lib/harness.cjs')

const SG = 'lib/mail/signature.ts', SH = 'lib/mail/signature-html.ts', SR = 'lib/mail/sent-record.ts'
const TAMPERS = {
  storealtered: [[SR, 'body_html: info.body_html, from_email', "body_html: info.body_html.replace(/<div class=\"gmail_signature\"[\\s\\S]*$/, ''), from_email"]],
  storefailed: [[SR, 'if (!sendId || !success) return false', 'if (!sendId) return false']],
  nowho: [[SR, 'sent_by: info.sent_by, sent_by_name: info.sent_by_name,', 'sent_by: null, sent_by_name: null,']],
  sigfirst: [[SH, 'return `${bodyHtml}<div><br></div><div class="gmail_signature" data-hub-signature="1">${signatureHtml}</div>`', 'return `<div class="gmail_signature" data-hub-signature="1">${signatureHtml}</div><div><br></div>${bodyHtml}`']],
  nosigempty: [[SH, 'if (!signatureHtml) return bodyHtml', 'if (false) return bodyHtml']],
  sigignored: [[SG, "return sig ? { html: sig, reason: 'ok' } : { html: null, reason: 'empty' }", "return { html: null, reason: 'empty' }"]],
  sigaddr: [[SG, 'settings/sendAs/${encodeURIComponent(addr)}', 'settings/sendAs/someone.else%40example.com']],
  sigscope: [[SG, "if (res.status === 403) return { html: null, reason: 'scope_missing' }", '']],
  blanksig: [[SG, "return visible || /<img\\b/i.test(s) ? s.trim() : null", 'return s.trim()']],
  viewraw: [[SR, 'html: sanitizeEmailHtml(String(r.body_html ?? \'\')).html', "html: String(r.body_html ?? '')"]],
  viewall: [[SR, ".eq('status', 'sent')", '']],
}
const RED_OF = {
  storealtered: ['S_BODY'], storefailed: ['S_FAILED'], nowho: ['S_WHO'], sigfirst: ['S_SIGPLACE'], nosigempty: ['S_NOSIG'], sigignored: ['S_SIG_OK'],
  sigaddr: ['S_SIG_ADDR'], sigscope: ['S_SIG_SCOPE'], blanksig: ['S_SIG_BLANK'], viewraw: ['S_VIEW_CLEAN'], viewall: ['S_VIEW_SENT'],
}
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-sent-view')
process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client'
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret'

// fake network: Google's token endpoint, and Gmail's sendAs.get (the answer is set per check)
let gmail = { status: 200, body: {} }, lastUrl = ''
global.fetch = async (url) => {
  const u = String(url)
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
  if (u.startsWith('https://oauth2.googleapis.com/token')) return reply(200, { access_token: 'access-token' })
  if (u.startsWith('https://gmail.googleapis.com/')) { lastUrl = u; return reply(gmail.status, gmail.body) }
  throw new Error('unexpected network call')
}
const load = H.install(out, {})
const sig = load(SG), sigHtml = load(SH), rec = load(SR)

const SENDER = 'cameron.allen@neuroprogeny.com'
const connDb = () => H.stubDb({}, {
  rpc: (name) => (name === 'hub_mail_token_get' ? { data: 'refresh-token', error: null } : undefined),
  table: (table, ops, mode) => (table === 'hub_mail_connections' ? { data: [{ id: 'conn1' }], error: null } : undefined),
})
const updates = (db) => db.calls.filter((c) => c.table === 'email_sends' && c.ops.some((o) => o[0] === 'update'))
const payloadOf = (c) => c.ops.find((o) => o[0] === 'update')[1][0]

;(async () => {
  const rows = []
  const row = (id, ok, got) => rows.push({ id, ok: !!ok, got })
  const BODY = '<p>Hello Pat</p><div><br></div><div class="gmail_signature" data-hub-signature="1"><b>Cameron Allen</b><br>Neuro Progeny</div>'
  const INFO = { from_email: SENDER, body_html: BODY, sent_by: 'user-1', sent_by_name: 'Shane Granau' }

  let db = H.stubDb({}), stored = await rec.recordSentBody(db, 'send-1', INFO, true)
  const u = updates(db)
  row('S_BODY', stored && u.length === 1 && payloadOf(u[0]).body_html === BODY && /Cameron Allen/.test(payloadOf(u[0]).body_html), u.map(payloadOf))
  db = H.stubDb({}); stored = await rec.recordSentBody(db, 'send-2', INFO, false)
  row('S_FAILED', !stored && updates(db).length === 0, updates(db).length)
  db = H.stubDb({}); await rec.recordSentBody(db, 'send-3', INFO, true)
  const p = payloadOf(updates(db)[0])
  row('S_WHO', p.sent_by === 'user-1' && p.sent_by_name === 'Shane Granau' && p.from_email === SENDER, p)

  const w = sigHtml.withSignature('<p>Hi</p>', '<b>Sig</b>')
  row('S_SIGPLACE', w.startsWith('<p>Hi</p>') && w.indexOf('data-hub-signature') > w.indexOf('<p>Hi</p>') && w.endsWith('<b>Sig</b></div>'), w)
  row('S_NOSIG', sigHtml.withSignature('<p>Hi</p>', null) === '<p>Hi</p>', sigHtml.withSignature('<p>Hi</p>', null))

  gmail = { status: 200, body: { sendAsEmail: SENDER, signature: '<div><b>Cameron Allen</b></div>' } }
  let r = await sig.readSignature(connDb(), 'org1', SENDER)
  row('S_SIG_OK', r.reason === 'ok' && /Cameron Allen/.test(r.html || ''), r)
  row('S_SIG_ADDR', lastUrl.endsWith(`/settings/sendAs/${encodeURIComponent(SENDER)}`), lastUrl)
  gmail = { status: 403, body: {} }
  r = await sig.readSignature(connDb(), 'org1', SENDER)
  row('S_SIG_SCOPE', r.reason === 'scope_missing' && r.html === null, r)
  row('S_SIG_BLANK', sig.pickSignature({ signature: '<div><br></div>' }) === null && sig.pickSignature({ signature: '&nbsp;' }) === null, null)

  const stored1 = { id: 'e1', subject: 'Hi', to_email: 'a@example.com', from_email: SENDER, sent_by_name: 'Shane Granau', sent_at: '2026-12-28T20:00:00Z', body_html: '<p>Hello</p><script>alert(1)</script>' }
  db = H.stubDb({}, { table: (t) => (t === 'email_sends' ? { data: [stored1], error: null } : undefined) })
  const v = await rec.loadSentEmails(db, 'contact-1')
  row('S_VIEW_CLEAN', v.length === 1 && /Hello/.test(v[0].html) && !/script|alert/.test(v[0].html) && v[0].sent_by_name === 'Shane Granau', v)
  const q = db.calls.find((c) => c.table === 'email_sends').ops.filter((o) => o[0] === 'eq').map((o) => `${o[1][0]}=${o[1][1]}`)
  row('S_VIEW_SENT', ['contact_id=contact-1', 'send_kind=compose', 'status=sent'].every((x) => q.includes(x)), q)

  H.report(rows, active, RED_OF)
})()
