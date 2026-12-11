#!/usr/bin/env node
// scripts/marketing/pure-tamper.cjs
//
// Pure checks on the marketing modules that decide safety: flags, sender, tokens,
// webhook signatures, the University redirect, rendering, the watchdog, intake
// validation and the Resend request. Compiles the REAL source with TypeScript's
// transpiler into this run's own temp directory and requires it. No network, no
// database. Cost: about 2 seconds.
//
// TAMPER=<selector> plants one defect into the source text before compiling, and the
// run must redden EXACTLY the declared set (the SET convention, not a count):
//   flagson     parseFlags treats any truthy value as on           {F1}
//   placeholder senderProblem forgets the placeholder sender       {P1}
//   svixopen    a bad signature is accepted                         {S3}
//   redirect    the University redirect loses both of its guards   {U2,U3,U4}
//   nostop      marketing SMS loses its opt-out wording             {R2}
//   onefail     the watchdog alarms on one failure, not two         {W4}
//   unsubreq    a marketing email may go without unsubscribe        {RS1}
//   noescape    merge values enter email HTML unescaped             {R6}
//   stopmerged  the STOP line check reads the merged text           {R7}
//   connected   phone calls claim to be connected with no phone line  {K3}
//   nocap       a bulk move over the per-run cap gets no message      {K5}
//   optout      readiness forgets the unsubscribe requirement        {Q1}
//   footwhy     the footer sentence loses Cameron's wording            {R8}
//   footaddr    the marketing footer loses its postal address line    {R9}
//   nopreview   the preview text is not emitted as a preheader          {PH1}
//   nolink      a bare URL in a plain-text marketing body is not linked {LK1}
//   relink      an existing anchor's URL is wrapped in a second link   {LK2}
//   mergelink   a URL inside a merge value (a contact's name) is linked {LK3}
// TAMPER=1 runs every selector at once and must redden the union.
// Exit: 0 green (untampered) or the declared set reddened (tampered); 1 a red that
// was not declared; 2 unknown selector or a substitution that matched nothing;
// 3 a tampered run whose red set is not the declaration.
const fs = require('fs'), path = require('path'), os = require('os'), Module = require('module')
const ts = require('typescript')

const ROOT = path.resolve(__dirname, '..', '..')
const SRC = path.join(ROOT, 'src')
const MODULES = ['lib/marketing/flags.ts', 'lib/marketing/policy.ts', 'lib/marketing/tokens.ts', 'lib/marketing/svix.ts',
  'lib/marketing/university.ts', 'lib/marketing/engine.ts', 'lib/marketing/held.ts', 'lib/marketing/render.ts', 'lib/marketing/watchdog.ts',
  'lib/marketing/intake.ts', 'lib/marketing/providers/resend.ts', 'lib/marketing/providers/types.ts', 'lib/crm-server.ts', 'lib/activity-log.ts', 'lib/phone.ts', 'lib/sms-split.ts', 'lib/marketing/ui-logic.ts', 'lib/marketing/db-errors.ts', 'lib/marketing/entry-events.ts', 'lib/marketing/job-runs.ts', 'lib/marketing/exits.ts', 'lib/marketing/links.ts', 'lib/marketing/checkout-link.ts', 'lib/marketing/live-show.ts']

