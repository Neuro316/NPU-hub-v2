#!/usr/bin/env node
// scripts/mail/email-render-tamper.cjs   (hub-ops inbox 002: the inbox review card shows the email the way Gmail does)
//
// Runs the REAL renderer pieces (src/lib/mail/email-html.ts and src/lib/mail/thread-view.ts) and reads the review
// card's source (src/components/mail/review-pane.tsx, email-body.tsx) for the fold. Checks, from intent:
//   R_NO_SCRIPT    no script survives the sanitizer: no <script>, no on* handler, no javascript: link, no iframe, no
//                  script inside svg, no style with url() or expression
//   R_NO_REMOTE    no remote image survives (a tracking pixel included); an inline data: image is kept
//   R_FRAME        the card's frame is sandboxed WITHOUT allow-scripts, and its document's Content-Security-Policy loads
//                  nothing from the network (default-src 'none', images only from data:)
//   R_QUOTES       the quoted earlier messages (Gmail's gmail_quote, a cited blockquote, Outlook's reply header and all
//                  after it) are removed from the shown email and kept in the full one, behind "..."
//   R_LINKS        a link keeps its https address and opens in a new tab, with noopener
//   R_PLAIN        a plain-text message splits into its new part and its quoted history ("On ... wrote:", ">" lines)
//   R_FOLDED       the email section is FOLDED BY DEFAULT: the default is true, the card starts from it and returns to it
//                  for every email opened, and the email is rendered only when unfolded, under a header line that
//                  shows the sender, the subject and the time
//   R_SERVER       the thread view sends the browser exactly the sanitizer's output (with and without the quotes), never
//                  the raw HTML part
//
//   letscript    the sanitizer allows the script tag                          {R_NO_SCRIPT}
//   letremote    the sanitizer keeps http and https image sources             {R_NO_REMOTE}
//   framescripts the frame's sandbox allows scripts                           {R_FRAME}
//   keepquotes   quotes are never removed                                     {R_QUOTES}
//   sametab      links lose target and rel                                    {R_LINKS}
//   plainsplit   plain text is never split                                    {R_PLAIN}
//   unfolded     the email section starts unfolded                            {R_FOLDED}
//   rawhtml      the thread view returns the raw HTML part                    {R_SERVER}
// TAMPER=1 reddens the sum (8).
const fs = require('fs'), path = require('path')
const H = require('../agent/lib/harness.cjs')

const EH = 'lib/mail/email-html.ts', TV = 'lib/mail/thread-view.ts'
const TAMPERS = {
  letscript: [[EH, "const ALLOWED = new Set(['a',", "const ALLOWED = new Set(['script', 'a',"], [EH, "const DROP_WITH_CONTENT = new Set(['script', 'style',", "const DROP_WITH_CONTENT = new Set(['style',"]],
  letremote: [[EH, "if (t.name === 'img' && k === 'src') { if (DATA_IMAGE.test(v))", "if (t.name === 'img' && k === 'src') { if (DATA_IMAGE.test(v) || /^https?:/i.test(v))"]],
  framescripts: [[EH, "export const EMAIL_FRAME_SANDBOX = 'allow-same-origin allow-popups allow-popups-to-escape-sandbox'", "export const EMAIL_FRAME_SANDBOX = 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox'"]],
  keepquotes: [[EH, "if (q && opts.quotes === 'drop') {", "if (q && (false as boolean)) {"]],
  sametab: [[EH, "    if (t.name === 'a') kept.push('target=\"_blank\"', 'rel=\"noopener noreferrer nofollow\"')\n", '']],
  plainsplit: [[EH, '  if (at < 0) return { main: lines.join', '  if (true as boolean) return { main: lines.join']],
  unfolded: [[EH, 'export const EMAIL_FOLDED_BY_DEFAULT = true', 'export const EMAIL_FOLDED_BY_DEFAULT = false']],
  rawhtml: [[TV, 'html: cut?.html || null, html_full: full || null,', 'html: x.html || null, html_full: x.html || null,']],
}
const RED_OF = { letscript: ['R_NO_SCRIPT'], letremote: ['R_NO_REMOTE'], framescripts: ['R_FRAME'], keepquotes: ['R_QUOTES'], sametab: ['R_LINKS'],
  plainsplit: ['R_PLAIN'], unfolded: ['R_FOLDED'], rawhtml: ['R_SERVER'] }
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-email-render')
const load = H.install(out)
const E = load(EH)
const TVM = load(TV)

const BOX = '00000000-0000-4000-8000-0000000000b1'
const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })

