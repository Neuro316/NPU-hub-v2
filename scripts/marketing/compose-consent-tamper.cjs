#!/usr/bin/env node
// scripts/marketing/compose-consent-tamper.cjs   (hub-campaigns inbox 025: Compose Email follows the consent ledger)
//
// Runs the real src/lib/email-consent.ts (composeEmailDecision) and src/lib/marketing/opt-out-default.ts
// (recordOptOutDefaultEmail) against a fake ledger. No network, nothing sent. Checks, each written from what it is for
// BEFORE any run, each on its own fixture:
//   C_REVOKED    a contact whose ledger says marketing_revoked is refused
//   C_DNC        a contact with a real do-not-contact is refused, even when the ledger says granted
//   C_TEST       a blocked test record is refused
//   C_NEVER      a contact who never chose (no_marketing_consent) is allowed: Shane's ruling, Dec 16 2026
//   C_FAILCLOSED a ledger read that errors never allows a send
//   O_RECORDS    a new contact who never chose gets ONE email marketing grant on basis opt_out_default, with text shown
//   O_REVOKE_WINS a contact whose ledger already says marketing_revoked gets no grant
//   O_NO_DOUBLE  a contact already marketing_granted gets no second grant
//   O_OPTED_OUT  a source that says the person opted out records no grant
// Tamper selectors (red set declared from the intent of each check; disjoint):
//   revokedok   the refusal of marketing_revoked removed                    {C_REVOKED}
//   nodnc       the do-not-contact refusal removed                           {C_DNC}
//   notest      the test-record refusal removed                              {C_TEST}
//   strict      only marketing_granted is allowed (never-chose refused)      {C_NEVER}
//   failopen    a ledger error no longer refuses                             {C_FAILCLOSED}
//   wrongbasis  the grant is recorded on the express_consent basis           {O_RECORDS}
//   override    the grant is recorded whatever the ledger says               {O_NO_DOUBLE,O_REVOKE_WINS}
//   ignoreoptout the source's opt-out is ignored                             {O_OPTED_OUT}
// TAMPER=1 turns red exactly the sum. The untampered run exits 0.
const fs = require('fs'), path = require('path'), os = require('os')
const ts = require('typescript')
const H = require('../agent/lib/harness.cjs')

const TAMPERS = {
  revokedok: [['lib/email-consent.ts', "if (reason === 'marketing_revoked') return refuse(", "if (false) return refuse("]],
  nodnc: [['lib/email-consent.ts', "if (dnc.data === true) return refuse(", "if (false) return refuse("]],
  notest: [['lib/email-consent.ts', "if (test.data === true) return refuse(", "if (false) return refuse("]],
  strict: [['lib/email-consent.ts', "  return { allowed: true, reason, message: '' }", "  if (reason === 'no_marketing_consent') return refuse('never_chose', 'x')\n  return { allowed: true, reason, message: '' }"]],
  failopen: [['lib/email-consent.ts', "if (test.error || dnc.error || state.error) return refuse(", "if (false) return refuse("]],
  wrongbasis: [['lib/marketing/opt-out-default.ts', "p_basis: OPT_OUT_BASIS,", "p_basis: 'express_consent',"]],
  override: [['lib/marketing/opt-out-default.ts', "if ((st as any)?.reason !== 'no_marketing_consent') return 'has_record'", ""]],
  ignoreoptout: [['lib/marketing/opt-out-default.ts', "if (opts.optedOut) return 'opted_out'", ""]],
}
const RED_OF = {
  revokedok: ['C_REVOKED'], nodnc: ['C_DNC'], notest: ['C_TEST'], strict: ['C_NEVER'], failopen: ['C_FAILCLOSED'],
  wrongbasis: ['O_RECORDS'], override: ['O_NO_DOUBLE', 'O_REVOKE_WINS'], ignoreoptout: ['O_OPTED_OUT'],
}
const active = H.selectors(TAMPERS)
for (const t of active) if (!TAMPERS[t]) { console.error(`unknown selector ${t}`); process.exit(2) }

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-compose-consent-'))
const mods = {}
for (const rel of ['lib/email-consent.ts', 'lib/marketing/opt-out-default.ts']) {
  let src = fs.readFileSync(path.join(H.SRC, rel), 'utf8').replace(/\r\n/g, '\n')
  for (const t of active) for (const [file, from, to] of TAMPERS[t]) {
    if (file !== rel) continue
    if (!src.includes(from)) { console.error(`dead anchor: ${t} in ${file}`); process.exit(2) }
    src = src.split(from).join(to)
  }
  const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
  const dest = path.join(out, rel.replace(/\.ts$/, '.js'))
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, js)
  mods[rel] = require(dest)
}