const TAMPERS = {
  flagson: [['lib/marketing/flags.ts', "out[k] = (raw as Record<string, unknown>)[k] === 'on'", 'out[k] = Boolean((raw as Record<string, unknown>)[k])']],
  placeholder: [['lib/marketing/policy.ts', "if (domain === PLACEHOLDER_SENDER_DOMAIN) return 'sender_is_placeholder'", '']],
  svixopen: [['lib/marketing/svix.ts', "return { ok: false, reason: 'bad_signature' }", 'return { ok: true }']],
  redirect: [
    ['lib/marketing/university.ts', "if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes(BACKSLASH)) return null", "if (typeof path !== 'string') return null"],
    ['lib/marketing/university.ts', 'return url.origin === UNIVERSITY_ORIGIN ? url.toString() : null', 'return url.toString()'],
  ],
  nostop: [['lib/marketing/render.ts', "export const SMS_STOP_LINE = 'Reply STOP to opt out.'", "export const SMS_STOP_LINE = 'Text us anytime.'"]],
  onefail: [['lib/marketing/watchdog.ts', "finished.length >= 2 && finished[0].ok === false && finished[1].ok === false", 'finished.length >= 1 && finished[0].ok === false']],
  unsubreq: [['lib/marketing/providers/resend.ts', "if (msg.kind === 'marketing' && !msg.unsubscribeUrl) return { refused: 'marketing_without_unsubscribe' }", '']],
  noescape: [['lib/marketing/render.ts', 'resolveMergeTags(linked.template, escaped, escapeHtml(org))', 'resolveMergeTags(linked.template, cv, org)']],
  stopmerged: [['lib/marketing/render.ts', '!/reply stop/i.test(template))', '!/reply stop/i.test(plain))']],
  connected: [['lib/marketing/ui-logic.ts', ': i.lines < 1 ?', ': false ?']],
  nocap: [['lib/marketing/entry-events.ts', 'if (count <= ENTRY_CAP_PER_RUN) return null', 'return null']],
  optout: [['lib/marketing/ui-logic.ts', 'ok: !marketingEmail || i.unsubscribeReady,', 'ok: true,']],
  footwhy: [['lib/marketing/render.ts', "please feel free to message or email us.\"", "or you asked to hear from us.\""]],
  nopreview: [['lib/marketing/render.ts', "  if (preview) {\n    html = `<div", "  if (false) {\n    html = `<div"]],
  nolink: [['lib/marketing/render.ts', 'if (!looksHtml) return { template: mark(noMarks(template)), urls }', 'if (!looksHtml) return { template: noMarks(template), urls }']],
  relink: [['lib/marketing/render.ts', '.split(/(<a\\b[\\s\\S]*?<\\/a\\s*>|<[^>]*>)/i)', '.split(/(<[^>]*>)/i)']],
  mergelink: [['lib/marketing/render.ts', "markLinks(template, looksHtml)", "markLinks(resolveMergeTags(template, c, i.orgName), looksHtml)"]],
  footaddr: [
    ['lib/marketing/render.ts', '<br>${escapeHtml(MARKETING_FOOTER_ADDRESS)}', ''],
    ['lib/marketing/render.ts', '\\n${MARKETING_FOOTER_ADDRESS}', ''],
  ],
}
const RED_OF = { flagson: ['F1'], placeholder: ['P1'], svixopen: ['S3'], redirect: ['U2', 'U3', 'U4'], nostop: ['R2'], onefail: ['W4'], unsubreq: ['RS1'], noescape: ['R6'], stopmerged: ['R7'], connected: ['K3'], optout: ['Q1'], nocap: ['K5'], footwhy: ['R8'], footaddr: ['R9'], nopreview: ['PH1'], nolink: ['LK1'], relink: ['LK2'], mergelink: ['LK3'] }

const sel = process.env.TAMPER || ''
const active = sel === '1' ? Object.keys(TAMPERS) : sel ? sel.split(',') : []
for (const t of active) if (!TAMPERS[t]) { console.error(`unknown selector ${t}`); process.exit(2) }

