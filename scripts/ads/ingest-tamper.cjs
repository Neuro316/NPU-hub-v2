#!/usr/bin/env node
// scripts/ads/ingest-tamper.cjs
//
// The ads ingest contract (src/lib/ads/contract.ts), the Klaviyo list import (src/lib/ads/klaviyo-import.ts), the Zoom
// imports (src/lib/ads/zoom-import.ts) and the forward-only stage move (src/lib/pipelines/live-show.ts), compiled from
// the REAL source with planted defects.
// No database, no network, no secrets. Each red set is declared from the intent of the check, before any run.
//
//   A_DEDUPE      a row matches the oldest live contact on email (or an alt email) first, then on the last 10 digits
//                 of a phone; a match never creates a contact; the same person twice in one file is skipped
//   A_FIRST_TOUCH the attribution row and the hook, warm and qualifier tags are written only for a contact with no
//                 attribution; a contact that has one gets the campaign tag only; a raced attribution (23505) adds no
//                 first-touch tag
//   A_CONSENT     a grant only for a subscribed row or a ticked box; never over an opt-out, a suppression or
//                 do_not_contact; never twice; the SMS reminders box is kind service
//   C_HOOK_AD     hookFromAdName reads H0 to H6 and W1 from NP_Live_<hook>_...; anything else is organic; adTags adds
//                 warm:W1 for a W1 ad or ad set and gives hook:organic for an organic lead
//   C_ATTENDED    attended is joins summed (rejoins add up) at 10 minutes or more, 10 exactly included
//   C_STAYED      stayed_to_end is any join with no leave_time or a leave_time at or after drawing_time (a late joiner too)
//   K_MAPPING     Klaviyo headers match ignoring case, spaces and underscores; quoted commas, CR LF and a BOM parse;
//                 unknown headers and missing expected ones are reported; no usable email skips the row; the REAL
//                 export (Klaviyo's standard columns ignored quietly, cyy_ columns missing, True and False, no email
//                 consent column, a millisecond UTC timestamp kept as that instant, Phone Number used only when
//                 cyy_mobile_phone is absent) reads correctly
//   K_TEST_PROFILE  a row whose cyy_utm_source is test (trimmed, any case) is skipped as test_profile, writes nothing
//   K_SHOWN_TEXT  each grant is recorded with the page as its source and the exact words of the box ticked as
//                 text_shown (email box for email, SMS box for SMS); the evidence holds list, custom_source, page,
//                 line, box and the under-button line with the privacy link
//   K_HOOK_UTM    hookFromUtm reads H0 to H6 or W1 from cyy_utm_content; W1 gives hook:W1 and warm:W1
//   K_NO_ENROLL   no import (Klaviyo, Zoom registrants, Zoom attendance) calls enroll, send or entry-event code (source
//                 scan and recorded writes); each writes only its tables and RPCs; the Zoom imports never record consent;
//                 a route listening on a tag or a stage it writes blocks the write
//   K_GIVEAWAY    giveaway_eligible is attended AND stayed_to_end
//   Z_ENV         the project comes from the Supabase URL (nonprod, production, anything else unknown); nonprod writes,
//                 production only with the exact typed word PRODUCTION, unknown never; both routes ask the gate before
//                 any write
//   Z_DIRECT      registrant sync: a matched contact with attribution gets only its null zoom ids filled (never
//                 overwritten, first touch untouched); one without attribution gets a zoom_direct row (platform null,
//                 first_touch_at = registration time, ids filled) with hook:organic; no match creates the contact
//                 (source import_zoom_cyy) then the row; a fill is written only where the column is still null
//   Z_ONE_LEAD    a registrant writes a lead row (zoom_direct, zoom:<registrant id>) only when the contact has no lead
//                 row at all; a Klaviyo lead keeps its one row
//   Z_MATCH       a participant is matched by email, else registrant id, else a name held by exactly one registered
//                 contact of the campaign; an ambiguous or unknown name is unmatched, listed, never created
//   Z_REPORT_END  open joins close at the report's latest leave_time, never at the time of the import
//   Z_UPGRADE     a stored attended row only moves forward (minutes never down, stayed_to_end never unset); not attended
//                 writes nothing; Discovery Booked and later never move back; a same report again writes nothing
//   K_RERUN       (no selector) the second run of the same file writes nothing
//   S_FORWARD     (no selector) a card only moves forward; Enrolled is final
//
//   dedupe                     the phone fallback is dropped                                 {A_DEDUPE}
//   first-touch                first-touch tags are added even when attribution exists       {A_FIRST_TOUCH}
//   consent-never-downgraded   an email opt-out no longer stops a grant                       {A_CONSENT}
//   hook-from-ad-name          W1 is not read from an ad name                                 {C_HOOK_AD}
//   attended-threshold         exactly 10 minutes no longer counts                            {C_ATTENDED}
//   stayed-to-end              a join must start before drawing_time to count                 {C_STAYED}
//   klaviyo-row-mapping        headers no longer ignore spaces                                {K_MAPPING}
//   hook-from-utm              W1 no longer adds warm:W1                                      {K_HOOK_UTM}
//   import-never-enrolls       a route listening on a written tag no longer blocks the write  {K_NO_ENROLL}
//   giveaway-eligible          eligible is attended OR stayed_to_end                          {K_GIVEAWAY}
//   test-profile-skipped       a test profile is imported like any other row                  {K_TEST_PROFILE}
//   consent-shown-text         the SMS grant is recorded with the email box's text            {K_SHOWN_TEXT}
//   env-guard                  production writes without the typed word                       {Z_ENV}
//   zoom-direct-plan           a registrant id already on the row is overwritten              {Z_DIRECT}
//   one-lead-per-contact       a lead row is written even when the contact has one            {Z_ONE_LEAD}
//   participant-match          a name held by several registered contacts still matches       {Z_MATCH}
//   report-end-not-now         open joins close at the time of the import                     {Z_REPORT_END}
//   attended-upgrade-only-forward  a shorter later report lowers the stored minutes           {Z_UPGRADE}
// TAMPER=1 reddens the sum (18).
const fs = require('fs'), path = require('path'), os = require('os')
const ts = require('typescript')
const H = require('../agent/lib/harness.cjs')

