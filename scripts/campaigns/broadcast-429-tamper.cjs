#!/usr/bin/env node
// scripts/campaigns/broadcast-429-tamper.cjs
//
// Dec 9 follow-up (inbox 019; inbox 020 adds the hold and the leave-out): a provider rate limit (Resend 429) or a network error is a deferral, not a final
// failure; provider calls are paced; and the re-queue and verification data fixes select only what they must.
// The broadcast engine (src/lib/campaigns/broadcasts) runs against an in-memory store with a fake gate, a fake claim
// that keeps public.claim_send's rule (message_sends_once covers only sending and sent, so a failed message frees
// the key) and a fake email provider scripted per call. Compiles the REAL source into this run's own temp directory.
// No network, no database, nothing sent.
//
// TAMPER=<selector> plants one defect and the run must redden EXACTLY the declared set. Each red set is written from
// what the check is for, before any run:
//   h_final    a 429 is recorded as a final failure again: the row keeps its failed message and is never retried  {RA}
//   h_anyfail  every provider failure is deferred as if it were a network error, so a permanent one is retried   {RB}
//   h_extid    the retry rule ignores an external id, so an accepted message could be retried                     {RC}
//   h_nocap    deferrals have no limit: a network failure that never clears is retried for ever                   {RD}
//   h_nopace   the engine stops waiting for the pacer: provider calls are not spaced, not even after a 429         {RP}
//   h_requeue  the re-queue data fix selects every failed row, not only resend_429 failures                       {RQ}
//   h_tagmatch the verification tag matches the address as stored, not lower(btrim(email))                       {RV}
//   h_holdrow  the send phase counts batch-0 rows again, so held and left-out rows keep a broadcast from finishing {RE}
//   h_holdscope the hold data fix holds every unsent row of the five, not only the "Email unverified" contacts     {RH}
// Checks:
//   RA  a 429 row ends deferred with no message and retry_at within a minute; nothing is retried before retry_at;
//       after it the gate runs again, a new message is claimed and sent with the same Idempotency-Key; exactly one
//       provider call was accepted for that person; the 429 message stays failed resend_429; the broadcast finishes.
//   RB  a permanent failure (resend_422) stays failed with its message, and is never retried after any wait.
//   RC  providerRetryAt never retries a message with an external id; and a row holding a sent message is never
//       worked again, even if something marked it deferred and due.
//   RD  a network error is deferred with the same Idempotency-Key on every retry, at most MAX_PROVIDER_DEFERRALS
//       times; the next failure is final.
//   RP  two broadcasts worked at once share one pacer: provider calls are at least PROVIDER_INTERVAL_MS apart, and
//       the call after a 429 waits at least RATE_LIMITED_PAUSE_MS.
//   RQ  the re-queue fix (supabase/data-fixes/2026-12-10_cyy_dec9_requeue_429.sql) selects only failed rows whose
//       message is failed, resend_429, with no external id and no sent_at, in the five broadcasts; writes the
//       engine's deferral; refuses a person with a message that went out; refuses to run before the hold and the
//       leave-out, refuses a held contact, and reconciles the 69 against what those two took off; its rollback
//       touches only deferred rows with no message.
//   RV  the verification tag fix is three-way on NeverBounce's words (good valid and accept_all_unverifiable, bad
//       invalid and disposable, hold unknown), matches on lower(btrim(email)) in the org, writes only contacts.tags
//       ("Email invalid" for bad, "Email unverified" for hold); its rollback removes both tags; the suppress fix
//       suppresses only "Email invalid" addresses, reason manual, its own source; its rollback deletes only that source.
//   RE  in the send phase a row at batch 0 (held: pending; left out: denied) is never gated, claimed or sent, is not
//       released, does not count as unreleased or open, and the broadcast still finishes; supabase-store.ts's
//       dueRows and releaseRows read only batch 1 and up, and unreleased rows.
//   RH  the hold fix holds only unsent rows of the five whose contact carries "Email unverified", writing pending at
//       batch 0 with no message, only in hub_broadcast_sends, while the five are paused; its rollback takes back only
//       that marker. The leave-out fix writes denied at batch 0, one row per pasted address, and a suppression only
//       for the rows marked to suppress, with its own source; its rollback deletes only that source. No data fix of
//       2026-12-10 holds an email address.
// TAMPER=1 runs every selector at once and must redden the union (nine checks).
// Exit: 0 green (untampered) or the declared set reddened (tampered); 1 a red that was not declared; 2 unknown
// selector or a substitution that matched nothing; 3 a tampered run whose red set is not the declaration.
const fs = require('fs'), path = require('path'), os = require('os'), Module = require('module')
const ts = require('typescript')