// ── compile into THIS run's own directory (never a fixed path: verify runs in parallel) ──
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-pure-'))
for (const rel of MODULES) {
  // CRLF normalised: a Windows checkout (core.autocrlf) has CRLF, and anchors are written with LF
  let src = fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n')
  for (const t of active) for (const [file, from, to] of TAMPERS[t]) {
    if (file !== rel) continue
    if (!src.includes(from)) { console.error(`dead anchor: ${t} in ${file}`); process.exit(2) }
    src = src.split(from).join(to)
  }
  const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText
  const dest = path.join(out, rel.replace(/\.ts$/, '.js'))
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, js)
}
const origResolve = Module._resolveFilename
Module._resolveFilename = function (req, parent, ...rest) {
  if (req.startsWith('@/')) req = path.join(out, req.slice(2))
  return origResolve.call(this, req, parent, ...rest)
}
const L = (p) => require(path.join(out, p))
const { parseFlags } = L('lib/marketing/flags.js')
const { senderProblem } = L('lib/marketing/policy.js')
const tokens = L('lib/marketing/tokens.js')
const { verifySvix } = L('lib/marketing/svix.js')
const { universityTarget } = L('lib/marketing/university.js')
const { renderStep } = L('lib/marketing/render.js')
const { findProblems } = L('lib/marketing/watchdog.js')
const { validateIntake, definitionProblems } = L('lib/marketing/intake.js')
const { buildResendRequest } = L('lib/marketing/providers/resend.js')
const { emailIdempotencyKey } = L('lib/marketing/engine.js')
const ui = L('lib/marketing/ui-logic.js')
const entry = L('lib/marketing/entry-events.js')
const { constraintMessage } = L('lib/marketing/db-errors.js')
const crypto = require('crypto')

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })
const EM_DASH = String.fromCharCode(0x2014)