const CT = 'lib/ads/contract.ts', KI = 'lib/ads/klaviyo-import.ts', LS = 'lib/pipelines/live-show.ts', ZI = 'lib/ads/zoom-import.ts'
const FILES = [CT, KI, LS, ZI, 'lib/pipelines/positions.ts', 'lib/contacts/same-person.ts', 'lib/contacts/match.ts', 'lib/phone.ts']
const TAMPERS = {
  'dedupe': [[KI, '  return p ? idx.get(`p:${p}`) ?? null : null\n', '  return null\n']],
  'first-touch': [[KI, 'const first = f.hasAttribution ? [] : firstTouchTags(', 'const first = firstTouchTags(']],
  'consent-never-downgraded': [[KI, "    else if (revoked(f.emailMarketing) || revoked(f.emailService)) skipped.push('email:opted_out')\n", '']],
  'hook-from-ad-name': [[CT, 'const AD_NAME_HOOK = /^NP_Live_(H[0-6]|W1)(?:_|$)/i', 'const AD_NAME_HOOK = /^NP_Live_(H[0-6])(?:_|$)/i']],
  'attended-threshold': [[CT, 'attended: minutes >= ATTENDED_MIN_MINUTES', 'attended: minutes > ATTENDED_MIN_MINUTES']],
  'stayed-to-end': [[CT, '    if (!r.leave_time || b >= draw) stayed = true', '    if (a <= draw && b >= draw) stayed = true']],
  'klaviyo-row-mapping': [[KI, ".replace(/[\\s_]+/g, '')", ".replace(/_+/g, '')"]],
  'hook-from-utm': [[CT, "[`hook:${hook}`, ...(hook === 'W1' ? [TAGS.warmW1] : [])]", '[`hook:${hook}`]']],
  'import-never-enrolls': [[KI, '  const keys = new Set([...tagsWritten.map((t) => `tag:${slugPart(t)}`), ...cyyStageIds.map((id) => `stage:${id}`)])',
    '  const keys = new Set([...cyyStageIds.map((id) => `stage:${id}`)])']],
  'giveaway-eligible': [[CT, '  return a.attended && a.stayed_to_end', '  return a.attended || a.stayed_to_end']],
  'test-profile-skipped': [[KI, "    if (String(cell(r, 'cyy_utm_source') ?? '').trim().toLowerCase() === TEST_UTM_SOURCE) { out.skipped.push({ line, reason: 'test_profile' }); continue }\n", '']],
  'consent-shown-text': [[KI, 'p_text_shown: sms ? CYY_SMS_CONSENT_TEXT : CYY_EMAIL_CONSENT_TEXT', 'p_text_shown: CYY_EMAIL_CONSENT_TEXT']],
  'env-guard': [[CT, "if (project.kind === 'production') return typed === PRODUCTION_WORD ? { ok: true } : { ok: false, reason: 'production_needs_word' }",
    "if (project.kind === 'production') return { ok: true }"]],
  'zoom-direct-plan': [[ZI, 'if (!f.attribution.zoom_registrant_id && r.id) x.zoom_registrant_id = r.id', 'if (r.id) x.zoom_registrant_id = r.id']],
  'one-lead-per-contact': [[ZI, 'leadEvent: f.anyLead ? null : {', 'leadEvent: false ? null : {']],
  'participant-match': [[ZI, 'if (ids && ids.length === 1) return', 'if (ids && ids.length >= 1) return']],
  'report-end-not-now': [[ZI, 'if (best !== -Infinity) return { end: new Date(best).toISOString(), noLeaveTimes: false }',
    'if (best !== -Infinity) return { end: new Date().toISOString(), noLeaveTimes: false }']],
  'attended-upgrade-only-forward': [[ZI, 'const effMinutes = f.stored && Number.isFinite(storedMin) ? Math.max(storedMin, minutes) : minutes', 'const effMinutes = minutes']],
}
const RED_OF = {
  'dedupe': ['A_DEDUPE'], 'first-touch': ['A_FIRST_TOUCH'], 'consent-never-downgraded': ['A_CONSENT'],
  'hook-from-ad-name': ['C_HOOK_AD'], 'attended-threshold': ['C_ATTENDED'], 'stayed-to-end': ['C_STAYED'],
  'klaviyo-row-mapping': ['K_MAPPING'], 'hook-from-utm': ['K_HOOK_UTM'], 'import-never-enrolls': ['K_NO_ENROLL'], 'giveaway-eligible': ['K_GIVEAWAY'],
  'test-profile-skipped': ['K_TEST_PROFILE'], 'consent-shown-text': ['K_SHOWN_TEXT'],
  'env-guard': ['Z_ENV'], 'zoom-direct-plan': ['Z_DIRECT'], 'one-lead-per-contact': ['Z_ONE_LEAD'], 'participant-match': ['Z_MATCH'],
  'report-end-not-now': ['Z_REPORT_END'], 'attended-upgrade-only-forward': ['Z_UPGRADE'],
}