const ROOT = path.resolve(__dirname, '..', '..')
const SRC = path.join(ROOT, 'src')
const MODULES = ['lib/campaigns/broadcasts/types.ts', 'lib/campaigns/broadcasts/rules.ts', 'lib/campaigns/broadcasts/run.ts',
  'lib/campaigns/broadcasts/pacing.ts',
  'lib/marketing/flags.ts', 'lib/marketing/policy.ts', 'lib/marketing/tokens.ts', 'lib/marketing/engine.ts', 'lib/marketing/held.ts', 'lib/marketing/render.ts',
  'lib/marketing/providers/types.ts', 'lib/marketing/exits.ts', 'lib/marketing/links.ts', 'lib/marketing/checkout-link.ts', 'lib/marketing/live-show.ts',
  'lib/crm-server.ts', 'lib/activity-log.ts', 'lib/sms-split.ts']
const RUN = 'lib/campaigns/broadcasts/run.ts', RULES = 'lib/campaigns/broadcasts/rules.ts'
const REQ = 'supabase/data-fixes/2026-12-10_cyy_dec9_requeue_429.sql', REQ_RB = 'supabase/data-fixes/2026-12-10_cyy_dec9_requeue_429.rollback.sql'
const TAG = 'supabase/data-fixes/2026-12-10_email_verification_tag.sql', SUP = 'supabase/data-fixes/2026-12-10_email_verification_suppress.sql'
const SUP_RB = 'supabase/data-fixes/2026-12-10_email_verification_suppress.rollback.sql'
const TAG_RB = 'supabase/data-fixes/2026-12-10_email_verification_tag.rollback.sql'
const HOLD = 'supabase/data-fixes/2026-12-10_cyy_dec9_hold_unverified.sql', HOLD_RB = 'supabase/data-fixes/2026-12-10_cyy_dec9_hold_unverified.rollback.sql'
const OUT = 'supabase/data-fixes/2026-12-10_cyy_dec9_leave_out.sql', OUT_RB = 'supabase/data-fixes/2026-12-10_cyy_dec9_leave_out.rollback.sql'
const STORE = 'src/lib/campaigns/broadcasts/supabase-store.ts'

const TAMPERS = {
  h_final: [[RUN, 'if (retryAt) return { outcome: `deferred_${res.code}`', "if (retryAt && res.code !== 'resend_429') return { outcome: `deferred_${res.code}`"]],
  h_anyfail: [[RUN, 'const retryAt = providerRetryAt(res.code, null, deferrable, deps.now())', "const retryAt = providerRetryAt('resend_network', null, deferrable, deps.now())"]],
  h_extid: [[RULES, 'if (!seconds || externalId || priorDeferrable', 'if (!seconds || priorDeferrable']],
  h_nocap: [[RULES, 'priorDeferrable >= MAX_PROVIDER_DEFERRALS', 'false']],
  h_nopace: [[RUN, '    await deps.pacer?.wait()\n', '']],
  h_requeue: [[REQ, "     where r.org_id = v_org and r.status = 'failed'\n       and m.status = 'failed' and m.error_code = 'resend_429' and m.external_message_id is null and m.sent_at is null;",
    "     where r.org_id = v_org and r.status = 'failed'\n       and m.status = 'failed' and m.external_message_id is null and m.sent_at is null;"]],
  h_tagmatch: [[TAG, '     and lower(btrim(c.email)) in (select address from email_verification_bad);', '     and c.email in (select address from email_verification_bad);']],
  h_holdrow: [[RULES, ": r.batch_number !== 0))", ": true))"]],
  h_holdscope: [[HOLD, "     where r.org_id = v_org and 'Email unverified' = any (coalesce(c.tags, '{}'))\n", "     where r.org_id = v_org\n"]],
}
const RED_OF = { h_final: ['RA'], h_anyfail: ['RB'], h_extid: ['RC'], h_nocap: ['RD'], h_nopace: ['RP'], h_requeue: ['RQ'], h_tagmatch: ['RV'], h_holdrow: ['RE'], h_holdscope: ['RH'] }

