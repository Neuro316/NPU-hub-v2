#!/usr/bin/env node
// scripts/ads/returning-texts-tamper.cjs   (hub-analytics inbox 021 item 1: returning sign-ups and the Dec 30 texts)
//
// Runs the real decideConsent and writeImport (src/lib/ads/klaviyo-import.ts). Cameron, Dec 26: standing text consent
// from Dec 15 counts for Dec 30 texts. Checks, declared from intent before any run:
//   R_ENROLL      a returning contact who holds SMS marketing consent and ticks the box again is enrolled in the text
//                 campaign, though no new grant is written
//   R_NODUP       that returning contact gets no second SMS consent grant: the decision has none (it says already granted)
//   R_REVOKED     a contact whose SMS consent was revoked is not flagged for enrollment and gets no grant
//   R_SUPPRESSED  a contact whose number is suppressed is not enrolled
//   R_DNC         a do-not-contact contact is not enrolled
//   R_PHONE       a row whose phone differs from the contact's is not enrolled
//
//   enroll-skipped    writeImport never enrolls on standing consent                  {R_ENROLL}
//   second-grant      the existing-consent branch also writes a grant                 {R_NODUP}
//   revoked-ignored   a revocation does not stop the enrollment                       {R_REVOKED}
//   suppressed-ignored a suppression does not stop the enrollment                     {R_SUPPRESSED}
//   dnc-ignored       do-not-contact does not stop the enrollment                     {R_DNC}
//   phone-ignored     a different phone does not stop the enrollment                  {R_PHONE}
// TAMPER=1 reddens the sum (6).
const H = require('../agent/lib/harness.cjs')
const fs = require('fs'), path = require('path'), ts = require('typescript')

const KI = 'lib/ads/klaviyo-import.ts'
const TAMPERS = {
  'enroll-skipped': [[KI, 'if (p.smsEnrollExisting && (await', 'if (false && (await']],
  'second-grant': [[KI, "enrollExisting = w.version.sms_kind === 'marketing'", "enrollExisting = w.version.sms_kind === 'marketing'; grants.push(grant('sms', w.version.sms_kind))"]],
  'revoked-ignored': [[KI, "else if (revoked(f.smsMarketing) || revoked(f.smsService)) skipped.push('sms:opted_out')", "else if (false) skipped.push('sms:opted_out')"]],
  'suppressed-ignored': [[KI, "else if (f.suppressedSms) skipped.push('sms:suppressed')", "else if (false) skipped.push('sms:suppressed')"]],
  'dnc-ignored': [[KI, "else if (f.doNotContact) skipped.push('sms:do_not_contact')", "else if (false) skipped.push('sms:do_not_contact')"]],
  'phone-ignored': [[KI, "else if (!f.phoneMatches) skipped.push('sms:phone_differs')", "else if (false) skipped.push('sms:phone_differs')"]],
}
const RED_OF = { 'enroll-skipped': ['R_ENROLL'], 'second-grant': ['R_NODUP'], 'revoked-ignored': ['R_REVOKED'], 'suppressed-ignored': ['R_SUPPRESSED'], 'dnc-ignored': ['R_DNC'], 'phone-ignored': ['R_PHONE'] }
const active = H.selectors(TAMPERS)
const out = H.compile({}, [], 'hub-returning') // the tampered file is compiled below, not by the shared compiler
for (const rel of ['lib/ads/contract.ts', 'lib/ads/registrations.ts', 'lib/ads/klaviyo-import.ts', 'lib/ads/workbook.ts', 'lib/ads/cyy-sms-enroll.ts', 'lib/campaigns/active.ts', 'lib/campaigns/attribute.ts']) {
  let src = fs.readFileSync(path.join(H.SRC, rel), 'utf8').replace(/\r\n/g, '\n')
  if (rel === KI) for (const t of active) for (const [, from, to] of TAMPERS[t]) { if (!src.includes(from)) { console.error(`dead anchor: ${t}`); process.exit(2) } src = src.split(from).join(to) }
  const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText
  fs.mkdirSync(path.dirname(path.join(out, rel)), { recursive: true })
  fs.writeFileSync(path.join(out, rel.replace(/\.ts$/, '.js')), js)
}
const load = H.install(out)
const K = load(KI)

const ORG = '00000000-0000-0000-0000-000000000001', CAMP = '33333333-3333-4333-8333-333333333333'
const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })
const ROW = { email: 'p@example.com', cyy_sms_reminders_opt_in: true, cyy_registered_at: '2026-12-27T15:00:00.000Z' }
const facts = (o) => ({ emailMarketing: 'marketing_granted', smsMarketing: 'marketing_granted', smsService: null, suppressedEmail: false, suppressedSms: false, doNotContact: false, phoneMatches: true, ...o })

async function run(o) {
  const c = K.decideConsent(ROW, facts(o))
  const db = H.stubDb({
    org_settings: [{ org_id: ORG, setting_key: 'hub_cyy', setting_value: { sms_campaign_id: CAMP, test_emails: [] } }],
    funnel_campaigns: [{ id: CAMP, org_id: ORG, status: 'active', live_enabled: true }],
    contacts: [{ id: 'C1', email: 'p@example.com', tags: [] }],
  }, { rpc: (name) => (name === 'enroll' ? { data: { enrolled: true }, error: null } : undefined) })
  const plan = { problem: null, blockedBy: [], registeredStageId: 'S1', read: { rows: [{ line: 2, row: ROW }], skipped: [] },
    plans: [{ line: 2, match: 'matched', contactId: 'C1', create: null, attribution: null, tagsToAdd: [], tagsWritten: [], consent: [], // the plan's own grants are not under test here: the decision's are (R_NODUP)
      consentSkipped: c.skipped, smsEnrollExisting: c.enrollExisting, leadEvent: null, leadFill: null, place: false }] }
  const res = await K.writeImport(db, ORG, plan, null)
  const rpcs = db.calls.filter((x) => x.rpc).map((x) => x.rpc)
  return { c, res, enrolls: rpcs.filter((n) => n === 'enroll').length, grants: rpcs.filter((n) => n === 'record_consent').length }
}

;(async () => {
  const ok = await run({})
  check('R_ENROLL', ok.enrolls === 1 && ok.res.smsEnrolled === 1, { enrolls: ok.enrolls, smsEnrolled: ok.res.smsEnrolled, skipped: ok.c.skipped })
  check('R_NODUP', ok.c.grants.filter((g) => g.channel === 'sms').length === 0 && ok.c.skipped.includes('sms:already_granted') && ok.grants === 0, { grants: ok.c.grants.length, skipped: ok.c.skipped, recorded: ok.grants })
  // the blocked cases are decided in decideConsent: it must neither flag an enrollment nor write a grant
  const none = (id, o) => {
    const c = K.decideConsent(ROW, facts(o))
    check(id, !c.enrollExisting && c.grants.filter((g) => g.channel === 'sms').length === 0, { enrollExisting: c.enrollExisting, grants: c.grants.length, skipped: c.skipped })
  }
  none('R_REVOKED', { smsMarketing: 'marketing_revoked' })
  none('R_SUPPRESSED', { suppressedSms: true })
  none('R_DNC', { doNotContact: true })
  none('R_PHONE', { phoneMatches: false })
  H.report(rows, active, RED_OF, () => fs.rmSync(out, { recursive: true, force: true }))
})()