// flags
check('F1', JSON.stringify(parseFlags({ engine: 'on', intake: 'true', gate_live_sends: true })) === JSON.stringify({ engine: true, gate_live_sends: false, provider_email: false, provider_sms: false, intake: false, deliver_asset: false, mirror_legacy_stage: false, agent_enabled: false, help_bot_enabled: false, pages: false }), parseFlags({ engine: 'on', intake: 'true', gate_live_sends: true }))
check('F2', Object.values(parseFlags(null)).every((x) => x === false), parseFlags(null))
// sender
check('P1', senderProblem({ from_address: 'NP <hello@sender-not-set.neuroprogeny.com>', from_domain: 'sender-not-set.neuroprogeny.com' }) === 'sender_is_placeholder')
check('P2', senderProblem({ from_address: 'NP <hello@mail.neuroprogeny.com>', from_domain: 'mail.neuroprogeny.com' }) === null)
check('P3', senderProblem({ from_address: 'NP <hello@gmail.com>', from_domain: 'mail.neuroprogeny.com' }) === 'sender_address_not_on_domain')
// tokens
process.env.HUB_UNSUBSCRIBE_SECRET = 'x'.repeat(40)
const sid = '1b4e28ba-2fa1-41d2-883f-0016d3cca427'
const tok = tokens.mintUnsubscribeToken(sid)
check('T1', tokens.verifyUnsubscribeToken(tok) === sid, tok)
check('T2', tokens.verifyUnsubscribeToken(tok.slice(0, -2) + (tok.endsWith('AA') ? 'BB' : 'AA')) === null)
delete process.env.HUB_UNSUBSCRIBE_SECRET
check('T3', tokens.mintUnsubscribeToken(sid) === null && tokens.verifyUnsubscribeToken(tok) === null)
const at = tokens.newAssetToken()
check('T4', at.hash.length === 32 && !at.token.includes(at.hash.toString('hex')) && /^[A-Za-z0-9_-]{43}$/.test(at.token), at.token.length)
// svix
const secret = 'whsec_' + Buffer.from('k'.repeat(24)).toString('base64')
const sign = (s, id, ts, body) => 'v1,' + crypto.createHmac('sha256', Buffer.from(s.slice(6), 'base64')).update(`${id}.${ts}.${body}`).digest('base64')
const now = 1_800_000_000
const body = '{"type":"email.delivered"}'
check('S1', verifySvix(secret, { id: 'm1', timestamp: String(now), signature: sign(secret, 'm1', now, body) }, body, now).ok === true)
check('S2', verifySvix(secret, { id: null, timestamp: null, signature: null }, body, now).reason === 'unsigned')
const other = 'whsec_' + Buffer.from('z'.repeat(24)).toString('base64')
check('S3', verifySvix(secret, { id: 'm1', timestamp: String(now), signature: sign(other, 'm1', now, body) }, body, now).ok === false)
check('S4', verifySvix(secret, { id: 'm1', timestamp: String(now - 3600), signature: sign(secret, 'm1', now - 3600, body) }, body, now).reason === 'stale')
check('S5', verifySvix(undefined, { id: 'm1', timestamp: String(now), signature: 'v1,x' }, body, now).reason === 'secret_missing')
// University redirect
check('U1', universityTarget('/signup?asset=guide') === 'https://university.neuroprogeny.com/signup?asset=guide')
check('U2', universityTarget('//evil.example/x') === null, universityTarget('//evil.example/x'))
check('U3', universityTarget('/' + String.fromCharCode(92) + 'evil.example') === null, universityTarget('/' + String.fromCharCode(92) + 'evil.example'))
check('U4', universityTarget('https://evil.example/') === null, universityTarget('https://evil.example/'))
// rendering
const person = { first_name: 'Ana', last_name: 'B', email: 'a@x.io', phone: '+15555550100', pipeline_stage: '' }
const e1 = renderStep({ channel: 'email', kind: 'marketing', subject: 'Hi {{first_name}}', body: 'Hello {{first_name}}', contact: person, orgName: 'Neuro Progeny', unsubscribeUrl: 'https://h/u?t=1', assetUrl: null })
check('R1', e1.subject === 'Hi Ana' && e1.html.includes('https://h/u?t=1') && e1.text.includes('Unsubscribe: https://h/u?t=1'), e1)
const s1 = renderStep({ channel: 'sms', kind: 'marketing', subject: null, body: 'Hi {{first_name}}', contact: person, orgName: 'NP', unsubscribeUrl: null, assetUrl: null })
check('R2', s1.text === 'Hi Ana Reply STOP to opt out.', s1.text)
const s2 = renderStep({ channel: 'sms', kind: 'service', subject: null, body: 'See you at 3', contact: person, orgName: 'NP', unsubscribeUrl: null, assetUrl: null })
check('R3', s2.text === 'See you at 3', s2.text)
const s3 = renderStep({ channel: 'sms', kind: 'service', subject: null, body: 'Your guide: {{asset_link}}', contact: person, orgName: 'NP', unsubscribeUrl: null, assetUrl: 'https://h/a/T' })
check('R4', s3.text === 'Your guide: https://h/a/T', s3.text)
check('R5', !e1.html.includes(EM_DASH) && !e1.text.includes(EM_DASH))
const evil = { ...person, first_name: '<a href="https://evil.example">Claim</a>' }
const e2 = renderStep({ channel: 'email', kind: 'service', subject: 's', body: '<p>Hi {{first_name}}</p>', contact: evil, orgName: 'NP', unsubscribeUrl: null, assetUrl: null })
check('R6', !e2.html.includes('<a href') && e2.html.includes('&lt;a href'), e2.html)
const s4 = renderStep({ channel: 'sms', kind: 'marketing', subject: null, body: 'Hi {{first_name}}', contact: { ...person, first_name: 'Reply STOP' }, orgName: 'NP', unsubscribeUrl: null, assetUrl: null })
// R7 asks only whether SOMETHING was appended, and compares a hostile name with a plain one,
// so it reddens when the NAME changes the outcome and not when the wording changes (disjoint from R2)
check('R7', (s4.text !== 'Hi Reply STOP') === (s1.text !== 'Hi Ana'), { hostile: s4.text, plain: s1.text })
// the marketing email footer, Cameron's ruling of Dec 4 2026 (coordinator-inbox 033 item 4), written out literally
// here so a change to the wording in render.ts reddens. R8 is the sentence; R9 is the address line, placed between the
// sentence and the unsubscribe link, and absent from a service email (disjoint: neither reads the other's text).
const FOOT_SENTENCE = "As part of our mission we strive to bring you more value and resources. If there is anything you're interested in learning more about, please feel free to message or email us."
const FOOT_ADDRESS = 'Neuro Progeny, 1082 N Main St, Waynesville, NC 28786'
check('R8', e1.text.includes(`\n\n${FOOT_SENTENCE}\n`) && e1.html.includes(FOOT_SENTENCE.replace("'", '&#39;'))
  && !/asked to hear from/.test(e1.text + e1.html), { text: e1.text, html: e1.html })
