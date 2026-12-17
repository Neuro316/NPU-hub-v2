#!/usr/bin/env node
// scripts/marketing/country-consent-tamper.cjs   (hub-campaigns inbox 031: non-US contacts must opt in to marketing email)
//
// Runs the real src/lib/marketing/contact-country.ts, opt-out-default.ts and email-consent.ts against a fake ledger. No
// network, nothing sent. Each check is written from what it is for BEFORE any run, each on its own fixture:
//   K_US_GRANT     a US contact (Texas, a US phone) who never chose gets the one opt_out_default grant
//   K_NONUS_NOGRANT a contact outside the US (Ontario, a Canadian phone) gets no grant
//   K_REFUSE       Compose refuses a non-US contact who never chose, with the ruled message
//   K_OPTED_IN     Compose allows a non-US contact whose grant is an express opt-in
//   K_STALE        Compose refuses a non-US contact whose only grant is an opt_out_default one
//   K_US_ALLOWED   Compose still allows a US contact who never chose (the Dec 16 ruling)
//   K_CONFLICT     evidence of non-US wins over evidence of US (Texas with a +44 phone is non-US)
//   K_CANADA       a +1 phone in a Canadian area code is non-US, though +1 is also the US
//   K_PROVINCE     a province code in the state field (ON) is non-US
//   K_COUNTRY_TEXT a country name in the state field (Germany) is non-US
//   K_PHONE_CC     a phone with a non-+1 country code is non-US
//   K_ZIP_LETTERS  a postcode with letters is non-US
//   K_TIMEZONE     a time zone outside the US is non-US
//   K_TLD          a national email domain (.ca) is non-US
//   K_CALIFORNIA   the state code CA is California, a US state, not Canada
//   K_UNKNOWN_US   a contact with no location signal is treated per the pending ruling (recommendation: as US)
// Tamper selectors (red set declared from the intent of each check; disjoint):
//   grantnonus    the grant is recorded whatever the country                        {K_NONUS_NOGRANT}
//   composeopen   a non-US contact who never chose is allowed                       {K_REFUSE}
//   stalegrant    an opt_out_default grant counts as an opt-in outside the US       {K_STALE}
//   usfirst       US evidence is checked before non-US evidence                     {K_CONFLICT}
//   canarea       Canadian area codes are not recognised                            {K_CANADA}
//   province      province codes are not recognised                                 {K_PROVINCE}
//   countrytext   country names are not recognised                                  {K_COUNTRY_TEXT}
//   phonecc       foreign country codes are not recognised                          {K_PHONE_CC}
//   zipletters    postcodes with letters are not recognised                         {K_ZIP_LETTERS}
//   tzblind       time zones are ignored                                            {K_TIMEZONE}
//   tld           national email domains are ignored                                {K_TLD}
//   nocalifornia  CA is not recognised as a US state                                {K_CALIFORNIA}
//   unknownopt    unknown is treated as non-US (the other answer to the question)   {K_UNKNOWN_US}
// K_US_GRANT, K_US_ALLOWED and K_OPTED_IN have no selector of their own: each can only be turned red by a tamper on the same
// decision the refusal selectors tamper the other way (always refuse against always allow), so those tampers cannot be
// disjoint. They guard against over-refusing and stay in the untampered run; compose-consent-tamper.cjs also holds C_NEVER and O_RECORDS.
// TAMPER=1 turns red exactly the sum. The untampered run exits 0.
const fs = require('fs'), path = require('path'), os = require('os')
const ts = require('typescript')
const H = require('../agent/lib/harness.cjs')

const CC = 'lib/marketing/contact-country.ts', EC = 'lib/email-consent.ts', OD = 'lib/marketing/opt-out-default.ts'
const TAMPERS = {
  grantnonus: [[OD, "if (!usesOptOutRule(classifyCountry(c as CountryInput))) return 'non_us'", ""]],
  composeopen: [[EC, "let optedIn = reason === 'marketing_granted'", "let optedIn = true"]],
  stalegrant: [[EC, "optedIn = String((ev as any)?.basis ?? '') !== 'opt_out_default'", "optedIn = true"]],
  usfirst: [[CC, "  if (non.length) return { country: 'non_us', signals: non }\n  if (us.length) return { country: 'us', signals: us }", "  if (us.length) return { country: 'us', signals: us }\n  if (non.length) return { country: 'non_us', signals: non }"]],
  canarea: [[CC, "if (NANP_NON_US.has(area)) non.push(", "if (false) non.push("]],
  province: [[CC, "(raw === raw.toUpperCase() && CA_PROVINCES.has(up))", "false"]],
  countrytext: [[CC, "if (OTHER_COUNTRY_NAMES.has(low)) non.push(", "if (false) non.push("]],
  phonecc: [[CC, "if (plus && !digits.startsWith('1')) non.push('phone:country_code')", "if (false) non.push('phone:country_code')"]],
  zipletters: [[CC, "else if (/[A-Za-z]/.test(zip)) non.push('zip:letters')", "else if (false) non.push('zip:letters')"]],
  tzblind: [[CC, "if (US_ZONES.test(tz)) us.push('timezone:us'); else non.push(", "if (US_ZONES.test(tz)) us.push('timezone:us'); else if (false) non.push("]],
  tld: [[CC, "if (host && (NATIONAL_TLDS.has(tld2)", "if (false && (NATIONAL_TLDS.has(tld2)"]],
  nocalifornia: [[CC, "const US_STATES = new Set(['AL', 'AK', 'AZ', 'AR', 'CA', ", "const US_STATES = new Set(['AL', 'AK', 'AZ', 'AR', "]],
  unknownopt: [[CC, "export const UNKNOWN_COUNTRY_TREATED_AS_US = true", "export const UNKNOWN_COUNTRY_TREATED_AS_US = false"]],
}
const RED_OF = {
  grantnonus: ['K_NONUS_NOGRANT'], composeopen: ['K_REFUSE'], stalegrant: ['K_STALE'],
  usfirst: ['K_CONFLICT'], canarea: ['K_CANADA'], province: ['K_PROVINCE'], countrytext: ['K_COUNTRY_TEXT'], phonecc: ['K_PHONE_CC'],
  zipletters: ['K_ZIP_LETTERS'], tzblind: ['K_TIMEZONE'], tld: ['K_TLD'], nocalifornia: ['K_CALIFORNIA'], unknownopt: ['K_UNKNOWN_US'],
}
const active = H.selectors(TAMPERS)
for (const t of active) if (!TAMPERS[t]) { console.error(`unknown selector ${t}`); process.exit(2) }

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-country-consent-'))
const mods = {}
const hits = Object.fromEntries(active.map((t) => [t, 0]))
for (const rel of [CC, EC, OD]) {
  let src = fs.readFileSync(path.join(H.SRC, rel), 'utf8').replace(/\r\n/g, '\n')
  for (const t of active) for (const [file, from, to] of TAMPERS[t]) {
    if (file !== rel) continue
    if (!src.includes(from)) { console.error(`dead anchor: ${t} in ${file}`); process.exit(2) }
    src = src.split(from).join(to); hits[t]++
  }
  const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
  const dest = path.join(out, rel.replace(/\.ts$/, '.js'))
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, js)
  mods[rel] = require(dest)
}