// ── compile only the files this harness needs (the shared compiler's folder list does not include lib/ads) ──
const active = H.selectors(TAMPERS)
for (const t of active) if (!TAMPERS[t]) { console.error(`unknown selector ${t}`); process.exit(2) }
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ads-ingest-'))
for (const rel of FILES) {
  let src = fs.readFileSync(path.join(H.SRC, rel), 'utf8').replace(/\r\n/g, '\n')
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
const load = H.install(out)
const C = load(CT), K = load(KI), L = load(LS), Z = load(ZI)

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const ORG = '00000000-0000-0000-0000-000000000001'
const NOW = '2026-12-16T15:00:00.000Z'
const noConsent = { emailMarketing: null, smsMarketing: null, smsService: null, suppressedEmail: false, suppressedSms: false, doNotContact: false, phoneMatches: true }
const facts = (o = {}) => ({ contact: null, hasAttribution: false, card: null, enrolled: false, leadRecorded: false, consent: noConsent, ...o })
const parsed = (row, line = 2, phone = null) => ({ line, phone, row: { email_state: null, ...row } })

// Zoom fixtures (drawing 12:50 ET = 17:50Z)
const MEET = '99911122233'
const REG = { id: 'RG1', email: 'zed@x.com', first_name: 'Zed', last_name: 'Ray', create_time: '2026-12-04T15:00:00Z', join_url: 'https://zoom.us/w/99911122233?tk=abc' }
const rfacts = (o = {}) => ({ contact: null, attribution: null, card: null, enrolled: false, anyLead: false, ...o })
const pj = (a, b, o = {}) => ({ line: 2, name: null, email: 'e@x.com', registrant_id: null, join_time: `2026-12-15T${a}:00.000Z`, leave_time: b ? `2026-12-15T${b}:00.000Z` : null, ...o })
const SET = { drawingTime: '2026-12-15T17:50:00Z', end: '2026-12-15T18:30:00.000Z', meetingId: MEET, orgId: ORG }
const STAGE_ROWS = [['stage-cyy-registered', 'Registered'], ['stage-cyy-contacted', 'Contacted'], ['stage-cyy-attended', 'Attended'], ['stage-cyy-stayed-to-end', 'Stayed to End'],
  ['stage-cyy-discovery-booked', 'Discovery Booked'], ['stage-cyy-discovery-held', 'Discovery Held'], ['stage-cyy-enrolled', 'Enrolled'], ['stage-cyy-not-now', 'Not Now']]
  .map(([k, n], i) => ({ id: `S${i}`, pipeline_id: 'P-CYY', legacy_key: k, name: n, position: i, org_id: ORG }))
const CYY_DB = { pipelines: [{ id: 'P-CYY', legacy_key: 'pipeline-cyy-dec15', name: 'Choose Your Year Dec 15', position: 9, org_id: ORG }], pipeline_stages: STAGE_ROWS,
  contacts: [{ id: 'E', tags: [] }] }

;(async () => {
  // ── A_DEDUPE ──
  {
    const A = { id: 'A', email: 'a@x.com', phone: null, tags: [], created_at: '2020-01-01T00:00:00Z' }
    const B = { id: 'B', email: 'b@x.com', phone: '+18285550101', tags: [], created_at: '2021-01-01T00:00:00Z' }
    const Cc = { id: 'C', email: null, phone: '(828) 555-0101', tags: [], created_at: '2022-01-01T00:00:00Z' }
    const D = { id: 'D', email: 'd@x.com', phone: null, custom_fields: { alt_emails: ['alt@x.com'] }, tags: [], created_at: '2023-01-01T00:00:00Z' }
    const idx = K.buildIndex([D, Cc, B, A])
    const m = (e, p) => (K.matchRow(idx, e, p) || {}).id || null
    const cases = [m('a@x.com', null) === 'A', m('new@x.com', '828.555.0101') === 'B', m(' B@X.com ', null) === 'B', m('alt@x.com', null) === 'D',
      m('none@x.com', null) === null, m('a@x.com', '+18285550101') === 'A', m('none@x.com', '+15555550000') === null]
    const plan = K.planRow(parsed({ email: 'new@x.com' }, 2, '+18285550101'), ORG, facts({ contact: B }), NOW)
    const read = K.readRows('email,cyy_mobile_phone\none@x.com,8285550111\ntwo@x.com,(828) 555-0111\nthree@x.com,\n')
    check('A_DEDUPE', cases.every(Boolean) && plan.match === 'matched' && plan.create === null && plan.contactId === 'B'
      && read.rows.length === 2 && eq(read.skipped, [{ line: 3, reason: 'same_person_in_file' }]),
    { cases: cases.map((x) => (x ? 1 : 0)).join(''), create: plan.create, skipped: read.skipped })
  }

  // ── A_FIRST_TOUCH ──
  {
    const row = { email: 'p@x.com', cyy_utm_content: 'NP_Live_H3_cold_video', cyy_q1: 'Trusting my own decisions', cyy_q2_slug: 'ready_now' }
    const existing = { id: 'E', email: 'p@x.com', phone: null, tags: ['sensorium'], created_at: '2020-01-01T00:00:00Z' }
    const had = K.planRow(parsed(row), ORG, facts({ contact: existing, hasAttribution: true }), NOW)
    const fresh = K.planRow(parsed(row), ORG, facts({ contact: existing, hasAttribution: false }), NOW)
    const isFirst = (t) => /^(hook|warm|q1|q2):/.test(t)
    const want = ['Choose Your Year Dec 15', 'hook:H3', 'q1:trusting-my-own-decisions', 'q2:ready-now']
    // a raced attribution: the insert answers 23505, and no first-touch tag is added
    const db = H.stubDb({ contacts: [{ id: 'E', tags: ['sensorium'] }] }, {
      table: (t, ops) => (t === 'contact_attribution' && ops.some((o) => o[0] === 'insert') ? { data: null, error: { code: '23505' } } : undefined),
    })
    const plan = { problem: null, blockedBy: [], registeredStageId: 'S-REG', read: { rows: [parsed(row)] }, plans: [fresh] }
    await K.writeImport(db, ORG, plan, null)
    const upd = db.calls.find((c) => c.table === 'contacts' && c.ops.some((o) => o[0] === 'update'))
    const written = upd ? upd.ops.find((o) => o[0] === 'update')[1][0].tags : []
    check('A_FIRST_TOUCH', had.attribution === null && eq(had.tagsToAdd, ['Choose Your Year Dec 15']) && !had.tagsWritten.some(isFirst)
      && fresh.attribution && fresh.attribution.source === 'klaviyo_cyy' && fresh.attribution.q2 === 'ready-now' && want.every((t) => fresh.tagsToAdd.includes(t))
      && !written.some(isFirst) && written.includes('Choose Your Year Dec 15'),
    { had: had.tagsToAdd, fresh: fresh.tagsToAdd, raced: written })
  }

  // ── A_CONSENT ──
  {
    const d = (row, f = {}) => K.decideConsent({ email: 'c@x.com', email_state: null, ...row }, { ...noConsent, ...f })
    const g = (r) => r.grants.map((x) => `${x.channel}:${x.kind}`).join(',')
    const cases = [
      g(d({ email_state: 'subscribed' })) === 'email:marketing',
      g(d({}, { emailMarketing: 'marketing_revoked' })) === '',
      g(d({ email_state: 'unsubscribed' })) === '',
      g(d({ email_state: 'never_subscribed' })) === '',
      g(d({ email_state: null })) === 'email:marketing',
      g(d({ email_state: 'unsubscribed', cyy_sms_reminders_opt_in: true })) === 'sms:service',
      g(d({ email_state: 'unsubscribed', cyy_sms_reminders_opt_in: true }, { smsMarketing: 'marketing_revoked' })) === '',
      g(d({ email_state: 'unsubscribed', cyy_sms_reminders_opt_in: true }, { smsService: 'service_revoked' })) === '',
      g(d({ email_state: 'unsubscribed', cyy_sms_reminders_opt_in: false })) === '',
      g(d({ email_state: 'unsubscribed', cyy_sms_reminders_opt_in: true }, { phoneMatches: false })) === '',
      g(d({}, { suppressedEmail: true })) === '',
      g(d({}, { emailMarketing: 'marketing_granted' })) === '',
      g(d({ cyy_sms_reminders_opt_in: true }, { doNotContact: true })) === '',
      g(d({ email_state: 'unsubscribed', cyy_sms_reminders_opt_in: true }, { smsService: 'marketing_grant_covers_service' })) === '',
    ]
    check('A_CONSENT', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }

  // ── C_HOOK_AD ──
  {
    const h = C.hookFromAdName
    const cases = [h('NP_Live_H3_cold_video') === 'hook:H3', h('np_live_h0_x') === 'hook:H0', h('NP_Live_W1_retarget_img') === 'hook:W1',
      h('NP_Live_H3') === 'hook:H3', h('NP_Live_H7_x') === 'hook:organic', h(null) === 'hook:organic', h('Other ad') === 'hook:organic',
      eq(C.adTags({ ad_name: 'NP_Live_W1_x' }), ['hook:W1', 'warm:W1']), eq(C.adTags({ ad_name: 'NP_Live_H2_x', adset_name: 'CYY_W1_retarget' }), ['hook:H2', 'warm:W1']),
      eq(C.adTags({ ad_name: 'NP_Live_H2_x', is_organic: true }), ['hook:organic']), eq(C.adTags({ ad_name: 'NP_Live_H2_x', adset_name: 'cold' }), ['hook:H2'])]
    check('C_HOOK_AD', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }

  // ── C_ATTENDED and C_STAYED ── (drawing 12:50 ET = 17:50Z; report at 18:30Z)
  const DRAW = '2026-12-15T17:50:00Z', END = '2026-12-15T18:30:00Z'
  const j = (a, b) => ({ email: 'z@x.com', join_time: `2026-12-15T${a}:00Z`, leave_time: b ? `2026-12-15T${b}:00Z` : null })
  {
    const at = (rs) => C.attendance(rs, DRAW, END)
    const cases = [at([j('17:00', '17:04'), j('17:10', '17:16')]).attended === true, at([j('17:00', '17:10')]).attended === true,
      at([{ ...j('17:00', null), leave_time: '2026-12-15T17:09:54Z' }]).attended === false, at([j('18:00', null)]).attended === true,
      Math.round(at([j('17:00', '17:04'), j('17:10', '17:16')]).minutes) === 10]
    check('C_ATTENDED', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }
  {
    const st = (rs) => C.attendance(rs, DRAW, END).stayed_to_end
    const cases = [st([j('17:00', '17:49')]) === false, st([j('17:00', '17:50')]) === true, st([j('17:00', null)]) === true,
      st([j('17:55', '18:00')]) === true, st([j('17:00', '17:30'), j('17:40', '17:45')]) === false]
    check('C_STAYED', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }

  // ── K_MAPPING ──
  {
    const csv = '﻿Email,First Name,Last Name,CYY_Q1,cyy q1 slug,cyy_q2,CYY Q2 Slug,cyy_mobile_phone,cyy_sms_reminders_opt_in,cyy_utm_content,cyy_registered_at,cyy_signup_page,Klaviyo ID,Email Marketing Consent,Favorite Color\r\n'
      + 'Jane@Example.com,Jane,"Doe, Jr",Trusting my own decisions,trusting_my_own_decisions,Ready now,ready_now,(828) 555-0199,TRUE,NP_Live_H3_cold_video,2026-12-03T14:05:00-05:00,https://chooseyouryear.neuroprogeny.com/,01ABC,SUBSCRIBED,blue\r\n'
      + 'test,,,,,,,,,,,,,,\r\n'
      + 'sam@example.com,Sam,,,,,,,no,,,,,NEVER_SUBSCRIBED,\n'
    const r = K.readRows(csv)
    const a = r.rows[0] && r.rows[0].row, b = r.rows[1] && r.rows[1].row
    const none = K.readRows('Name,Phone\nx,1\n')
    // the REAL export's columns (Klaviyo export screen, Dec 3 2026): standard columns, then only the cyy_ properties present
    const std = ['Organization', 'Locale', 'Title', 'Phone Number', 'WhatsApp BSUID', 'WhatsApp Username', 'WhatsApp Display Name', 'WhatsApp Country Code',
      'Address', 'Address 2', 'City', 'State / Region', 'Country', 'Zip Code', 'Latitude', 'Longitude']
    const cyy = ['cyy_q1', 'cyy_q1_slug', 'cyy_q2', 'cyy_q2_slug', 'cyy_registered_at', 'cyy_signup_page', 'cyy_sms_reminders_opt_in', 'cyy_utm_campaign', 'cyy_utm_source']
    const line = (e, id, fn, ln, phone, q, sms) => [e, id, fn, ln, ...std.map((h) => (h === 'Phone Number' ? phone : '')),
      ...q, '2026-12-02T15:33:55.942Z', 'https://chooseyouryear.neuroprogeny.com/', sms, 'cyy_dec15', 'facebook'].join(',')
    const real = K.readRows([['Email', 'Klaviyo ID', 'First Name', 'Last Name', ...std, ...cyy].join(','),
      line('ann@example.com', '01KX1', 'Ann', 'Lee', '', ['Focus and follow-through', 'focus_and_follow_through', 'Ready now', 'ready_now'], 'True'),
      line('bob@example.com', '01KX2', 'Bob', 'Ng', '+1 828 555 0142', ['', '', '', ''], 'False')].join('\n') + '\n')
    const ra = real.rows[0], rb = real.rows[1]
    const rp = ra && K.planRow(ra, ORG, facts({ consent: { ...noConsent, phoneMatches: false } }), NOW)  // no phone: planImport finds no match
    const realOk = real.rows.length === 2 && real.headers.unrecognised.length === 0 && real.headers.ignored.length === 15 && !real.hasEmailStateColumn
      && ['cyy_mobile_phone', 'cyy_utm_medium', 'cyy_utm_content', 'cyy_utm_term', 'cyy_referrer'].every((f) => real.headers.missingExpected.includes(f))
      && real.headers.missingRequired.length === 0 && ra.row.cyy_sms_reminders_opt_in === true && rb.row.cyy_sms_reminders_opt_in === false
      && ra.row.email_state === null && ra.row.profile_id === '01KX1' && ra.phone === null && rb.phone === '+18285550142'
      && K.isoOrNull(ra.row.cyy_registered_at) === '2026-12-02T15:33:55.942Z' && rp.attribution.first_touch_at === '2026-12-02T15:33:55.942Z'
      && rp.leadEvent.at === '2026-12-02T15:33:55.942Z' && rp.hook === 'organic' && rp.attribution.q1 === 'focus-and-follow-through'
      && eq(rp.consent.map((g) => g.channel), ['email']) && K.parseBool('True') === true && K.parseBool('False') === false
    check('K_MAPPING', realOk && r.rows.length === 2 && a.email === 'jane@example.com' && a.last_name === 'Doe, Jr' && a.cyy_q1_slug === 'trusting_my_own_decisions'
      && a.cyy_q2_slug === 'ready_now' && r.rows[0].phone === '+18285550199' && a.cyy_sms_reminders_opt_in === true && a.profile_id === '01ABC'
      && a.email_state === 'subscribed' && b.cyy_sms_reminders_opt_in === false && b.email_state === 'never_subscribed'
      && eq(r.skipped, [{ line: 3, reason: 'no_email' }]) && eq(r.headers.unrecognised, ['Favorite Color'])
      && r.headers.missingExpected.includes('cyy_utm_source') && !r.headers.missingExpected.includes('cyy_q1_slug') && r.hasEmailStateColumn
      && eq(none.headers.missingRequired, ['email']) && none.rows.length === 0,
    { realOk, rows: r.rows.length, unrecognised: r.headers.unrecognised, missing: r.headers.missingExpected, skipped: r.skipped,
      real: { rows: real.rows.length, unrecognised: real.headers.unrecognised, ignored: real.headers.ignored.length } })
  }

  // ── K_TEST_PROFILE ──
  {
    const csv = 'Email,cyy_utm_source\nt1@example.com,test\nt2@example.com, TEST \nt3@example.com,Test\nr1@example.com,testing\nr2@example.com,facebook\nr3@example.com,\n'
    const r = K.readRows(csv)
    const sum = K.summarise(r, r.rows.map((p) => K.planRow(p, ORG, facts(), NOW)))
    check('K_TEST_PROFILE', eq(r.rows.map((x) => x.row.email), ['r1@example.com', 'r2@example.com', 'r3@example.com'])
      && eq(r.skipped, [{ line: 2, reason: 'test_profile' }, { line: 3, reason: 'test_profile' }, { line: 4, reason: 'test_profile' }])
      && sum.skipped.test_profile === 3 && sum.newContacts === 3 && sum.rowsRead === 6,
    { rows: r.rows.map((x) => x.line), skipped: r.skipped })
  }

  // ── K_SHOWN_TEXT ──
  {
    const EMAIL = 'Email me my join link, reminders and the replay.'
    const SMS = 'Text me reminders about this session. Message and data rates may apply. Reply STOP to opt out.'
    const row = { email: 'n@example.com', email_state: null, cyy_sms_reminders_opt_in: true, cyy_registered_at: '2026-12-02T15:33:55.942Z' }
    const e = K.consentArgs({ channel: 'email', kind: C.EMAIL_CONSENT_KIND }, 'X', 7, row, null)
    const sm = K.consentArgs({ channel: 'sms', kind: C.SMS_CONSENT_KIND }, 'X', 7, row, null)
    const ev = e.p_evidence
    const args = e.p_source === 'page:chooseyouryear.neuroprogeny.com' && e.p_text_shown === EMAIL && sm.p_text_shown === SMS && sm.p_source === e.p_source
      && e.p_kind === 'marketing' && sm.p_kind === 'service' && ev.list_id === 'Ry8nWX' && ev.custom_source === 'Choose Your Year landing page'
      && ev.page_url === 'https://chooseyouryear.neuroprogeny.com' && ev.line === 7 && ev.box === 'email_consent' && sm.p_evidence.box === 'sms_consent'
      && ev.under_button === 'Free. We never sell your information.' && ev.privacy_url === 'https://neuroprogeny.com/privacy-policy'
    // a recorded run: every record_consent call carries the page source and the text of its own channel's box
    const db = H.stubDb({})
    const p1 = K.planRow(parsed(row, 2, '+18285550123'), ORG, facts(), NOW)
    await K.writeImport(db, ORG, { problem: null, blockedBy: [], registeredStageId: 'S-REG', read: { rows: [parsed(row, 2, '+18285550123')] }, plans: [p1] }, null)
    const calls = db.calls.filter((c) => c.rpc === 'record_consent').map((c) => c.args)
    const recorded = calls.length === 2 && calls.every((a) => a.p_source === 'page:chooseyouryear.neuroprogeny.com' && a.p_text_shown === (a.p_channel === 'sms' ? SMS : EMAIL))
    check('K_SHOWN_TEXT', args && recorded, { args, recorded: calls.map((a) => `${a.p_channel}:${a.p_kind}:${String(a.p_text_shown).slice(0, 12)}`) })
  }

  // ── K_HOOK_UTM ──
  {
    const u = C.hookFromUtm
    const cases = [u('NP_Live_H3_cold') === 'H3', u('h5') === 'H5', u('W1') === 'W1', u('NP_Live_W1_x') === 'W1', u('') === 'organic', u(null) === 'organic',
      u('H7') === 'organic', u('spring_sale') === 'organic', eq(C.hookTags('W1'), ['hook:W1', 'warm:W1']), eq(C.hookTags('H2'), ['hook:H2']), eq(C.hookTags('organic'), ['hook:organic'])]
    check('K_HOOK_UTM', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }

  // ── K_NO_ENROLL ──
  {
    const strip = (s) => s.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')
    const srcs = ['src/lib/ads/klaviyo-import.ts', 'src/app/api/intake/klaviyo/route.ts'].map((f) => strip(fs.readFileSync(path.join(H.ROOT, f), 'utf8')))
    const code = srcs.join('\n')
    const zcode = ['src/lib/ads/zoom-import.ts', 'src/app/api/intake/zoom/route.ts'].map((f) => strip(fs.readFileSync(path.join(H.ROOT, f), 'utf8'))).join('\n')
    const banned = ['route_and_enroll', "'enroll'", 'raise_entry_event', 'claim_send', 'gate_check', 'campaign_enrollments', 'sequence_enrollments',
      'entry_events', 'hub_lead_alerts', 'form_submissions', 'lead_device_submissions', 'fetch(', 'process_entry_events', 'import-events']
    const hits = banned.filter((b) => code.includes(b) || zcode.includes(b))
    const zConsent = ['record_consent', 'consent_events'].filter((b) => zcode.includes(b))
    const zRpcs = Array.from(zcode.matchAll(/\.rpc\('([a-z_]+)'/g)).map((m) => m[1])
    const zWrites = Array.from(zcode.matchAll(/from\('([a-z_]+)'\)\.(insert|update|upsert|delete)/g)).map((m) => m[1]).filter((t) => !Z.ZOOM_WRITE_TABLES.includes(t))
    const rpcs = Array.from(code.matchAll(/\.rpc\('([a-z_]+)'/g)).map((m) => m[1]).filter((n) => !['record_consent', 'consent_state'].includes(n))
    const writes = Array.from(code.matchAll(/from\('([a-z_]+)'\)\.(insert|update|upsert|delete)/g)).map((m) => m[1]).filter((t) => !K.WRITE_TABLES.includes(t))
    // recorded run: a new contact and a matched one, through the real writeImport
    const db = H.stubDb({ contacts: [{ id: 'E', tags: [] }] })
    const p1 = K.planRow(parsed({ email: 'n@x.com', cyy_sms_reminders_opt_in: true }, 2, '+18285550123'), ORG, facts(), NOW)
    const p2 = K.planRow(parsed({ email: 'e@x.com' }, 3), ORG, facts({ contact: { id: 'E', email: 'e@x.com', phone: null, tags: [], created_at: '2020-01-01T00:00:00Z' } }), NOW)
    await K.writeImport(db, ORG, { problem: null, blockedBy: [], registeredStageId: 'S-REG',
      read: { rows: [parsed({ email: 'n@x.com', cyy_sms_reminders_opt_in: true }, 2, '+18285550123'), parsed({ email: 'e@x.com' }, 3)] }, plans: [p1, p2] }, null)
    const wroteTables = Array.from(new Set(db.calls.filter((c) => c.table && c.ops.some((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))).map((c) => c.table)))
    const calledRpcs = Array.from(new Set(db.calls.filter((c) => c.rpc).map((c) => c.rpc)))
    const stages = ['s-reg', 's-con']
    const route = K.listeningRoutes(['tag:choose-your-year-dec-15', 'form:webinar'], ['Choose Your Year Dec 15', 'hook:H3'], stages)
    const stageRoute = K.listeningRoutes(['stage:s-con'], ['x'], stages)
    const none = K.listeningRoutes(['form:webinar', 'tag:other'], ['Choose Your Year Dec 15'], stages)
    let refused = false
    try { await K.writeImport(H.stubDb(), ORG, { problem: null, blockedBy: ['tag:x'], registeredStageId: 'S', read: { rows: [] }, plans: [] }, null) } catch { refused = true }
    // the Zoom imports: recorded runs through the real writers, and both refuse while a route listens
    const zdb = H.stubDb(CYY_DB)
    const rp = Z.planRegistrant(REG, 0, ORG, rfacts(), MEET, NOW)
    await Z.writeRegistrantSync(zdb, { problem: null, blockedBy: [], registeredStageId: 'S-REG', plans: [rp] })
    const ap = Z.planAttendee({ contactId: 'E', matchedBy: 'email', rows: [pj('17:00', '18:00')] }, { stored: null, tags: [], card: null }, SET)
    await Z.writeParticipantImport(zdb, ORG, { problem: null, blockedBy: [], plans: [ap] })
    const zTables = Array.from(new Set(zdb.calls.filter((c) => c.table && c.ops.some((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))).map((c) => c.table)))
    const zCalled = Array.from(new Set(zdb.calls.filter((c) => c.rpc).map((c) => c.rpc)))
    let zRefused = 0
    try { await Z.writeRegistrantSync(H.stubDb(), { problem: null, blockedBy: ['tag:x'], registeredStageId: 'S', plans: [] }) } catch { zRefused++ }
    try { await Z.writeParticipantImport(H.stubDb(), ORG, { problem: null, blockedBy: ['stage:x'], plans: [] }) } catch { zRefused++ }
    const zRoute = K.listeningRoutes(['tag:giveaway-eligible', 'tag:hook-organic', 'stage:s-att'], [C.TAGS.giveawayEligible], ['s-att', 's-stay'])
    check('K_NO_ENROLL', !hits.length && !rpcs.length && !writes.length && wroteTables.every((t) => K.WRITE_TABLES.includes(t))
      && calledRpcs.every((r) => K.WRITE_RPCS.includes(r)) && calledRpcs.includes('record_consent')
      && eq(route, ['tag:choose-your-year-dec-15']) && eq(stageRoute, ['stage:s-con']) && none.length === 0 && refused
      && !zConsent.length && zRpcs.every((r) => Z.ZOOM_WRITE_RPCS.includes(r)) && !zWrites.length
      && zTables.every((t) => Z.ZOOM_WRITE_TABLES.includes(t)) && zTables.includes('ad_events') && zTables.includes('contacts')
      && zCalled.every((r) => Z.ZOOM_WRITE_RPCS.includes(r)) && zCalled.includes('hub_pipeline_place') && zRefused === 2
      && eq(zRoute, ['stage:s-att', 'tag:giveaway-eligible']),
    { hits, rpcs, writes, wroteTables, calledRpcs, route, stageRoute, refused, zConsent, zRpcs, zWrites, zTables, zCalled, zRefused, zRoute })
  }

  // ── K_GIVEAWAY ──
  {
    const g = C.giveawayEligible
    check('K_GIVEAWAY', g({ attended: true, stayed_to_end: true }) === true && g({ attended: true, stayed_to_end: false }) === false
      && g({ attended: false, stayed_to_end: true }) === false && g({ attended: false, stayed_to_end: false }) === false)
  }

  // ── Z_ENV ──
  {
    const P = C.supabaseProjectOf
    const proj = [P('https://cpasntagxhxitavivwlb.supabase.co').kind === 'nonprod', P('https://htfrfaxlcuyawtlztxxm.supabase.co/').kind === 'production',
      P('https://abcdefghijklmnop.supabase.co').kind === 'unknown', P('https://abcdefghijklmnop.supabase.co').ref === 'abcdefghijklmnop',
      P('').kind === 'unknown', P(undefined).kind === 'unknown', P('https://htfrfaxlcuyawtlztxxm.example.com').kind === 'unknown']
    const g = (k, w) => C.writeGate({ kind: k, ref: 'r' }, w).ok
    const gate = [g('nonprod', undefined) === true, g('production', undefined) === false, g('production', 'production') === false,
      g('production', ' PRODUCTION') === false, g('production', 'PRODUCTION') === true, g('unknown', 'PRODUCTION') === false]
    const order = (file, writers) => { const src = fs.readFileSync(path.join(H.ROOT, file), 'utf8'); const at = src.indexOf('writeGate('); return at > 0 && writers.every((w) => src.indexOf(`${w}(`) > at) }
    const routes = [order('src/app/api/intake/klaviyo/route.ts', ['writeImport']), order('src/app/api/intake/zoom/route.ts', ['writeRegistrantSync', 'writeParticipantImport'])]
    check('Z_ENV', proj.every(Boolean) && gate.every(Boolean) && routes.every(Boolean),
      { proj: proj.map((x) => (x ? 1 : 0)).join(''), gate: gate.map((x) => (x ? 1 : 0)).join(''), routes })
  }

  // ── Z_DIRECT ──
  {
    const E = { id: 'E', email: 'zed@x.com', phone: null, tags: ['sensorium'], created_at: '2020-01-01T00:00:00Z' }
    const fillOne = Z.planRegistrant(REG, 0, ORG, rfacts({ contact: E, attribution: { zoom_registrant_id: null, zoom_join_url: 'https://kept' } }), MEET, NOW)
    const full = Z.planRegistrant(REG, 0, ORG, rfacts({ contact: E, attribution: { zoom_registrant_id: 'OTHER', zoom_join_url: 'https://kept' } }), MEET, NOW)
    const noAttr = Z.planRegistrant(REG, 0, ORG, rfacts({ contact: E }), MEET, NOW)
    const fresh = Z.planRegistrant(REG, 0, ORG, rfacts(), MEET, NOW)
    const db = H.stubDb({})
    await Z.writeRegistrantSync(db, { problem: null, blockedBy: [], registeredStageId: 'S0', plans: [{ ...fillOne, leadEvent: null, place: false }] })
    const upd = db.calls.find((c) => c.table === 'contact_attribution' && c.ops.some((o) => o[0] === 'update'))
    const updOk = !!upd && eq(upd.ops.find((o) => o[0] === 'update')[1][0], { zoom_registrant_id: 'RG1' }) && upd.ops.some((o) => o[0] === 'is' && o[1][0] === 'zoom_registrant_id' && o[1][1] === null)
    const cases = [
      fillOne.attribution === null && eq(fillOne.fill, { zoom_registrant_id: 'RG1' }) && eq(fillOne.tagsToAdd, ['Choose Your Year Dec 15']),
      full.fill === null && full.attribution === null && full.create === null,
      !!noAttr.attribution && noAttr.attribution.source === 'zoom_direct' && noAttr.attribution.platform === null && noAttr.attribution.first_touch_at === '2026-12-04T15:00:00.000Z'
        && noAttr.attribution.zoom_registrant_id === 'RG1' && noAttr.attribution.zoom_join_url === REG.join_url && noAttr.tagsToAdd.includes('hook:organic') && noAttr.create === null,
      !!fresh.create && fresh.create.source === 'import_zoom_cyy' && fresh.create.acquisition_source === 'zoom_direct' && fresh.create.email === 'zed@x.com'
        && eq(fresh.create.tags, ['Choose Your Year Dec 15', 'hook:organic']) && !!fresh.attribution && fresh.attribution.zoom_registrant_id === 'RG1',
      updOk,
    ]
    check('Z_DIRECT', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }

  // ── Z_ONE_LEAD ──
  {
    const E = { id: 'E', email: 'zed@x.com', phone: null, tags: [], created_at: '2020-01-01T00:00:00Z' }
    const had = Z.planRegistrant(REG, 0, ORG, rfacts({ contact: E, attribution: { zoom_registrant_id: 'RG1', zoom_join_url: 'u' }, anyLead: true }), MEET, NOW)
    const none = Z.planRegistrant(REG, 0, ORG, rfacts({ contact: E, attribution: { zoom_registrant_id: 'RG1', zoom_join_url: 'u' } }), MEET, NOW)
    const fresh = Z.planRegistrant(REG, 0, ORG, rfacts(), MEET, NOW)
    check('Z_ONE_LEAD', had.leadEvent === null && !!none.leadEvent && none.leadEvent.event === 'lead' && none.leadEvent.source === 'zoom_direct'
      && none.leadEvent.external_id === 'zoom:RG1' && none.leadEvent.at === '2026-12-04T15:00:00.000Z' && !!fresh.leadEvent,
    { had: had.leadEvent, none: none.leadEvent && none.leadEvent.external_id })
  }

  // ── Z_MATCH ──
  {
    const T = 'Choose Your Year Dec 15'
    const cs = [
      { id: 'A', email: 'ann@x.com', phone: null, tags: [T], first_name: 'Ann', last_name: 'Lee', created_at: '2020-01-01T00:00:00Z' },
      { id: 'B', email: 'bo@x.com', phone: null, tags: [T], first_name: 'Sam', last_name: 'Park', created_at: '2020-01-02T00:00:00Z' },
      { id: 'C', email: 'cy@x.com', phone: null, tags: [T], first_name: 'Sam', last_name: 'Park', created_at: '2020-01-03T00:00:00Z' },
      { id: 'D', email: 'di@x.com', phone: null, tags: ['other'], first_name: 'Dee', last_name: 'Fox', created_at: '2020-01-04T00:00:00Z' },
      { id: 'F', email: 'fi@x.com', phone: null, tags: [T], first_name: 'Fi', last_name: 'Moss', created_at: '2020-01-05T00:00:00Z' },
    ]
    const ix = { people: K.buildIndex(cs), byRegistrant: new Map([['R-F', 'F']]), byName: Z.nameIndex(cs) }
    const m = (r) => { const x = Z.matchParticipant({ email: null, registrant_id: null, name: null, ...r }, ix); return `${x.contactId}/${x.by}` }
    const cases = [m({ email: 'ANN@x.com' }) === 'A/email', m({ email: 'nobody@x.com', registrant_id: 'R-F' }) === 'F/registrant',
      m({ name: '  ann   LEE ' }) === 'A/name', m({ name: 'Sam Park' }) === 'null/null', m({ name: 'Dee Fox' }) === 'null/null',
      m({ name: "Annie's iPad (Ann Lee)" }) === 'A/name', m({ name: 'Stranger' }) === 'null/null', m({}) === 'null/null']
    const g = Z.groupParticipants([pj('17:00', '17:30', { email: null, name: 'Sam Park', line: 5 }), pj('17:00', '17:20', { email: 'ann@x.com', line: 6 }),
      pj('17:25', '17:45', { email: null, name: 'Ann Lee', line: 7 })], ix, SET.end)
    const grouped = g.people.length === 1 && g.people[0].contactId === 'A' && g.people[0].rows.length === 2 && g.people[0].matchedBy === 'email'
      && g.unmatched.length === 1 && g.unmatched[0].name === 'Sam Park' && eq(g.unmatched[0].lines, [5]) && g.unmatched[0].minutes === 30
    check('Z_MATCH', cases.every(Boolean) && grouped, { cases: cases.map((x) => (x ? 1 : 0)).join(''), people: g.people.length, unmatched: g.unmatched.length })
  }

  // ── Z_REPORT_END ──
  {
    const rows = [pj('17:00', null, { line: 2 }), pj('17:05', '18:20', { email: 'b@x.com', line: 3 }), pj('17:10', '18:31', { email: 'c@x.com', line: 4 })]
    const e = Z.reportEnd(rows)
    const p = Z.planAttendee({ contactId: 'E', matchedBy: 'email', rows: [rows[0]] }, { stored: null, tags: [], card: null }, { ...SET, end: e.end })
    const noLeave = Z.reportEnd([pj('17:00', null), pj('17:40', null)])
    check('Z_REPORT_END', e.end === '2026-12-15T18:31:00.000Z' && e.noLeaveTimes === false && p.minutes === 91 && p.insert.metadata.minutes === 91
      && noLeave.end === '2026-12-15T17:40:00.000Z' && noLeave.noLeaveTimes === true, { end: e.end, minutes: p.minutes })
  }

  // ── Z_UPGRADE ──
  {
    const person = (rows) => ({ contactId: 'E', matchedBy: 'email', rows })
    const st = (minutes, stayed) => ({ id: 'AE1', metadata: { minutes, stayed_to_end: stayed, matched_by: 'email', meeting_id: MEET } })
    const G = 'giveaway_eligible'
    const shorter = Z.planAttendee(person([pj('17:00', '17:30')]), { stored: st(50, true), tags: [G], card: 'Stayed to End' }, SET)
    const mixed = Z.planAttendee(person([pj('17:40', '17:55')]), { stored: st(20, false), tags: [], card: 'Attended' }, SET)
    const same = Z.planAttendee(person([pj('17:00', '17:40')]), { stored: st(40, false), tags: [G], card: 'Attended' }, SET)
    const brief = Z.planAttendee(person([pj('17:00', '17:05')]), { stored: null, tags: [], card: 'Registered' }, SET)
    const booked = Z.planAttendee(person([pj('17:00', '18:00')]), { stored: null, tags: [], card: 'Discovery Booked' }, SET)
    const nocard = Z.planAttendee(person([pj('17:00', '18:00')]), { stored: null, tags: [], card: null }, SET)
    const cases = [
      shorter.upgrade === null && shorter.insert === null && shorter.tagsToAdd.length === 0 && shorter.moves.length === 0 && shorter.minutes === 50 && shorter.stayedToEnd === true,
      !!mixed.upgrade && mixed.upgrade.metadata.minutes === 20 && mixed.upgrade.metadata.stayed_to_end === true && eq(mixed.tagsToAdd, [G]) && eq(mixed.moves, ['Stayed to End']),
      Z.attendeeWritesNothing(same),
      Z.attendeeWritesNothing(brief) && brief.attended === false,
      booked.moves.length === 0 && !!booked.insert && eq(booked.tagsToAdd, [G]),
      eq(nocard.moves, ['Attended', 'Stayed to End']) && nocard.insert.source === 'zoom_participants' && nocard.insert.external_id === `zoom:${MEET}` && nocard.insert.at === '2026-12-15T17:00:00.000Z',
    ]
    check('Z_UPGRADE', cases.every(Boolean), { cases: cases.map((x) => (x ? 1 : 0)).join(''), mixed: mixed.upgrade && mixed.upgrade.metadata })
  }

  // ── K_RERUN ── (the second run of the same file writes nothing)
  {
    const p = parsed({ email: 'r@x.com', email_state: 'subscribed', cyy_sms_reminders_opt_in: true, cyy_utm_content: 'NP_Live_H4_x', cyy_q2_slug: 'just_exploring', profile_id: 'P9' }, 2, '+18285550177')
    const first = K.planRow(p, ORG, facts(), NOW)
    const after = { id: 'R', email: 'r@x.com', phone: '+18285550177', tags: first.create.tags, created_at: NOW }
    const second = K.planRow(p, ORG, facts({ contact: after, hasAttribution: true, card: 'Registered', leadRecorded: true,
      consent: { ...noConsent, emailMarketing: 'marketing_granted', smsService: 'service_granted' } }), NOW)
    const sum = K.summarise({ rows: [p], skipped: [], unrecognisedEmailState: 0 }, [second])
    check('K_RERUN', !K.writesNothing(first) && K.writesNothing(second) && sum.nothingToWrite === 1, { second })
  }

  // ── S_FORWARD ──
  {
    const f = L.forwardMove
    check('S_FORWARD', f(null, 'Registered') === 'add' && f('Registered', 'Registered') === null && f('Attended', 'Contacted') === null
      && f('Contacted', 'Attended') === 'move' && f('Enrolled', 'Not Now') === null && f('Discovery Held', 'Enrolled') === 'move')
  }

  H.report(rows, active, RED_OF, () => fs.rmSync(out, { recursive: true, force: true }))
})()