check('R9', e1.text.endsWith(`\n${FOOT_ADDRESS}\nUnsubscribe: https://h/u?t=1`) && e1.html.includes(`<br>${FOOT_ADDRESS}<br><a href="https://h/u?t=1">`)
  && e1.html.indexOf(FOOT_ADDRESS) > e1.html.indexOf('<hr') && !e2.html.includes(FOOT_ADDRESS) && !e2.text.includes(FOOT_ADDRESS), { text: e1.text, html: e1.html, service: e2.html })
// preview text (hub_259, inbox 014 item 1): a hidden preheader at the very top of the HTML, escaped, never in the
// plain-text part; no preview, no preheader
const pv = renderStep({ channel: 'email', kind: 'marketing', subject: 's', body: 'Hello', contact: person, orgName: 'NP', unsubscribeUrl: null, assetUrl: null, previewText: 'A free hour & more' })
check('PH1', pv.html.startsWith('<div style="display:none;') && pv.html.includes('>A free hour &amp; more</div><p>Hello</p>')
  && !pv.text.includes('A free hour') && !e1.html.includes('display:none'), { html: pv.html, text: pv.text })
// auto-linking (inbox 014 item 2): a bare URL in a marketing body becomes an anchor with the same href in the HTML;
// trailing punctuation stays outside; the plain-text part is unchanged
const lk1 = renderStep({ channel: 'email', kind: 'marketing', subject: 's', body: 'Seat: https://c.example/?a=1&b=2.', contact: person, orgName: 'NP', unsubscribeUrl: null, assetUrl: null })
check('LK1', lk1.html.startsWith('<p>Seat: <a href="https://c.example/?a=1&amp;b=2">https://c.example/?a=1&amp;b=2</a>.</p>')
  && lk1.text.startsWith('Seat: https://c.example/?a=1&b=2.') && !lk1.text.includes('<a'), { html: lk1.html, text: lk1.text })
// an existing anchor, and a URL inside a tag, are left exactly as written
const ANCHOR = '<a href="https://a.example/x">https://a.example/x</a>', IMG = '<img src="https://i.example/p.png">'
const lk2 = renderStep({ channel: 'email', kind: 'marketing', subject: 's', body: `<p>Go ${ANCHOR} ${IMG}</p>`, contact: person, orgName: 'NP', unsubscribeUrl: null, assetUrl: null })
check('LK2', lk2.html.startsWith(`<p>Go ${ANCHOR} ${IMG}</p>`) && (lk2.html.match(/<a /g) ?? []).length === 1, lk2.html)
// only the staff's own URLs are linked: a URL inside a merge value stays text, and service email is not linked
const lk3 = renderStep({ channel: 'email', kind: 'marketing', subject: 's', body: '<p>Hi {{first_name}}</p>', contact: { ...person, first_name: 'https://evil.example' }, orgName: 'NP', unsubscribeUrl: null, assetUrl: null })
const lk3s = renderStep({ channel: 'email', kind: 'service', subject: 's', body: 'See https://c.example', contact: person, orgName: 'NP', unsubscribeUrl: null, assetUrl: null })
check('LK3', lk3.html.startsWith('<p>Hi https://evil.example</p>') && !lk3.html.includes('href="https://evil') && lk3s.html === '<p>See https://c.example</p>', { marketing: lk3.html, service: lk3s.html })
// watchdog
const t0 = new Date('2026-10-01T12:00:00Z')
const run = (min, ok) => ({ job: 'campaign-steps', started_at: new Date(t0.getTime() - min * 60000).toISOString(), finished_at: new Date(t0.getTime() - min * 60000 + 1000).toISOString(), ok })
const EXP = [{ job: 'campaign-steps', maxGapMinutes: 20 }]
check('W1', findProblems(EXP, [], t0)[0]?.problem === 'not_running')
check('W2', findProblems(EXP, [run(4, true), run(9, true)], t0).length === 0)
check('W3', findProblems(EXP, [run(4, false), run(9, false)], t0)[0]?.problem === 'failed_twice')
check('W4', findProblems(EXP, [run(4, false), run(9, true)], t0).length === 0, findProblems(EXP, [run(4, false), run(9, true)], t0))
// intake
const def = { fields: [{ key: 'email', label: 'Email', type: 'email', required: true, maps_to: 'email' }, { key: 'phone', label: 'Phone', type: 'tel', maps_to: 'phone' }],
  consents: [{ id: 'news', channel: 'email', kind: 'marketing', text: 'Send me the newsletter.' }, { id: 'texts', channel: 'sms', kind: 'marketing', text: 'Text me updates.' }] }