// a fake database: the contact row and the ledger answer from the fixture
function fake(fx) {
  const calls = []
  const loc = { email: 'a@example.com', ...(fx.loc || {}) }
  const q = (rows) => { const b = { select: () => b, eq: () => b, ilike: () => b, is: () => b, limit: () => b, maybeSingle: async () => ({ data: rows[0] ?? null, error: null }), then: (r, j) => Promise.resolve({ data: rows, error: null }).then(r, j) }; return b }
  return {
    calls,
    from: (t) => q(t === 'contacts' ? [loc] : t === 'consent_events' ? (fx.basis ? [{ basis: fx.basis }] : []) : []),
    rpc: async (name, args) => {
      calls.push({ name, args })
      if (name === 'consent_state') return { data: { reason: fx.reason, event_id: fx.basis ? 'e1' : null }, error: null }
      if (name === 'hub_contact_has_real_dnc' || name === 'hub_contact_is_blocked_test_record') return { data: false, error: null }
      if (name === 'record_consent') return { data: 1, error: null }
      return { data: null, error: null }
    },
  }
}
const C = mods[CC], E = mods[EC], O = mods[OD]
const TX = { address_state: 'TX', phone: '+12145550100' }
const CA_CONTACT = { address_state: 'Ontario', phone: '+14165550100' }
const decide = (fx) => E.composeEmailDecision(fake(fx), 'org', 'c1', 'a@example.com')
const country = (loc) => C.classifyCountry(loc).country

;(async () => {
  const rows = []
  const row = (id, ok, got) => rows.push({ id, ok: !!ok, got })
  let db = fake({ reason: 'no_marketing_consent', loc: TX }), res = await O.recordOptOutDefaultEmail(db, 'c1', 'form:x')
  row('K_US_GRANT', res === 'recorded' && db.calls.filter((c) => c.name === 'record_consent').length === 1, { res })
  db = fake({ reason: 'no_marketing_consent', loc: CA_CONTACT }); res = await O.recordOptOutDefaultEmail(db, 'c1', 'form:x')
  row('K_NONUS_NOGRANT', res === 'non_us' && db.calls.filter((c) => c.name === 'record_consent').length === 0, { res })

  let r = await decide({ reason: 'no_marketing_consent', loc: CA_CONTACT })
  row('K_REFUSE', !r.allowed && r.reason === 'non_us_no_opt_in'
    && r.message === 'This contact is outside the US and has not opted in to email. The email was not sent.', r)
  r = await decide({ reason: 'marketing_granted', basis: 'express_consent', loc: CA_CONTACT }); row('K_OPTED_IN', r.allowed, r)
  r = await decide({ reason: 'marketing_granted', basis: 'opt_out_default', loc: CA_CONTACT }); row('K_STALE', !r.allowed && r.reason === 'non_us_no_opt_in', r)
  r = await decide({ reason: 'no_marketing_consent', loc: TX }); row('K_US_ALLOWED', r.allowed, r)

  // two non-US signals, so removing any one recognizer leaves the other and only the order of the rules is under test
  row('K_CONFLICT', country({ address_state: 'TX', phone: '+442071234567', address_zip: 'SW1A 1AA' }) === 'non_us', null)
  row('K_CANADA', country({ phone: '+14165550100' }) === 'non_us', null)
  row('K_PROVINCE', country({ address_state: 'ON' }) === 'non_us', null)
  row('K_COUNTRY_TEXT', country({ address_state: 'Germany' }) === 'non_us', null)
  row('K_PHONE_CC', country({ phone: '+442071234567' }) === 'non_us', null)
  row('K_ZIP_LETTERS', country({ address_zip: 'M5V 2T6' }) === 'non_us', null)
  row('K_TIMEZONE', country({ timezone: 'Europe/London' }) === 'non_us', null)
  row('K_TLD', country({ email: 'someone@example.ca' }) === 'non_us', null)
  row('K_CALIFORNIA', country({ address_state: 'CA' }) === 'us', null)
  const u = C.classifyCountry({ email: 'someone@example.com' })
  row('K_UNKNOWN_US', u.country === 'unknown' && C.usesOptOutRule(u) === true, u)

  H.report(rows, active, RED_OF, () => fs.rmSync(out, { recursive: true, force: true }))
})()