const sel = process.env.TAMPER || ''
const active = sel === '1' ? Object.keys(TAMPERS) : sel ? sel.split(',') : []
for (const t of active) if (!TAMPERS[t]) { console.error(`unknown selector ${t}`); process.exit(2) }

const applyTampers = (rel, src) => {
  for (const t of active) for (const [file, from, to] of TAMPERS[t]) {
    if (file !== rel) continue
    if (!src.includes(from)) { console.error(`dead anchor: ${t} in ${file}`); process.exit(2) }
    src = src.split(from).join(to)
  }
  return src
}

// ── compile into THIS run's own directory (never a fixed path: verify runs in parallel) ──
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-broadcast-429-'))
for (const rel of MODULES) {
  const src = applyTampers(rel, fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n'))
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
// a test-only value so unsubscribe links can be minted; not a real secret
process.env.HUB_UNSUBSCRIBE_SECRET = 'harness-only-unsubscribe-value-0123456789abcdef'
const run = require(path.join(out, RUN.replace(/\.ts$/, '.js')))
const rules = require(path.join(out, RULES.replace(/\.ts$/, '.js')))
const pacing = require(path.join(out, 'lib/campaigns/broadcasts/pacing.js'))
const sqlText = (rel) => applyTampers(rel, fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n'))

// ── the in-memory store ──
let seq = 0
const uuid = () => { const h = (++seq).toString(16).padStart(12, '0'); return `00000000-0000-4000-8000-${h}` }
const tick = () => new Promise((r) => setImmediate(r))
const ORG = 'org-1'
const T0 = Date.parse('2026-12-10T15:00:00Z')

function world(script = () => ({ ok: true }), opts = {}) {
  const w = { broadcasts: new Map(), rows: [], sends: [], gateLog: [], calls: [], clock: T0 }
  const store = {
    async getBroadcast(id) { await tick(); const b = w.broadcasts.get(id); return b ? JSON.parse(JSON.stringify(b)) : null },
    async listBroadcastIds(status) { return [...w.broadcasts.values()].filter((b) => b.status === status).map((b) => b.id) },
    async patchBroadcast(id, patch, from) { await tick(); const b = w.broadcasts.get(id); if (!b || !from.includes(b.status)) return false; Object.assign(b, patch); return true },
    async getStep(b) { return b.campaign_id ? { id: 'step-1', subject: 'Hello {{first_name}}', body: 'Hi {{first_name}}, a note from {{org_name}}.' } : null },
    async bookingUrl() { return null },
    async insertPending(bid, org, ids) {
      let n = 0
      for (const c of ids) if (!w.rows.some((r) => r.broadcast_id === bid && r.contact_id === c)) { w.rows.push({ id: uuid(), broadcast_id: bid, contact_id: c, message_send_id: null, status: 'pending', batch_number: null, retry_at: null }); n++ }
      return n
    },
    async tally(bid) {
      const g = new Map()
      for (const r of w.rows.filter((x) => x.broadcast_id === bid)) { const k = `${r.batch_number}|${r.status}`; const e = g.get(k) ?? { batch_number: r.batch_number, status: r.status, n: 0 }; e.n++; g.set(k, e) }
      return [...g.values()]
    },
    async releaseRows(bid, batch, limit) {
      const take = w.rows.filter((r) => r.broadcast_id === bid && r.batch_number === null && r.status === 'pending').sort((a, b) => (a.contact_id < b.contact_id ? -1 : 1)).slice(0, limit)
      for (const r of take) r.batch_number = batch
      return take.length
    },
    // as supabase-store.ts: never a row with a message; send phase: pending, or deferred and due
    async dueRows(bid, phase, now, limit) {
      await tick()
      return w.rows.filter((r) => r.broadcast_id === bid && !r.message_send_id && (phase === 'dry'
        ? r.batch_number === 0 && r.status === 'pending'
        : r.batch_number >= 1 && (r.status === 'pending' || (r.status === 'deferred' && r.retry_at <= now.toISOString()))))
        .sort((a, b) => (a.batch_number - b.batch_number) || (a.contact_id < b.contact_id ? -1 : 1)).slice(0, limit).map((r) => ({ ...r }))
    },
    async updateRow(id, patch, onlyIfUnsent) { await tick(); const r = w.rows.find((x) => x.id === id); if (!r || (onlyIfUnsent && r.message_send_id)) return false; Object.assign(r, patch); return true },
    async deferRow(id, sendId, retryAt) { await tick(); const r = w.rows.find((x) => x.id === id); if (!r || r.message_send_id !== sendId) return false; Object.assign(r, { message_send_id: null, status: 'deferred', retry_at: retryAt }); return true },
    async resetRows(bid) { for (const r of w.rows.filter((x) => x.broadcast_id === bid)) Object.assign(r, { status: 'pending', batch_number: null, message_send_id: null, retry_at: null }) },
    async syncSendingRows(bid) { for (const r of w.rows.filter((x) => x.broadcast_id === bid && x.status === 'sending')) { const s = w.sends.find((m) => m.id === r.message_send_id); if (s && s.status !== 'sending') r.status = s.status } },
    async gate({ contactId }) { await tick(); w.gateLog.push(contactId); return { step: 'x', decision: 'allow', mode: 'live', reason: 'ok', to_address: `${contactId}@example.test`, consent_event_id: null, contact_id: contactId } },
    async priorSends(c, key) { return w.sends.filter((s) => s.contact_id === c && s.dedupe_key === key && ['failed', 'skipped'].includes(s.status)).map((s) => ({ id: s.id, status: s.status, skip_reason: s.skip_reason ?? null, error_code: s.error_code ?? null })) },
    // public.claim_send: message_sends_once covers only sending and sent (a failed message does not block the key)
    async claim(a) {
      await tick()
      const held = w.sends.find((s) => s.contact_id === a.contactId && s.dedupe_key === a.dedupeKey && (a.mode === 'dry_run' ? s.status === 'dry_run' : ['sending', 'sent'].includes(s.status)))
      if (held) return null
      const id = uuid()
      w.sends.push({ id, contact_id: a.contactId, dedupe_key: a.dedupeKey, status: a.mode === 'live' ? 'sending' : 'dry_run', dry_run: a.mode !== 'live', to_address: a.to, sent_at: null, external_message_id: null, error_code: null, delivered_at: null, opened_at: null, clicked_at: null, complained_at: null })
      return id
    },
    async claimedSend(c, key) { const s = w.sends.find((m) => m.contact_id === c && m.dedupe_key === key && ['sending', 'sent', 'dry_run'].includes(m.status)); return s ? { id: s.id, status: s.status } : null },
    async storeRendered(id, subject, body) { const s = w.sends.find((m) => m.id === id); s.subject = subject; s.body = body },
    async markSend(id, patch, only) { const s = w.sends.find((m) => m.id === id); if (s && (!only || s.status === only)) Object.assign(s, patch) },
    async contact(id) { return { first_name: 'First', last_name: 'Person', email: `${id}@example.test`, phone: null } },
    async orgName() { return 'Test Org' },
    async flags() { return { provider_email: true } },
    async policy() { return { from_address: 'Hub <hello@mail.example.test>', from_domain: 'mail.example.test', reply_to: 'hello@mail.example.test', quiet_start: '21:00', quiet_end: '08:00', default_timezone: 'UTC', cap_count: 2, cap_days: 7 } },
    async linkedSends(bid) { const ids = new Set(w.rows.filter((r) => r.broadcast_id === bid && r.message_send_id).map((r) => r.message_send_id)); return w.sends.filter((s) => ids.has(s.id)) },
    async unsubscribedSendIds() { return [] },
    async repliedSendIds() { return [] },
    async gateDecisions() { return [] },
  }
  const email = {
    name: 'fake',
    async send(msg) {
      // recorded on entry, before any await, so `at` is the virtual time the pacer let this call through
      const n = w.calls.filter((c) => c.to === msg.to).length + 1
      const r = script(msg.to, n)
      w.calls.push({ to: msg.to, n, at: w.clock, idem: msg.idempotencyKey, ok: !!r.ok, code: r.code ?? null })
      await tick()
      if (r.ok) return { ok: true, provider: 'fake', externalId: `ext-${msg.sendId}` }
      return { ok: false, provider: 'fake', permanent: r.permanent ?? false, ambiguous: r.ambiguous ?? false, code: r.code }
    },
  }
  w.now = T0
  const deps = { store, email, now: () => new Date(w.now), appUrl: 'https://hub.example.test', ...(opts.pacer ? { pacer: opts.pacer(w) } : {}) }
  w.add = (extra = {}) => {
    const id = uuid()
    w.broadcasts.set(id, { id, org_id: ORG, name: 'B', kind: 'one_off', smart_list_id: 'L', exclude_smart_list_id: null, subject: 's', body_ref: 'sequence_steps:step-1', status: 'sending',
      scheduled_for: null, sent_count: 0, delivered: 0, opened: 0, clicked: 0, replied: 0, unsubscribed: 0, complained: 0, batch_size: 60, complaint_threshold: 0.001,
      paused_at: null, pause_reason: null, resume_log: [], dry_run_result: null, campaign_id: 'camp-1', created_by: 'u', created_at: '', updated_at: '', ...extra })
    return id
  }
  w.deps = deps
  return w
}
const people = (n, p = 'c') => Array.from({ length: n }, (_, i) => ({ contact_id: `${p}${String(i).padStart(3, '0')}`, email: `${p}${i}@example.test` }))
const rowsOf = (w, id) => w.rows.filter((r) => r.broadcast_id === id)
async function released(w, n, p = 'c', extra = {}) {
  const id = w.add(extra)
  await run.prepare(w.deps, { ...w.broadcasts.get(id), status: 'draft' }, people(n, p), [])
  await run.releaseNextBatch(w.deps, id)
  return id
}

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })

async function main() {
  // RA: a 429 is a deferral, then exactly one accepted send on the retry
  {
    const who = 'c001@example.test'
    const w = world((to, n) => (to === who && n === 1 ? { ok: false, code: 'resend_429' } : { ok: true }))
    const id = await released(w, 3)
    const r1 = await run.processChunk(w.deps, id)
    const row = rowsOf(w, id).find((x) => x.contact_id === 'c001')
    const deferredOk = row.status === 'deferred' && !row.message_send_id && !!row.retry_at
      && Date.parse(row.retry_at) > w.now && Date.parse(row.retry_at) <= w.now + 60_000 && r1.outcomes?.deferred_resend_429 === 1
    const early = await run.processChunk(w.deps, id)
    const callsBefore = w.calls.length
    w.now = Date.parse(row.retry_at) + 1
    const r3 = await run.processChunk(w.deps, id)
    const mine = w.calls.filter((c) => c.to === who), msgs = w.sends.filter((s) => s.contact_id === 'c001')
    const okCalls = mine.filter((c) => c.ok).length
    const ok = deferredOk && callsBefore === 3 && !early.processed && okCalls === 1 && mine.length === 2 && mine[0].idem === mine[1].idem
      && w.gateLog.filter((c) => c === 'c001').length === 2
      && msgs.length === 2 && msgs.some((m) => m.status === 'failed' && m.error_code === 'resend_429' && !m.external_message_id)
      && msgs.some((m) => m.status === 'sent' && m.external_message_id) && row.status === 'sent' && r3.finished === true && w.broadcasts.get(id).status === 'sent'
    check('RA', ok, { deferredOk, row, outcomes1: r1.outcomes, early: early.processed, calls: mine, msgs: msgs.map((m) => [m.status, m.error_code]), r3 })
  }

  // RB: a permanent failure stays failed and is never retried
  {
    const who = 'c000@example.test'
    const w = world((to) => (to === who ? { ok: false, code: 'resend_422', permanent: true } : { ok: true }))
    const id = await released(w, 2)
    await run.processChunk(w.deps, id)
    w.now += 10 * 60_000
    const r2 = await run.processChunk(w.deps, id)
    const row = rowsOf(w, id).find((x) => x.contact_id === 'c000')
    check('RB', row.status === 'failed' && !!row.message_send_id && w.calls.filter((c) => c.to === who).length === 1 && w.broadcasts.get(id).status === 'sent',
      { row, calls: w.calls.filter((c) => c.to === who).length, r2, status: w.broadcasts.get(id).status })
  }

  // RC: an accepted message is never retried
  {
    const now = new Date(T0)
    const unit = rules.providerRetryAt('resend_429', 'ext-1', 0, now) === null && rules.providerRetryAt('resend_network', 'ext-1', 0, now) === null
      && rules.providerRetryAt('resend_429', null, 0, now) !== null
    const w = world()
    const id = w.add()
    const sid = uuid()
    w.sends.push({ id: sid, contact_id: 'c009', dedupe_key: `broadcast:${id}:send:contact:c009`, status: 'sent', dry_run: false, to_address: 'c009@example.test', sent_at: '2026-12-10T14:00:00Z', external_message_id: 'ext-9', error_code: null })
    // a row that holds its sent message but was marked deferred and due (a bad manual edit): still never worked
    w.rows.push({ id: uuid(), broadcast_id: id, contact_id: 'c009', message_send_id: sid, status: 'deferred', batch_number: 1, retry_at: '2026-12-10T14:00:00Z' })
    await run.processChunk(w.deps, id)
    check('RC', unit && w.calls.length === 0 && w.gateLog.length === 0, { unit, calls: w.calls.length, gate: w.gateLog.length })
  }

  // RD: a network error defers with the same Idempotency-Key, at most MAX_PROVIDER_DEFERRALS times
  {
    const who = 'c000@example.test'
    const w = world((to) => (to === who ? { ok: false, code: 'resend_network', ambiguous: true } : { ok: true }))
    const id = await released(w, 1)
    const outcomes = []
    for (let i = 0; i < rules.MAX_PROVIDER_DEFERRALS + 3; i++) {
      const r = await run.processChunk(w.deps, id)
      outcomes.push(Object.keys(r.outcomes || {}).join('|') || '-')
      w.now += 61_000
    }
    const mine = w.calls.filter((c) => c.to === who)
    const row = rowsOf(w, id)[0]
    const want = rules.MAX_PROVIDER_DEFERRALS + 1
    check('RD', mine.length === want && new Set(mine.map((c) => c.idem)).size === 1 && row.status === 'failed' && !!row.message_send_id
      && outcomes.filter((o) => o === 'deferred_resend_network').length === rules.MAX_PROVIDER_DEFERRALS && outcomes.includes('failed_resend_network'),
      { calls: mine.length, want, outcomes, row })
  }

  // RP: one pacer across two broadcasts worked at once; a 429 pushes the next call out
  {
    // virtual time: sleepers wake in order of their target time, and the clock moves to each target as it wakes
    const mkPacer = (w) => {
      const q = []; let armed = false
      const pump = () => {
        armed = false
        if (!q.length) return
        q.sort((x, y) => x.t - y.t)
        const x = q.shift(); w.clock = Math.max(w.clock, x.t); x.r()
        if (q.length) { armed = true; setImmediate(pump) }
      }
      const sleep = (ms) => new Promise((r) => { q.push({ t: w.clock + ms, r }); if (!armed) { armed = true; setImmediate(pump) } })
      return pacing.createPacer(pacing.PROVIDER_INTERVAL_MS, () => w.clock, sleep)
    }
    const w = world(() => ({ ok: true }), { pacer: mkPacer })
    const a = await released(w, 3, 'a'), b = await released(w, 3, 'b')
    await Promise.all([run.processChunk(w.deps, a), run.processChunk(w.deps, b)])
    const at = w.calls.map((c) => c.at).sort((x, y) => x - y)
    const spaced = at.length === 6 && at.slice(1).every((t, i) => t - at[i] >= pacing.PROVIDER_INTERVAL_MS)
    const w2 = world((to, n) => (to === 'c000@example.test' && n === 1 ? { ok: false, code: 'resend_429' } : { ok: true }), { pacer: mkPacer })
    const c = await released(w2, 2)
    await run.processChunk(w2.deps, c)
    const gap = w2.calls.length >= 2 ? w2.calls[1].at - w2.calls[0].at : -1
    check('RP', spaced && gap >= pacing.RATE_LIMITED_PAUSE_MS, { at, gap })
  }

  // RQ: the re-queue fix selects only the 429 rows nothing accepted, writes the engine's deferral, and its rollback
  // touches only deferred rows with no message
  {
    const s = sqlText(REQ), rb = sqlText(REQ_RB)
    const body = s.slice(s.indexOf('create temp table cyy_requeue'))
    const sel = body.slice(0, body.indexOf(';'))
    const upd = body.slice(body.indexOf('update public.hub_broadcast_sends'))
    const need = ["r.status = 'failed'", "m.status = 'failed'", "m.error_code = 'resend_429'", 'm.external_message_id is null', 'm.sent_at is null', 'b.name = any (v_names)', 'r.org_id = v_org']
    const selOk = need.every((x) => sel.includes(x))
    const updOk = /set status = 'deferred', message_send_id = null, retry_at = now\(\)/.test(upd) && upd.includes("r.status = 'failed' and r.message_send_id = q.message_send_id")
      && !/update public\.(?!hub_broadcast_sends)/.test(body)
    const sentGuard = body.includes("m.status in ('sending', 'sent') or m.external_message_id is not null or m.sent_at is not null")
    const rbOk = rb.includes("r.status = 'deferred' and r.message_send_id is null") && rb.includes("m.error_code = 'resend_429'") && !/update public\.(?!hub_broadcast_sends)/.test(rb)
    // inbox 020: never a held or left-out row, and the 69 reconcile against what the hold and the leave-out took off
    const pre = s.slice(s.indexOf('begin;'))
    const holdFirst = pre.includes("r.status = 'pending' and r.batch_number = 0;\n  if n = 0 then raise exception")
      && pre.includes("r.status = 'denied' and r.batch_number = 0;\n  if n <> 2 then raise exception")
    const noHeld = body.includes("where 'Email unverified' = any (coalesce(c.tags, '{}'));\n  if n <> 0 then raise exception")
    const recon = pre.includes('v_want int[] := array[13, 13, 17, 11, 15]') && pre.includes('coalesce(c.n, 0) + coalesce(t.n, 0) <> x.want')
      && pre.includes("r.batch_number = 0 and r.message_send_id is null and r.status in ('pending', 'denied')")
    check('RQ', selOk && updOk && sentGuard && rbOk && holdFirst && noHeld && recon, { selOk, missing: need.filter((x) => !sel.includes(x)), updOk, sentGuard, rbOk, holdFirst, noHeld, recon })
  }

  // RV: the verification fixes match on lower(btrim(email)) in the org and write only what they say
  {
    const t = sqlText(TAG), trb = sqlText(TAG_RB), su = sqlText(SUP), srb = sqlText(SUP_RB)
    const updBad = t.slice(t.indexOf("update public.contacts c set tags = coalesce(c.tags, '{}') || array['Email invalid']"), t.indexOf('get diagnostics v_bad_tagged'))
    const updHold = t.slice(t.indexOf("update public.contacts c set tags = coalesce(c.tags, '{}') || array['Email unverified']"), t.indexOf('get diagnostics v_hold_tagged'))
    const words = t.includes("v_good text[] := array['valid', 'accept_all_unverifiable'];") && t.includes("v_bad  text[] := array['invalid', 'disposable'];")
      && t.includes("v_hold text[] := array['unknown'];") && t.includes('not (lower(btrim(result)) = any (v_good || v_bad || v_hold))')
    const tagOk = words && updBad.includes('c.org_id = v_org') && updBad.includes('lower(btrim(c.email)) in (select address from email_verification_bad)')
      && updHold.includes('c.org_id = v_org') && updHold.includes('lower(btrim(c.email)) in (select address from email_verification_hold)')
      && (t.match(/\bupdate public\./g) || []).length === 2 && !/\b(insert into|delete from) public\./.test(t)
      && t.includes("select distinct lower(btrim(email)) as address from email_verification_result\n     where lower(btrim(result)) = any (v_bad)")
      && t.includes("select distinct lower(btrim(email)) as address from email_verification_result\n     where lower(btrim(result)) = any (v_hold)")
      && t.includes("coalesce(c.tags, '{}') && array['Email invalid', 'Email unverified'];")
    const tagRbOk = trb.includes("where t.tag not in ('Email invalid', 'Email unverified')") && !/\b(insert into|delete from) public\./.test(trb)
    const supBody = su.slice(su.indexOf('begin;'))
    const supOk = supBody.includes("select v_org, 'email', a.address, 'all', 'manual', 'email_verification_2026_12_10'") && (supBody.match(/\binsert into public\./g) || []).length === 1
      && !/\b(update|delete from) public\./.test(supBody) && supBody.includes("'Email invalid' = any (coalesce(c.tags, '{}'))\n       and btrim") && !supBody.includes('Email unverified')
    const rbOk = srb.includes("s.source = 'email_verification_2026_12_10'") && srb.includes('s.org_id = v_org') && !/\b(update|insert into) public\./.test(srb)
    check('RV', tagOk && tagRbOk && supOk && rbOk, { words, tagOk, tagRbOk, supOk, rbOk })
  }

  // RE: in the send phase, batch-0 rows (held pending, left-out denied) are outside every count and are never worked
  {
    const w = world()
    const id = w.add()
    await run.prepare(w.deps, { ...w.broadcasts.get(id), status: 'draft' }, people(5, 'e'), [])
    const held = rowsOf(w, id).find((x) => x.contact_id === 'e001'), out = rowsOf(w, id).find((x) => x.contact_id === 'e002')
    Object.assign(held, { status: 'pending', batch_number: 0 }); Object.assign(out, { status: 'denied', batch_number: 0 })
    const t0 = rules.summarize(await w.deps.store.tally(id), 'send')
    const countsOk = t0.unreleased === 3 && t0.openReleased === 0 && t0.total === 3
    await run.releaseNextBatch(w.deps, id)
    for (let i = 0; i < 4 && w.broadcasts.get(id).status === 'sending'; i++) await run.processChunk(w.deps, id)
    const t1 = rules.summarize(await w.deps.store.tally(id), 'send')
    const never = !w.gateLog.includes('e001') && !w.gateLog.includes('e002') && !w.calls.some((c) => c.to.startsWith('e001@') || c.to.startsWith('e002@'))
    const kept = held.status === 'pending' && held.batch_number === 0 && !held.message_send_id && out.status === 'denied' && out.batch_number === 0 && !out.message_send_id
    const finished = w.broadcasts.get(id).status === 'sent' && t1.openReleased === 0 && t1.unreleased === 0 && w.calls.filter((c) => c.ok).length === 3
    const st = fs.readFileSync(path.join(ROOT, STORE), 'utf8')
    const storeOk = st.includes(".gte('batch_number', 1).or(`status.eq.pending,and(status.eq.deferred,retry_at.lte.") && st.includes(".is('batch_number', null).eq('status', 'pending').order('contact_id')")
    check('RE', countsOk && never && kept && finished && storeOk, { countsOk, t0, never, kept, finished, status: w.broadcasts.get(id).status, storeOk })
  }

  // RH: the hold and the leave-out write only their marker, only on their rows; no address in any 2026-12-10 data fix
  {
    const h = sqlText(HOLD), hrb = sqlText(HOLD_RB), o = sqlText(OUT), orb = sqlText(OUT_RB)
    const hb = h.slice(h.indexOf('begin;')), ob = o.slice(o.indexOf('begin;'))
    const hsel = hb.slice(hb.indexOf('create temp table cyy_hold'), hb.indexOf("select count(*) into n from cyy_hold;"))
    const holdOk = hsel.includes("'Email unverified' = any (coalesce(c.tags, '{}'))") && hsel.includes('b.name = any (v_names)') && hsel.includes("m.error_code = 'resend_429'")
      && hsel.includes("r.status in ('pending', 'deferred') and r.message_send_id is null")
      && hb.includes("set status = 'pending', batch_number = 0, message_send_id = null, retry_at = null") && hb.includes("c.st <> 'paused'")
      && hb.includes('v_expected int := 192') && !/\bupdate public\.(?!hub_broadcast_sends)/.test(hb) && !/\b(insert into|delete from) public\./.test(hb)
    const holdRbOk = hrb.includes("r.status = 'pending' and r.batch_number = 0 and r.message_send_id is null") && !/\bupdate public\.(?!hub_broadcast_sends)/.test(hrb)
      && !/\b(insert into|delete from) public\./.test(hrb)
    const outOk = ob.includes("set status = 'denied', batch_number = 0, message_send_id = null, retry_at = null") && ob.includes('where coalesce(c.n, 0) <> 1')
      && ob.includes("'cyy_dec9_leave_out_2026_12_10'\n    from cyy_leave_out_input i where i.suppress") && (ob.match(/\binsert into public\./g) || []).length === 1
      && !/\bupdate public\.(?!hub_broadcast_sends)/.test(ob) && !/\bdelete from public\./.test(ob) && ob.includes("c.st <> 'paused'")
    const outRbOk = orb.includes("r.status = 'denied' and r.batch_number = 0 and r.message_send_id is null") && orb.includes("s.source = 'cyy_dec9_leave_out_2026_12_10'")
      && !/\binsert into public\./.test(orb)
    const dir = path.join(ROOT, 'supabase/data-fixes')
    const withAddr = fs.readdirSync(dir).filter((f) => f.startsWith('2026-12-10_')).filter((f) => /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.-]+/.test(fs.readFileSync(path.join(dir, f), 'utf8')))
    check('RH', holdOk && holdRbOk && outOk && outRbOk && withAddr.length === 0, { holdOk, holdRbOk, outOk, outRbOk, withAddr })
  }
}

main().then(() => {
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
}).catch((e) => { console.error(`harness error: ${e && e.stack}`); process.exit(1) })