check('I1', validateIntake(def, {}, []).ok === false)
const ok1 = validateIntake(def, { email: 'A@B.io' }, ['news', 'forged'])
check('I2', ok1.ok && ok1.email === 'a@b.io' && ok1.consents.length === 1 && ok1.consents[0].text === 'Send me the newsletter.', ok1)
check('I3', validateIntake(def, { email: 'a@b.io' }, ['texts']).ok === false)
check('I4', definitionProblems({ fields: [{ key: 'name', label: 'Name', type: 'text' }], consents: [] }).length > 0)
// Resend request
const base = { orgId: 'o', sendId: sid, idempotencyKey: 'hub-k1', from: 'NP <hello@mail.x.io>', to: 'a@b.io', subject: 's', html: '<p>h</p>', text: 'h', kind: 'marketing' }
check('RS1', 'refused' in buildResendRequest({ ...base }), buildResendRequest({ ...base }))
const rq = buildResendRequest({ ...base, unsubscribeUrl: 'https://h/u?t=1' })
check('RS2', rq.body?.headers?.['List-Unsubscribe'] === '<https://h/u?t=1>' && rq.body?.headers?.['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click', rq)
check('RS3', rq.headers?.['Idempotency-Key'] === 'hub-k1')
check('E1', emailIdempotencyKey('c1', 'campaign:x:enr:y:step:z') === emailIdempotencyKey('c1', 'campaign:x:enr:y:step:z')
  && emailIdempotencyKey('c1', 'campaign:x:enr:y:step:z') !== emailIdempotencyKey('c2', 'campaign:x:enr:y:step:z'), emailIdempotencyKey('c1', 'k'))

// Funnels screens: sources, readiness, reasons, copy
check('K1', ui.sourceKeyFor('booking', 'Intro Call!') === 'booking:intro-call' && ui.sourceKeyFor('call_missed', '') === 'call:missed'
  && ui.sourceKeyFor('stage', '1b4e28ba-2fa1-41d2-883f-0016d3cca427') === 'stage:1b4e28ba-2fa1-41d2-883f-0016d3cca427', ui.sourceKeyFor('booking', 'Intro Call!'))
check('K2', ui.sourceKeyFor('tag', '  ') === null && ui.sourceKeyFor('form', 'Bad Key') === null && ui.sourceKeyFor('stage', 'x') === null)
// connection status comes from the real state; nothing is connected when it is unknown
const st0 = ui.buildSourceStatus({ queue: true, stageTrigger: true, tagTrigger: true, lines: 0 })
const st2 = ui.buildSourceStatus({ queue: true, stageTrigger: true, tagTrigger: true, lines: 2 })
const stq = ui.buildSourceStatus({ queue: false, stageTrigger: true, tagTrigger: true, lines: 2 })
check('K3', ui.sourceIsConnected('form:webinar', st0) && !ui.sourceIsConnected('call:missed', st0) && ui.sourceIsConnected('call:missed', st2)
  && ui.sourceIsConnected('tag:vip', st2) && !ui.sourceIsConnected('tag:vip', stq) && !ui.sourceIsConnected('stage:x', stq)
  && !ui.sourceIsConnected('booking:intro', st2) && !ui.sourceIsConnected('quiz:x', st2) && !ui.sourceIsConnected('form:webinar', undefined))
check('K4', ui.sourceKeyFor('call_inbound', '') === 'call:answered' && ui.sourceGroup('call:inbound') === 'call_answered'
  && ui.sourceGroup('call:answered') === 'call_answered' && ui.sourceGapText('call:answered', st2) === null && typeof ui.sourceGapText('booking:x', st2) === 'string')
check('K5', entry.entryCapNote(entry.ENTRY_CAP_PER_RUN) === null && /100 people every 5 minutes/.test(String(entry.entryCapNote(250)))
  && /about 15 minutes/.test(String(entry.entryCapNote(250))) && !/\u2014/.test(String(entry.entryCapNote(250))), entry.entryCapNote(250))
const base0 = { senderProblem: null, unsubscribeReady: false, routeKeys: [], forms: [], previewed: [0], testDriveDone: true }
const rd = (x) => Object.fromEntries(ui.readiness({ ...base0, ...x }).map((r) => [r.id, r]))
check('Q1', rd({ steps: [{ channel: 'email', kind: 'marketing' }] }).optout.ok === false && rd({ steps: [{ channel: 'sms', kind: 'marketing' }] }).optout.ok === true)
const qf = rd({ steps: [{ channel: 'sms', kind: 'service' }], routeKeys: ['form:a'], forms: [{ id: 'F1', source_key: 'form:a', name: 'A', status: 'draft', consents: [{ text: 'x' }] }] }).consent
check('Q2', qf.ok === false && qf.fix === 'forms' && qf.formId === 'F1', qf)
check('Q3', rd({ steps: [{ channel: 'sms', kind: 'service' }, { channel: 'email', kind: 'service' }], previewed: [0] }).previews.ok === false
  && rd({ steps: [{ channel: 'email', kind: 'service' }], senderProblem: 'sender_is_placeholder' }).sender.fix === 'settings')
check('N1', /switched off/.test(ui.reasonText('engine_off')) && /opted out or bounced/.test(ui.reasonText('suppressed_complaint')) && ui.reasonText('weird_code').includes('weird code'))
const copy = [JSON.stringify(ui.TEMPLATES), ...['engine_off', 'no_marketing_consent', 'cap_reached', 'outside_send_window'].map(ui.reasonText),
  // recursive: the Campaign Builder's components live in components/marketing/agent and are Funnels copy too
  ...fs.readdirSync(path.join(SRC, 'components', 'marketing'), { recursive: true }).map(String).filter((f) => /\.tsx?$/.test(f))
    .map((f) => fs.readFileSync(path.join(SRC, 'components', 'marketing', f), 'utf8'))].join(' ')
check('N2', !copy.includes(EM_DASH), 'an em dash in Funnels copy')
const fkMsg = constraintMessage({ code: '23503', message: 'insert or update on table "sequences" violates foreign key constraint "sequences_created_by_fkey"' }, 'The steps')
check('D1', fkMsg === 'The steps could not be saved because your team member record could not be matched to this organization.'
  && constraintMessage({ code: 'PGRST116', message: 'x' }, 'The steps') === null
  && !/violates|constraint|sequences_|insert/.test(constraintMessage({ code: '23503', message: 'violates foreign key constraint "other_fkey"' }, 'The steps')), fkMsg)

fs.rmSync(out, { recursive: true, force: true })
const red = rows.filter((r) => !r.ok).map((r) => r.id).sort()
for (const r of rows) console.log(`${r.ok ? 'ok  ' : 'RED '} ${r.id}${r.ok ? '' : `  got ${JSON.stringify(r.got)}`}`)
if (!active.length) {
  console.log(red.length ? `FAIL: ${red.length} red of ${rows.length}` : `PASS: ${rows.length} of ${rows.length}`)
  process.exit(red.length ? 1 : 0)
}
const want = Array.from(new Set(active.flatMap((t) => RED_OF[t]))).sort()
console.log(`red {${red.join(',')}}, declared {${want.join(',')}}`)
if (red.length === 0) { console.error('FATAL: a TAMPERED run PASSED.'); process.exit(3) }
if (JSON.stringify(red) !== JSON.stringify(want)) { console.error('FATAL: tampered red SET does not match the declaration.'); process.exit(3) }
process.exit(0)