// a fake database: rpc answers from the fixture, tables answer empty lists unless the fixture says otherwise
function fake(fx) {
  const calls = []
  const q = (rows) => { const b = { select: () => b, eq: () => b, ilike: () => b, is: () => b, limit: () => b, maybeSingle: async () => ({ data: rows[0] ?? null, error: null }), then: (r, j) => Promise.resolve({ data: rows, error: fx.tableError ? { code: 'X' } : null }).then(r, j) }; return b }
  return {
    calls,
    from: (t) => q(t === 'contacts' ? [{ email: fx.email ?? 'a@example.com' }] : t === 'do_not_contact_list' ? (fx.onList ? [{ id: 1 }] : []) : []),
    rpc: async (name, args) => {
      calls.push({ name, args })
      if (fx.dncError && name === 'hub_contact_has_real_dnc') return { data: null, error: { code: 'X' } }
      if (name === 'consent_state') return { data: { reason: fx.reason }, error: null }
      if (name === 'hub_contact_has_real_dnc') return { data: !!fx.dnc, error: null }
      if (name === 'hub_contact_is_blocked_test_record') return { data: !!fx.test, error: null }
      if (name === 'record_consent') return { data: 1, error: null }
      return { data: null, error: null }
    },
  }
}
const E = mods['lib/email-consent.ts'], O = mods['lib/marketing/opt-out-default.ts']
const decide = (fx) => E.composeEmailDecision(fake(fx), 'org', 'c1', fx.email ?? 'a@example.com')
const grants = (db) => db.calls.filter((c) => c.name === 'record_consent')

;(async () => {
  const rows = []
  const row = (id, ok, got) => rows.push({ id, ok: !!ok, got })
  let r
  r = await decide({ reason: 'marketing_revoked' }); row('C_REVOKED', !r.allowed && r.reason === 'marketing_revoked', r)
  r = await decide({ reason: 'marketing_granted', dnc: true }); row('C_DNC', !r.allowed, r)
  r = await decide({ reason: 'marketing_granted', test: true }); row('C_TEST', !r.allowed, r)
  r = await decide({ reason: 'no_marketing_consent' }); row('C_NEVER', r.allowed, r)
  r = await decide({ reason: 'marketing_granted', dncError: true }); row('C_FAILCLOSED', !r.allowed, r)

  let db = fake({ reason: 'no_marketing_consent' })
  let res = await O.recordOptOutDefaultEmail(db, 'c1', 'form:x')
  let g = grants(db)
  row('O_RECORDS', res === 'recorded' && g.length === 1 && g[0].args.p_basis === 'opt_out_default' && g[0].args.p_action === 'granted'
    && g[0].args.p_channel === 'email' && g[0].args.p_kind === 'marketing' && String(g[0].args.p_text_shown).length > 20, { res, g })
  db = fake({ reason: 'marketing_revoked' }); res = await O.recordOptOutDefaultEmail(db, 'c1', 'form:x')
  row('O_REVOKE_WINS', res === 'has_record' && grants(db).length === 0, { res, n: grants(db).length })
  db = fake({ reason: 'marketing_granted' }); res = await O.recordOptOutDefaultEmail(db, 'c1', 'form:x')
  row('O_NO_DOUBLE', res === 'has_record' && grants(db).length === 0, { res, n: grants(db).length })
  db = fake({ reason: 'no_marketing_consent' }); res = await O.recordOptOutDefaultEmail(db, 'c1', 'klaviyo', { optedOut: true })
  row('O_OPTED_OUT', res === 'opted_out' && grants(db).length === 0, { res, n: grants(db).length })

  H.report(rows, active, RED_OF, () => fs.rmSync(out, { recursive: true, force: true }))
})()
