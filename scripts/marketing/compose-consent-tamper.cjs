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
// Send record (src/lib/email-send-log.ts, inbox 028), each on its own fixture so no check leans on another:
//   L_CLAIM      claiming a Compose send writes one email_sends row: send_kind compose, the subject and address
//   L_STATUS     the claim's status is one production's email_sends_status_check allows (queued, sent, delivered, opened,
//                clicked, bounced, complained, failed; 'sending' is not allowed)
//   L_FINISH     a successful send ends its row sent, with sent_at and the provider message id
//   L_FAILED     a failed send ends its row failed and records the error text
//   L_FALLBACK   when the claim could not be written, finishing still writes the whole record, once
//   L_ONE        a send claimed and finished leaves exactly one record, no more
// Tamper selectors (red set declared from the intent of each check; disjoint):
//   revokedok   the refusal of marketing_revoked removed                    {C_REVOKED}
//   nodnc       the do-not-contact refusal removed                           {C_DNC}
//   notest      the test-record refusal removed                              {C_TEST}
//   strict      only marketing_granted is allowed (never-chose refused)      {C_NEVER}
//   failopen    a ledger error no longer refuses                             {C_FAILCLOSED}
//   wrongbasis  the grant is recorded on the express_consent basis           {O_RECORDS}
//   override    the grant is recorded whatever the ledger says               {O_NO_DOUBLE,O_REVOKE_WINS}
//   ignoreoptout the source's opt-out is ignored                             {O_OPTED_OUT}
//   nokind      the claimed row is not marked as a Compose send              {L_CLAIM}
//   badstatus   the claim uses a status the production check refuses         {L_STATUS}
//   nosentat    the finished row loses its sent_at and message id            {L_FINISH}
//   noerror     the finished failed row loses its error text                 {L_FAILED}
//   nofallback  finishing without a claimed row writes nothing               {L_FALLBACK}
//   doublerow   finishing a claimed row also writes a second record          {L_ONE}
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
  nokind: [['lib/email-send-log.ts', "send_kind: 'compose', subject: info.subject, to_email: info.to })", "subject: info.subject, to_email: info.to })"]],
  badstatus: [['lib/email-send-log.ts', "status: 'queued',", "status: 'sending',"]],
  nosentat: [['lib/email-send-log.ts', "  external_message_id: r.provider_message_id || null,\n", "  external_message_id: null,\n"], ['lib/email-send-log.ts', "  sent_at: r.success ? new Date().toISOString() : null,\n", "  sent_at: null,\n"]],
  noerror: [['lib/email-send-log.ts', "error_message: r.success ? null : (r.error || 'send failed'),", "error_message: null,"]],
  nofallback: [['lib/email-send-log.ts', "db.from('email_sends')\n    .insert({ contact_id: info.contact_id, send_kind: 'compose', subject", "db.from('email_sends_x')\n    .insert({ contact_id: info.contact_id, send_kind: 'compose', subject"]],
  doublerow: [['lib/email-send-log.ts', "    if (error) console.error(`[email-send-log] finish failed: ${error.code ?? 'unknown'}`)\n    return id", "    if (error) console.error(`[email-send-log] finish failed: ${error.code ?? 'unknown'}`)\n    await db.from('email_sends').insert({ contact_id: info.contact_id, send_kind: 'compose', ...finalRow(result) })\n    return id"]],
}
const RED_OF = {
  revokedok: ['C_REVOKED'], nodnc: ['C_DNC'], notest: ['C_TEST'], strict: ['C_NEVER'], failopen: ['C_FAILCLOSED'],
  wrongbasis: ['O_RECORDS'], override: ['O_NO_DOUBLE', 'O_REVOKE_WINS'], ignoreoptout: ['O_OPTED_OUT'],
  nokind: ['L_CLAIM'], badstatus: ['L_STATUS'], nosentat: ['L_FINISH'], noerror: ['L_FAILED'], nofallback: ['L_FALLBACK'], doublerow: ['L_ONE'],
}
const active = H.selectors(TAMPERS)
for (const t of active) if (!TAMPERS[t]) { console.error(`unknown selector ${t}`); process.exit(2) }

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-compose-consent-'))
const mods = {}
for (const rel of ['lib/marketing/contact-country.ts', 'lib/email-consent.ts', 'lib/marketing/opt-out-default.ts', 'lib/email-send-log.ts']) {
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


  // ── send record: a fake email_sends table that keeps what is written to it ──
  const sendDb = (failFirstInsert) => {
    const t = { email_sends: [] }; let n = 0, inserts = 0
    const from = (name) => ({
      insert: (row) => { const rec = { ...row, id: `s${++n}` }; const bad = failFirstInsert && inserts === 0; inserts++
        if (!bad) (t[name] ||= []).push(rec)
        const b = { select: () => b, single: async () => (bad ? { data: null, error: { code: 'X' } } : { data: { id: rec.id }, error: null }) }
        return b },
      update: (patch) => ({ eq: async (_c, id) => { const r = (t[name] || []).find((x) => x.id === id); if (r) Object.assign(r, patch); return { error: null } } }),
    })
    return { t, from }
  }
  const S = mods['lib/email-send-log.ts'], info = { contact_id: 'c1', to: 'a@example.com', subject: 'Hello' }
  let sd = sendDb(false), id = await S.claimComposeSend(sd, info)
  row('L_CLAIM', sd.t.email_sends.length === 1 && id === sd.t.email_sends[0].id 
    && sd.t.email_sends[0].send_kind === 'compose' && sd.t.email_sends[0].subject === 'Hello' && sd.t.email_sends[0].to_email === 'a@example.com', sd.t)
  const ALLOWED = ['queued', 'sent', 'delivered', 'opened', 'clicked', 'bounced', 'complained', 'failed'] // production email_sends_status_check, read Dec 17
  sd = sendDb(false); await S.claimComposeSend(sd, info)
  row('L_STATUS', sd.t.email_sends.length === 1 && ALLOWED.includes(sd.t.email_sends[0].status), sd.t.email_sends[0])
  sd = sendDb(false); sd.t.email_sends.push({ id: 'seed', status: 'queued' })
  await S.finishComposeSend(sd, 'seed', info, { success: true, provider_message_id: 'm1' })
  row('L_FINISH', sd.t.email_sends[0].status === 'sent' && !!sd.t.email_sends[0].sent_at && sd.t.email_sends[0].external_message_id === 'm1', sd.t)
  sd = sendDb(false); sd.t.email_sends.push({ id: 'seed', status: 'queued' })
  await S.finishComposeSend(sd, 'seed', info, { success: false, error: 'script refused' })
  row('L_FAILED', sd.t.email_sends[0].status === 'failed' && sd.t.email_sends[0].error_message === 'script refused', sd.t)
  sd = sendDb(true); id = await S.claimComposeSend(sd, info)
  const fid = await S.finishComposeSend(sd, id, info, { success: true, provider_message_id: 'm2' })
  row('L_FALLBACK', id === null && sd.t.email_sends.length === 1 && sd.t.email_sends[0].status === 'sent' && sd.t.email_sends[0].subject === 'Hello' && fid === sd.t.email_sends[0].id, { id, t: sd.t })
  sd = sendDb(false); id = await S.claimComposeSend(sd, info)
  await S.finishComposeSend(sd, id, info, { success: true, provider_message_id: 'm3' })
  row('L_ONE', sd.t.email_sends.length === 1 && sd.t.email_sends[0].status === 'sent', sd.t)

  H.report(rows, active, RED_OF, () => fs.rmSync(out, { recursive: true, force: true }))
})()