const DIRTY = [
  '<html><head><style>body{background:url(https://t.example/bg.png)}</style><script>steal()</script></head><body>',
  '<div dir="ltr">Hi Cameron,<br>Quick question about <b>my program</b>.',
  '<script>alert(1)</script><SCRIPT SRC="https://evil.example/x.js"></SCRIPT>',
  '<img src="https://track.example/open.gif?id=1" width="1" height="1"><img src="http://cdn.example/logo.png">',
  '<img src="data:image/png;base64,iVBORw0KGgo=" alt="inline">',
  '<a href="javascript:alert(2)" onclick="steal()">bad link</a> <a href="https://neuroprogeny.com/book">book</a>',
  '<p onmouseover="x()" style="color:#333;background-image:url(https://t.example/p.png)">styled</p><p style="width:expression(alert(3))">e</p>',
  '<iframe src="https://evil.example"></iframe><svg><script>alert(4)</script></svg><object data="x.swf"></object>',
  '</div>',
  '<div class="gmail_quote"><div class="gmail_attr">On Mon, Dec 1, 2026 Cameron wrote:</div><blockquote class="gmail_quote" style="margin:0 0 0 .8ex">OLDGMAIL earlier text</blockquote></div>',
  '</body></html>',
].join('')
const OUTLOOK = '<div>New reply here.</div><div id="divRplyFwdMsg"><b>From:</b> Lee</div><div>OLDOUTLOOK quoted</div><p>OLDOUTLOOK more</p>'
const scriptFree = (h) => !/<script|<iframe|<svg|<object|\son\w+=|javascript:|expression\(|url\(/i.test(h)
const remoteFree = (h) => !/<img[^>]+src="https?:/i.test(h)

;(async () => {
  const cut = E.sanitizeEmailHtml(DIRTY, { quotes: 'drop' })
  const full = E.sanitizeEmailHtml(DIRTY, { quotes: 'keep' })
  check('R_NO_SCRIPT', scriptFree(cut.html) && scriptFree(full.html) && /my program/.test(cut.html), { cut: cut.html })
  check('R_NO_REMOTE', remoteFree(cut.html) && remoteFree(full.html) && /<img src="data:image\/png;base64,/.test(cut.html), { cut: cut.html })
  const doc = E.emailFrameDoc(cut.html)
  check('R_FRAME', !/allow-scripts/.test(E.EMAIL_FRAME_SANDBOX) && /default-src 'none'/.test(doc) && /img-src data:;/.test(doc) && !/img-src[^;]*https?/.test(doc)
    && /sandbox=\{EMAIL_FRAME_SANDBOX\}/.test(fs.readFileSync(path.join(H.SRC, 'components/mail/email-body.tsx'), 'utf8')), { sandbox: E.EMAIL_FRAME_SANDBOX })
  const ol = E.sanitizeEmailHtml(OUTLOOK, { quotes: 'drop' })
  check('R_QUOTES', cut.hasQuote && !/OLDGMAIL/.test(cut.html) && /OLDGMAIL/.test(full.html) && ol.hasQuote && /New reply here/.test(ol.html) && !/OLDOUTLOOK/.test(ol.html)
    && /OLDOUTLOOK/.test(E.sanitizeEmailHtml(OUTLOOK, { quotes: 'keep' }).html), { cut: cut.html, ol: ol.html })
  check('R_LINKS', /<a href="https:\/\/neuroprogeny\.com\/book" target="_blank" rel="noopener noreferrer nofollow">book<\/a>/.test(cut.html), { cut: cut.html })
  const p = E.splitPlainQuote('Hi Cameron,\nThanks for the call.\n\nOn Mon, Dec 1, 2026 at 9:00 AM Cameron <c@neuroprogeny.com> wrote:\n> earlier\n> text')
  const p2 = E.splitPlainQuote('Sounds good.\n> quoted line\n> another')
  check('R_PLAIN', p.main === 'Hi Cameron,\nThanks for the call.' && /^On Mon/.test(p.quoted) && /> text$/.test(p.quoted) && p2.main === 'Sounds good.' && /^> quoted/.test(p2.quoted), { p, p2 })

  // the fold: the default, and the card's use of it (source read as written)
  const pane = fs.readFileSync(path.join(H.SRC, 'components/mail/review-pane.tsx'), 'utf8')
  check('R_FOLDED', E.EMAIL_FOLDED_BY_DEFAULT === true && /useState\(EMAIL_FOLDED_BY_DEFAULT\)/.test(pane) && /setEmailFolded\(EMAIL_FOLDED_BY_DEFAULT\)/.test(pane)
    && /\{!emailFolded && thread && \(\(\) => \{/.test(pane) && /<EmailBody /.test(pane)
    && /pane\.email\.from_name/.test(pane) && /pane\.email\.subject/.test(pane) && /pane\.email\.received_at/.test(pane), { folded: E.EMAIL_FOLDED_BY_DEFAULT })

  // the server path: the browser gets the sanitized html only
  const db = H.stubDb({
    hub_mail_messages: [{ id: 'm1', connection_id: BOX, gmail_message_id: 'g1', gmail_thread_id: 't1' }],
    hub_mail_connections: [{ id: BOX, org_id: 'org-1', owner_user_id: 'me', email_address: 'cameron@neuroprogeny.com', visibility: 'private', status: 'active', scopes: [] }],
  })
  const v = await TVM.threadForViewer({ db, userId: 'me', isSuperadmin: true, orgIds: ['org-1'] }, 'm1',
    async () => [{ id: 'g1', from: 'Lee <lee@example.com>', to: 'c@neuroprogeny.com', date: null, subject: 'Q', body: 'plain', html: DIRTY }])
  const m = v.ok ? v.messages[0] : null
  // exactly the sanitizer's output (so the checks above cover what the browser gets), never the raw part
  check('R_SERVER', m && m.html === E.sanitizeEmailHtml(DIRTY, { quotes: 'drop' }).html && m.html_full === E.sanitizeEmailHtml(DIRTY, { quotes: 'keep' }).html
    && m.html !== DIRTY && !m.html.includes('<html') && m.has_quote === true,
    { v: v.ok ? { html: m.html.slice(0, 200) } : v })

  H.report(rows, active, RED_OF)
})().catch((e) => { console.error(e); process.exit(1) })
