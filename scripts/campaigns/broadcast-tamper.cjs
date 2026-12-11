#!/usr/bin/env node
// scripts/campaigns/broadcast-tamper.cjs
//
// The broadcast engine (src/lib/campaigns/broadcasts) against an in-memory store with a fake gate, a fake claim
// (the unique (contact, dedupe_key) rule of public.claim_send) and a fake email provider that only records calls.
// Compiles the REAL source with TypeScript's transpiler into this run's own temp directory. No network, no
// database, nothing sent.
//
// TAMPER=<selector> plants one defect and the run must redden EXACTLY the declared set. Each red set is written
// from what the check is for, before any run:
//   bc_gate     the gate's mode is ignored: a message the gate allows only as a dry run goes out live   {BG}
//   bc_dry      the dry run stops forcing dry: an allowlisted contact gets a real send in a dry run       {BY}
//   bc_dupe     no dedupe: the send key is not stable AND the row stamp is unconditional, so two         {BU}
//               concurrent chunks both send to one person (either layer alone still holds)
//   bc_batch    a release ignores batch_size and stamps everyone at once                                  {BB}
//   bc_pause    complaints above the threshold never pause the broadcast                                  {BP}
//   bc_paused   a paused broadcast still processes its released rows                                      {BQ}
//   bc_deny     a gate deny is not final: the denied person is claimed                                    {BD}
//   bc_exclude  the exclude list is ignored when the audience is prepared                                 {BX}
//   bc_counts   dry-run messages are counted as sent                                                      {BC}
//   bc_cron     the cron tick releases a batch and works broadcasts that are not sending (a dry run, so    {BT}
//               a broadcast nobody started; a paused one): both layers, the status list and the phase check
// The Klaviyo generator (scripts/campaigns/klaviyo-suppressions-to-sql.cjs), checked on its generated SQL text, since
// the harness has no database:
//   bc_ks_after the consent revoke takes the Klaviyo date as occurred_at, so it sorts before the Dec 3     {KA}
//               grant and loses
//   bc_ks_match the revoke's contact match misses an address differing only in case or surrounding spaces  {KM}
//   bc_ks_dupe  a survivor whose latest marketing email event is already revoked gets a second revoke      {KD}
//   bc_ks_scope the revoke is written for another channel                                                  {KS}
//   bc_ke_tag   the engaged apply replaces a contact's tags instead of adding one                          {KE}
// Plain checks, no selector: BF (the end); BW (the 40 s time budget stops a chunk early, and the next call
// finishes it, with no row lost or worked twice); BK (checkDraft takes the six tags, refuses checkout_link and a
// spaced booking tag); BL (a leadconnectorhq.com link is refused); BN (an unset booking link skips the message,
// nothing sent and no blank link; a set one is filled in); BS (the Klaviyo suppressions generator maps each row to
// the right scope and reason, skips invalid and non-suppression rows, collapses duplicates); BR (its rollback deletes
// only rows with the klaviyo_import_2026_12 source and this file's address and reason, and the apply writes only
// public.suppressions and consent_events, never public.contacts; the rollback deletes suppressions rows by source
// and only appends compensating grants to the append-only consent_events); BE (the "Sensorium, engaged only" smart
// list passes checkDefinition, is the everyone list plus one rule, and picks only SNW, emailed, engaged contacts).
// TAMPER=1 runs every selector at once and must redden the union (fifteen checks).
// Exit: 0 green (untampered) or the declared set reddened (tampered); 1 a red that was not declared; 2 unknown
// selector or a substitution that matched nothing; 3 a tampered run whose red set is not the declaration.
const fs = require('fs'), path = require('path'), os = require('os'), Module = require('module')
const ts = require('typescript')

const ROOT = path.resolve(__dirname, '..', '..')
const SRC = path.join(ROOT, 'src')
const MODULES = ['lib/campaigns/broadcasts/types.ts', 'lib/campaigns/broadcasts/rules.ts', 'lib/campaigns/broadcasts/run.ts',
  'lib/marketing/flags.ts', 'lib/marketing/policy.ts', 'lib/marketing/tokens.ts', 'lib/marketing/engine.ts', 'lib/marketing/held.ts', 'lib/marketing/render.ts',
  'lib/marketing/providers/types.ts', 'lib/marketing/exits.ts', 'lib/marketing/links.ts', 'lib/marketing/checkout-link.ts', 'lib/marketing/live-show.ts',
  'lib/crm-server.ts', 'lib/activity-log.ts', 'lib/sms-split.ts', 'lib/campaigns/broadcasts/backing.ts', 'lib/campaigns/broadcasts/supabase-store.ts',
  'lib/marketing/validate/sequence.ts', 'lib/marketing/team-member.ts', 'lib/marketing/smart-lists/load.ts', 'lib/marketing/smart-lists/match.ts']

const RUN = 'lib/campaigns/broadcasts/run.ts', RULES = 'lib/campaigns/broadcasts/rules.ts'
const GEN = 'scripts/campaigns/klaviyo-suppressions-to-sql.cjs'
const TAMPERS = {
  bc_gate: [[RUN, "const mode: 'live' | 'dry_run' = forceDry ? 'dry_run' : g.mode", "const mode: 'live' | 'dry_run' = forceDry ? 'dry_run' : 'live'"]],
  bc_dry: [[RUN, "row.contact_id, key, phase === 'dry',", 'row.contact_id, key, false,']],
  bc_dupe: [
    [RULES, '`broadcast:${broadcastId}:send:contact:${contactId}`', '`broadcast:${broadcastId}:send:contact:${contactId}:${Math.random()}`'],
    [RUN, '(sendId, status) => store.updateRow(row.id, { message_send_id: sendId, status, retry_at: null }, true))', '(sendId, status) => store.updateRow(row.id, { message_send_id: sendId, status, retry_at: null }, false))'],
  ],
  bc_batch: [[RULES, 'return Math.max(0, Math.min(b.batch_size, t.unreleased))', 'return Math.max(0, t.unreleased)']],
  bc_pause: [[RULES, "if (!(rate > Number(b.complaint_threshold))) return null", 'return null']],
  bc_paused: [[RUN, "if (b.status === 'paused') return { ok: false, problem: 'paused', remaining: summarize(await store.tally(b.id), phase).openReleased }", '']],
  bc_deny: [[RUN, "if (g.decision === 'deny') return { outcome: `deny_${g.reason}`, status: 'denied', sendId: null, gate: g }", '']],
  bc_exclude: [[RULES, 'if (exIds.has(m.contact_id) || (em && exEmails.has(em))) continue', '']],
  bc_counts: [[RULES, "const live = sends.filter((s) => !s.dry_run && s.status !== 'dry_run')", 'const live = sends']],
  bc_cron: [
    [RUN, "for (const id of await deps.store.listBroadcastIds('sending')) {",
      "for (const id of [...await deps.store.listBroadcastIds('sending'), ...await deps.store.listBroadcastIds('dry_run'), ...await deps.store.listBroadcastIds('paused')]) {\n    await releaseNextBatch(deps, id)"],
    [RUN, "{ startedAt, requirePhase: 'send' }", '{ startedAt }'],
  ],
  bc_ks_after: [[GEN, "                            'klaviyo_dates', coalesce(to_jsonb(t.klaviyo_dates), '[]'::jsonb), 'matched_contact_ids', to_jsonb(t.matched_ids)),\n         v_now\n",
    "                            'klaviyo_dates', coalesce(to_jsonb(t.klaviyo_dates), '[]'::jsonb), 'matched_contact_ids', to_jsonb(t.matched_ids)),\n         coalesce(t.klaviyo_dates[1]::timestamptz, v_now)\n"]],
  bc_ks_match: [[GEN, "    join public.contacts c on c.org_id = v_org and lower(btrim(c.email)) = x.address\n    join public.contacts sc on sc.id = public.hub_resolve_contact(c.id) and sc.org_id = v_org\n   group by",
    "    join public.contacts c on c.org_id = v_org and c.email = x.address\n    join public.contacts sc on sc.id = public.hub_resolve_contact(c.id) and sc.org_id = v_org\n   group by"]],
  bc_ks_dupe: [[GEN, "    from klaviyo_revoke_targets t\n   where not t.already_revoked;", "    from klaviyo_revoke_targets t;"]],
  bc_ks_scope: [[GEN, "t.survivor_address, 'email', 'marketing', 'revoked'", "t.survivor_address, 'sms', 'marketing', 'revoked'"]],
  bc_ke_tag: [[GEN, "set tags = array_append(coalesce(c.tags, '{}'::text[]), '${ENGAGED_TAG}')", "set tags = array['${ENGAGED_TAG}']"]],
}
const RED_OF = { bc_gate: ['BG'], bc_dry: ['BY'], bc_dupe: ['BU'], bc_batch: ['BB'], bc_pause: ['BP'], bc_paused: ['BQ'], bc_deny: ['BD'], bc_exclude: ['BX'], bc_counts: ['BC'], bc_cron: ['BT'],
  bc_ks_after: ['KA'], bc_ks_match: ['KM'], bc_ks_dupe: ['KD'], bc_ks_scope: ['KS'], bc_ke_tag: ['KE'] }

const sel = process.env.TAMPER || ''
const active = sel === '1' ? Object.keys(TAMPERS) : sel ? sel.split(',') : []
for (const t of active) if (!TAMPERS[t]) { console.error(`unknown selector ${t}`); process.exit(2) }

// ── compile into THIS run's own directory (never a fixed path: verify runs in parallel) ──
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-broadcast-'))
for (const rel of MODULES) {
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
// a test-only value so unsubscribe links can be minted; not a real secret
process.env.HUB_UNSUBSCRIBE_SECRET = 'harness-only-unsubscribe-value-0123456789abcdef'
const run = require(path.join(out, RUN.replace(/\.ts$/, '.js')))
const backing = require(path.join(out, 'lib/campaigns/broadcasts/backing.js'))
// the generator, copied into this run's directory with the active tampers applied
const kl = (() => {
  let src = fs.readFileSync(path.join(ROOT, GEN), 'utf8').replace(/\r\n/g, '\n')
  for (const t of active) for (const [file, from, to] of TAMPERS[t]) {
    if (file !== GEN) continue
    if (!src.includes(from)) { console.error(`dead anchor: ${t} in ${file}`); process.exit(2) }
    src = src.split(from).join(to)
  }
  const dest = path.join(out, 'klaviyo-suppressions-to-sql.cjs')
  fs.writeFileSync(dest, src.replace(/^#!.*\n/, ''))
  return require(dest)
})()
const match = require(path.join(out, 'lib/marketing/smart-lists/match.js'))

// ── the in-memory store ──
let seq = 0
const uuid = () => { const h = (++seq).toString(16).padStart(12, '0'); return `00000000-0000-4000-8000-${h}` }
const tick = () => new Promise((r) => setImmediate(r))
const ORG = 'org-1'

function world(opts = {}) {
  const w = { broadcasts: new Map(), rows: [], sends: [], gateLog: [], sentTo: [], gateFor: opts.gateFor || (() => ({ decision: 'allow', mode: 'live', reason: 'ok' })) }
  const store = {
    async getBroadcast(id) { await tick(); const b = w.broadcasts.get(id); return b ? JSON.parse(JSON.stringify(b)) : null },
    async listBroadcastIds(status) { return [...w.broadcasts.values()].filter((b) => b.status === status).map((b) => b.id) },
    async patchBroadcast(id, patch, from) { await tick(); const b = w.broadcasts.get(id); if (!b || !from.includes(b.status)) return false; Object.assign(b, patch); return true },
    async getStep(b) { return b.campaign_id ? (w.step || { id: 'step-1', subject: 'Hello {{first_name}}', body: 'Hi {{first_name}}, a note from {{org_name}}.' }) : null },
    async bookingUrl() { return w.bookingUrl ?? null },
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
    async dueRows(bid, phase, now, limit) {
      await tick()
      return w.rows.filter((r) => r.broadcast_id === bid && !r.message_send_id && (phase === 'dry'
        ? r.batch_number === 0 && r.status === 'pending'
        : r.batch_number >= 1 && (r.status === 'pending' || (r.status === 'deferred' && r.retry_at <= now.toISOString()))))
        .sort((a, b) => (a.batch_number - b.batch_number) || (a.contact_id < b.contact_id ? -1 : 1)).slice(0, limit).map((r) => ({ ...r }))
    },
    async updateRow(id, patch, onlyIfUnsent) { await tick(); const r = w.rows.find((x) => x.id === id); if (!r || (onlyIfUnsent && r.message_send_id)) return false; Object.assign(r, patch); return true },
    async resetRows(bid) { for (const r of w.rows.filter((x) => x.broadcast_id === bid)) Object.assign(r, { status: 'pending', batch_number: null, message_send_id: null, retry_at: null }) },
    async syncSendingRows(bid) { for (const r of w.rows.filter((x) => x.broadcast_id === bid && x.status === 'sending')) { const s = w.sends.find((m) => m.id === r.message_send_id); if (s && s.status !== 'sending') r.status = s.status } },
    async gate({ contactId }) { await tick(); w.gateLog.push(contactId); const g = w.gateFor(contactId); return { step: 'x', to_address: `${contactId}@example.test`, consent_event_id: null, contact_id: contactId, ...g } },
    async priorSends(c, key) { return w.sends.filter((s) => s.contact_id === c && s.dedupe_key === key && ['failed', 'skipped'].includes(s.status)) },
    async claim(a) {
      await tick()
      const held = w.sends.find((s) => s.contact_id === a.contactId && s.dedupe_key === a.dedupeKey && (a.mode === 'dry_run' ? s.status === 'dry_run' : ['sending', 'sent'].includes(s.status)))
      if (held) return null
      const id = uuid()
      w.sends.push({ id, contact_id: a.contactId, dedupe_key: a.dedupeKey, status: a.mode === 'live' ? 'sending' : 'dry_run', dry_run: a.mode !== 'live', to_address: a.to, sent_at: null, delivered_at: null, opened_at: null, clicked_at: null, complained_at: null })
      return id
    },
    async claimedSend(c, key) { const s = w.sends.find((m) => m.contact_id === c && m.dedupe_key === key && ['sending', 'sent', 'dry_run'].includes(m.status)); return s ? { id: s.id, status: s.status } : null },
    async storeRendered(id, subject, body) { const s = w.sends.find((m) => m.id === id); s.subject = subject; s.body = body },
    async markSend(id, patch, only) { const s = w.sends.find((m) => m.id === id); if (s && (!only || s.status === only)) Object.assign(s, patch) },
    async contact(id) { return { first_name: `First${id.slice(-2)}`, last_name: 'Person', email: `${id}@example.test`, phone: null } },
    async orgName() { return 'Test Org' },
    async flags() { return { provider_email: true } },
    async policy() { return { from_address: 'Hub <hello@mail.example.test>', from_domain: 'mail.example.test', reply_to: 'hello@mail.example.test', quiet_start: '21:00', quiet_end: '08:00', default_timezone: 'UTC', cap_count: 2, cap_days: 7 } },
    async linkedSends(bid) { const ids = new Set(w.rows.filter((r) => r.broadcast_id === bid && r.message_send_id).map((r) => r.message_send_id)); return w.sends.filter((s) => ids.has(s.id)) },
    async unsubscribedSendIds(ids) { return ids.filter((id) => (w.unsub || []).includes(id)) },
    async repliedSendIds(org, sends) { return sends.filter((s) => (w.replied || []).includes(s.id)).map((s) => s.id) },
    async gateDecisions() { return [] },
  }
  const email = { name: 'fake', async send(msg) { await tick(); w.sentTo.push(msg.to); const s = w.sends.find((m) => m.id === msg.sendId); return { ok: true, provider: 'fake', externalId: `ext-${s ? s.id : 'x'}` } } }
  // a provider never sets sent_at in this fake; markSend does, as engine.ts does on success
  const deps = { store, email, now: () => new Date('2026-12-03T15:00:00Z'), appUrl: 'https://hub.example.test' }
  w.add = (status, extra = {}) => {
    const id = uuid()
    w.broadcasts.set(id, { id, org_id: ORG, name: 'B', kind: 'one_off', smart_list_id: 'L', exclude_smart_list_id: null, subject: 's', body_ref: 'sequence_steps:step-1', status,
      scheduled_for: null, sent_count: 0, delivered: 0, opened: 0, clicked: 0, replied: 0, unsubscribed: 0, complained: 0, batch_size: 300, complaint_threshold: 0.001,
      paused_at: null, pause_reason: null, resume_log: [], dry_run_result: null, campaign_id: 'camp-1', created_by: 'u', created_at: '', updated_at: '', ...extra })
    return id
  }
  w.deps = deps
  return w
}
const people = (n, p = 'c') => Array.from({ length: n }, (_, i) => ({ contact_id: `${p}${String(i).padStart(3, '0')}`, email: `${p}${i}@example.test` }))
const rowsOf = (w, id) => w.rows.filter((r) => r.broadcast_id === id)

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })

async function main() {
  // BX: the audience is the list minus the exclude list (by contact and by email), one row per inbox
  {
    const w = world(); const id = w.add('draft')
    const m = [...people(5), { contact_id: 'dupe-a', email: 'C0@Example.test' }]
    const ex = [{ contact_id: 'c001', email: 'c1@example.test' }, { contact_id: 'other', email: 'c2@example.test' }]
    const r = await run.prepare(w.deps, w.broadcasts.get(id), m, ex)
    const ids = rowsOf(w, id).map((x) => x.contact_id).sort()
    const again = await run.prepare(w.deps, w.broadcasts.get(id), [...m, { contact_id: 'c900', email: 'new@example.test' }], ex)
    check('BX', r.ok && JSON.stringify(ids) === JSON.stringify(['c000', 'c003', 'c004']) && again.added === 1 && rowsOf(w, id).length === 4, { ids, again })
  }

  // BY: a dry run never reaches a provider, even when the gate would allow a live send (allowlisted contact)
  {
    const w = world(); const id = w.add('draft')
    await run.prepare(w.deps, w.broadcasts.get(id), people(30), [])
    const s = await run.startDryRun(w.deps, w.broadcasts.get(id))
    let guard = 0, r
    do { r = await run.processChunk(w.deps, id) } while (!r.dry_run_complete && ++guard < 10)
    const b = w.broadcasts.get(id)
    check('BY', s.ok && w.sentTo.length === 0 && rowsOf(w, id).every((x) => x.status === 'dry_run' && x.message_send_id && x.batch_number === 0)
      && !!b.dry_run_result.completed_at && b.dry_run_result.counts.would_send === 30, { sent: w.sentTo.length, counts: b.dry_run_result.counts })
  }

  // BG: in sending, a message the gate allows only as a dry run (gate_live_sends off) is recorded dry, never sent
  {
    const w = world({ gateFor: () => ({ decision: 'allow', mode: 'dry_run', reason: 'ok' }) })
    const id = w.add('sending')
    await run.prepare(w.deps, { ...w.broadcasts.get(id), status: 'draft' }, people(4), [])
    await run.releaseNextBatch(w.deps, id)
    await run.processChunk(w.deps, id)
    check('BG', w.sentTo.length === 0 && w.gateLog.length === 4 && rowsOf(w, id).every((x) => x.status === 'dry_run'), { sent: w.sentTo.length, gate: w.gateLog.length })
  }

  // BD: a deny is final: the row is denied, it has no message and nothing is claimed
  {
    const w = world({ gateFor: (c) => (c === 'c001' ? { decision: 'deny', mode: 'live', reason: 'no_marketing_consent' } : { decision: 'allow', mode: 'live', reason: 'ok' }) })
    const id = w.add('sending')
    await run.prepare(w.deps, { ...w.broadcasts.get(id), status: 'draft' }, people(3), [])
    await run.releaseNextBatch(w.deps, id)
    await run.processChunk(w.deps, id)
    const d = rowsOf(w, id).find((x) => x.contact_id === 'c001')
    check('BD', d.status === 'denied' && !d.message_send_id && !w.sends.some((s) => s.contact_id === 'c001') && w.sentTo.length === 2, { d, sent: w.sentTo.length })
  }

  // BU: two chunks at once, and a re-run after them, send to each person exactly once
  {
    const w = world(); const id = w.add('sending')
    await run.prepare(w.deps, { ...w.broadcasts.get(id), status: 'draft' }, people(10), [])
    await run.releaseNextBatch(w.deps, id)
    // the second chunk races the first; the third finds every row already stamped with its message
    await Promise.all([run.processChunk(w.deps, id), run.processChunk(w.deps, id)])
    await run.processChunk(w.deps, id)
    const per = {}
    for (const t of w.sentTo) per[t] = (per[t] ?? 0) + 1
    check('BU', w.sentTo.length === 10 && Object.values(per).every((n) => n === 1) && w.broadcasts.get(id).status === 'sent', { sent: w.sentTo.length, status: w.broadcasts.get(id).status })
  }

  // BB: a release stamps at most batch_size rows, and waits for the previous batch
  {
    const w = world(); const id = w.add('sending', { batch_size: 3 })
    await run.prepare(w.deps, { ...w.broadcasts.get(id), status: 'draft' }, people(7), [])
    const r1 = await run.releaseNextBatch(w.deps, id)
    const r1b = await run.releaseNextBatch(w.deps, id)
    await run.processChunk(w.deps, id)
    const r2 = await run.releaseNextBatch(w.deps, id)
    const sizes = [1, 2, 3].map((n) => rowsOf(w, id).filter((x) => x.batch_number === n).length)
    check('BB', r1.ok && r1.released === 3 && !r1b.ok && r1b.problem === 'previous_batch_unprocessed' && r2.ok && r2.batch === 2 && sizes[0] === 3 && sizes[1] === 3,
      { r1, r1b: r1b.problem, r2, sizes })
  }

  // BP: complaints above the threshold pause with the numbers; a resume holds until a new complaint, then it pauses again
  {
    const w = world(); const id = w.add('sending', { batch_size: 5 })
    for (let i = 0; i < 10; i++) {
      const sid = uuid(), c = `p${String(i).padStart(3, '0')}`
      if (i < 5) w.sends.push({ id: sid, contact_id: c, dedupe_key: `k${i}`, status: 'sent', dry_run: false, to_address: `${c}@example.test`, sent_at: '2026-12-03T14:00:00Z', delivered_at: null, opened_at: null, clicked_at: null, complained_at: null })
      w.rows.push({ id: uuid(), broadcast_id: id, contact_id: c, message_send_id: i < 5 ? sid : null, status: i < 5 ? 'sent' : 'pending', batch_number: i < 5 ? 1 : null, retry_at: null })
    }
    w.sends[0].complained_at = '2026-12-03T15:01:00Z'
    const r = await run.releaseNextBatch(w.deps, id)
    const b1 = { ...w.broadcasts.get(id) }
    const pausedOk = !r.ok && b1.status === 'paused' && /1 complaint in 5 sent/.test(b1.pause_reason || '') && !!b1.paused_at
    const rs = await run.resume(w.deps, w.broadcasts.get(id), 'staff-1')
    const r2 = await run.releaseNextBatch(w.deps, id)
    const log = w.broadcasts.get(id).resume_log
    const heldOk = rs.ok && r2.ok && log.length === 1 && log[0].by === 'staff-1' && log[0].complained === 1 && w.broadcasts.get(id).status === 'sending'
    w.sends[1].complained_at = '2026-12-03T15:05:00Z'
    await run.processChunk(w.deps, id)
    const againOk = w.broadcasts.get(id).status === 'paused' && /2 complaints/.test(w.broadcasts.get(id).pause_reason || '')
    check('BP', pausedOk && heldOk && againOk, { pausedOk, heldOk, againOk, reason: b1.pause_reason, status: w.broadcasts.get(id).status })
  }

  // BQ: a paused broadcast works nothing
  {
    const w = world(); const id = w.add('sending')
    await run.prepare(w.deps, { ...w.broadcasts.get(id), status: 'draft' }, people(4), [])
    await run.releaseNextBatch(w.deps, id)
    w.broadcasts.get(id).status = 'paused'
    const r = await run.processChunk(w.deps, id)
    const rel = await run.releaseNextBatch(w.deps, id)
    check('BQ', !r.ok && w.sentTo.length === 0 && w.gateLog.length === 0 && rowsOf(w, id).every((x) => x.status === 'pending') && !rel.ok, { r, sent: w.sentTo.length })
  }

  // BC: counters come from the linked messages; a dry run is never counted
  {
    const w = world(); const id = w.add('sending')
    const mk = (extra) => { const sid = uuid(); w.sends.push({ id: sid, contact_id: sid, status: 'sent', dry_run: false, to_address: `${sid}@example.test`, sent_at: '2026-12-03T15:00:00Z', delivered_at: null, opened_at: null, clicked_at: null, complained_at: null, ...extra }); w.rows.push({ id: uuid(), broadcast_id: id, contact_id: sid, message_send_id: sid, status: extra.status || 'sent', batch_number: 1, retry_at: null }); return sid }
    const a = mk({ delivered_at: 'x', opened_at: 'x', clicked_at: 'x' })
    const b2 = mk({ delivered_at: 'x' })
    mk({})
    mk({ status: 'dry_run', dry_run: true, delivered_at: 'x' })
    mk({ status: 'dry_run', dry_run: true })
    w.unsub = [a]; w.replied = [b2]
    const c = await run.refreshCounters(w.deps, id)
    const want = { sent_count: 3, delivered: 2, opened: 1, clicked: 1, complained: 0, unsubscribed: 1, replied: 1 }
    check('BC', JSON.stringify(c) === JSON.stringify(want) && w.broadcasts.get(id).sent_count === 3, c)
  }

  // BT: the cron tick works only released and due rows of broadcasts that are sending. It releases nothing, and it
  // leaves a dry run (not started), a paused broadcast and a draft untouched. Rows are built directly, not through
  // releaseNextBatch, so this check stays disjoint from bc_batch.
  {
    const w = world()
    const row = (bid, c, batch, status = 'pending', retry = null) => w.rows.push({ id: uuid(), broadcast_id: bid, contact_id: c, message_send_id: null, status, batch_number: batch, retry_at: retry })
    const S = w.add('sending'), D = w.add('dry_run', { dry_run_result: { run: 1, started_at: '2026-12-03T14:00:00Z', completed_at: null } }), P = w.add('paused'), R = w.add('draft')
    for (const c of ['s1', 's2', 's3']) row(S, c, 1)
    row(S, 's4', 1, 'deferred', '2026-12-03T14:00:00.000Z')
    row(S, 's5', 1, 'deferred', '2026-12-03T16:00:00.000Z')
    for (const c of ['s6', 's7']) row(S, c, null)
    for (const c of ['d1', 'd2']) row(D, c, 0)
    for (const c of ['p1', 'p2']) row(P, c, 1)
    for (const c of ['r1', 'r2']) row(R, c, null)
    const out = await run.processAllSending(w.deps)
    const by = (bid) => rowsOf(w, bid)
    const sent = new Set(w.sentTo.map((t) => t.split('@')[0]))
    const sOk = ['s1', 's2', 's3', 's4'].every((c) => sent.has(c)) && w.sentTo.length === 4
      && by(S).filter((x) => ['s5', 's6', 's7'].includes(x.contact_id)).every((x) => !x.message_send_id)
      && by(S).find((x) => x.contact_id === 's5').status === 'deferred'
      && by(S).filter((x) => ['s6', 's7'].includes(x.contact_id)).every((x) => x.batch_number === null && x.status === 'pending')
      && !w.rows.some((x) => x.batch_number === 2) && w.broadcasts.get(S).status === 'sending'
    const others = [D, P, R].every((bid) => by(bid).every((x) => x.status === 'pending' && !x.message_send_id))
      && by(D).every((x) => x.batch_number === 0) && by(R).every((x) => x.batch_number === null)
      && w.broadcasts.get(D).status === 'dry_run' && w.broadcasts.get(P).status === 'paused' && w.broadcasts.get(R).status === 'draft'
    check('BT', sOk && others && w.gateLog.length === 4 && Object.keys(out).length === 1, { sOk, others, gate: w.gateLog.length, ticked: Object.keys(out).length })
  }

  // BW: the time budget (40 s) stops a chunk early; the rows it did not reach stay released and unclaimed; the next
  // call finishes them; every person is gated and sent exactly once (no selector)
  {
    const w = world({ gateFor: () => { clock += 15000; return { decision: 'allow', mode: 'live', reason: 'ok' } } })
    let clock = 0
    w.deps.now = () => new Date(Date.parse('2026-12-03T15:00:00Z') + clock)
    const id = w.add('sending')
    for (const c of ['w1', 'w2', 'w3', 'w4', 'w5']) w.rows.push({ id: uuid(), broadcast_id: id, contact_id: c, message_send_id: null, status: 'pending', batch_number: 1, retry_at: null })
    const r1 = await run.processChunk(w.deps, id)
    const left = rowsOf(w, id).filter((x) => !x.message_send_id)
    const firstOk = r1.ok && r1.processed === 3 && r1.budget_stopped === true && left.length === 2 && left.every((x) => x.status === 'pending' && x.batch_number === 1)
    const r2 = await run.processChunk(w.deps, id)
    const per = {}
    for (const t of w.sentTo) per[t] = (per[t] ?? 0) + 1
    const secondOk = r2.ok && r2.processed === 2 && !r2.budget_stopped && r2.finished === true && w.sentTo.length === 5
      && Object.values(per).every((n) => n === 1) && w.gateLog.length === 5 && rowsOf(w, id).every((x) => x.message_send_id)
    check('BW', firstOk && secondOk, { r1: { processed: r1.processed, stopped: r1.budget_stopped }, left: left.length, r2: { processed: r2.processed, finished: r2.finished }, sent: w.sentTo.length })
  }

  // BK: checkDraft takes all six tags; checkout_link stays refused; a spaced booking tag is refused (no selector)
  {
    const six = backing.checkDraft({ name: 'N', subject: 'Hi {{first_name}} {{last_name}}', body: 'From {{org_name}}: {{email}} {{phone}}. Book: {{discovery_booking_url}}' })
    const co = backing.checkDraft({ name: 'N', subject: 'Hi', body: 'Pay at {{checkout_link}}' })
    const sp = backing.checkDraft({ name: 'N', subject: 'Hi', body: 'Book: {{ discovery_booking_url }}' })
    check('BK', six.ok && !co.ok && /checkout_link/.test(co.message) && !sp.ok && /no spaces/.test(sp.message), { six: six.ok, co: co.message, sp: sp.message })
  }

  // BL: a LeadConnector link is refused in the subject or the body (no selector)
  {
    const b1 = backing.checkDraft({ name: 'N', subject: 'Hi', body: 'Book at https://api.LeadConnectorHQ.com/widget/booking/abc' })
    const b2 = backing.checkDraft({ name: 'N', subject: 'link.leadconnectorhq.com', body: 'Hi' })
    check('BL', !b1.ok && !b2.ok && /University/.test(b1.message), { b1: b1.message, b2: b2.message })
  }

  // BN: an unset booking link skips the message (no provider call, no blank link); a set one is filled (no selector)
  {
    const mk = (url) => {
      const w = world(); w.bookingUrl = url
      w.step = { id: 'step-1', subject: 'Hello {{first_name}}', body: 'Book your call: {{discovery_booking_url}}' }
      const id = w.add('sending')
      for (const c of ['k1', 'k2']) w.rows.push({ id: uuid(), broadcast_id: id, contact_id: c, message_send_id: null, status: 'pending', batch_number: 1, retry_at: null })
      return { w, id }
    }
    const u = mk(null)
    const ru = await run.processChunk(u.w.deps, u.id)
    const unsetOk = u.w.sentTo.length === 0 && rowsOf(u.w, u.id).every((x) => x.status === 'skipped' && x.message_send_id)
      && u.w.sends.every((m) => m.skip_reason === 'booking_url_unset') && (ru.outcomes || {}).skipped_booking_url_unset === 2
    const URL_ = 'https://university.neuroprogeny.com/book/neuro-progeny/discovery-call'
    const s2 = mk(URL_)
    await run.processChunk(s2.w.deps, s2.id)
    const setOk = s2.w.sentTo.length === 2 && s2.w.sends.every((m) => m.status === 'sent' && String(m.body).includes(URL_) && !/discovery_booking_url/.test(String(m.body)))
    check('BN', unsetOk && setOk, { unsetOk, setOk, outcomes: ru.outcomes })
  }

  // BS and BR: the Klaviyo suppressions generator against a made-up fixture (no real address) (no selectors)
  {
    const f1 = 'Email,Suppression Reason,Date\r\n'
      + 'A@Example.test,Unsubscribed,2026-01-01\r\n'
      + 'b@example.test,HARD_BOUNCE,2026-01-02\r\n'
      + 'c@example.test,Marked as spam,2026-01-03\r\n'
      + 'd@example.test,Manually suppressed,2026-01-04\r\n'
      + 'e@example.test,,2026-01-05\r\n'
      + '" a@example.test ",UNSUBSCRIBE,2026-01-06\r\n'
      + 'a@example.test,Spam complaint,2026-01-07\r\n'
      + 'not-an-email,Unsubscribed,2026-01-08\r\n'
      + 'f@example.test,SUBSCRIBED,2026-01-09\r\n'
      + '"o\'brien@example.test","Unsubscribed, by link",2026-01-10\r\n'
    const f2 = '\uFEFF"Email Address","Email Marketing Consent"\ng@example.test,UNSUBSCRIBED\nb@example.test,Hard Bounce\n'
    const { list, counts } = kl.buildRows([{ name: 'f1.csv', text: f1 }, { name: 'f2.csv', text: f2 }])
    const got = list.map((x) => `${x.address}|${x.scope}|${x.reason}`)
    const want = ['a@example.test|all|complaint', 'a@example.test|marketing|unsubscribe', 'b@example.test|all|hard_bounce', 'c@example.test|all|complaint',
      'd@example.test|all|manual', 'e@example.test|all|manual', 'g@example.test|marketing|unsubscribe', "o'brien@example.test|marketing|unsubscribe"]
    check('BS', JSON.stringify(got) === JSON.stringify(want) && counts.read === 12 && counts.invalid_email === 1 && counts.not_a_suppression === 1
      && counts.duplicates === 2 && counts.to_insert === 8, { got, counts })
    const apply = kl.renderApply(list, counts, ['f1.csv', 'f2.csv'], 'T')
    const rb = kl.renderRollback(list, counts, ['f1.csv', 'f2.csv'], 'T')
    const code = (t) => t.replace(/--[^\n]*/g, '').replace(/on commit drop/g, '')
    const dml = (t) => [...new Set((code(t).match(/\b(insert\s+into|update|delete\s+from|truncate|drop|alter)\s+[\w.]+/gi) || []).map((x) => x.replace(/\s+/g, ' ').toLowerCase()))].sort()
    const rbDml = dml(rb), applyDml = dml(apply)
    const rbGrant = (code(rb).match(/insert into public\.consent_events[\s\S]*?;/) || [''])[0]
    const rbOk = JSON.stringify(rbDml) === JSON.stringify(['delete from public.suppressions', 'insert into public.consent_events'])
      && /s\.source = 'klaviyo_import_2026_12'/.test(code(rb)) && /s\.address = x\.address and s\.reason = x\.reason/.test(code(rb))
      && /s\.channel = 'email'/.test(code(rb)) && rb.includes("('o''brien@example.test', 'unsubscribe')")
      && /'granted'/.test(rbGrant) && /'klaviyo_suppressions_2026_12_rollback'/.test(rbGrant) && /where r\.still_latest and r\.prior_action = 'granted'/.test(rbGrant)
      && /ce\.evidence ->> 'batch' = 'klaviyo_suppressions_2026_12'/.test(code(rb))
    const applyOk = JSON.stringify(applyDml) === JSON.stringify(['insert into klaviyo_suppressions_in', 'insert into public.consent_events', 'insert into public.suppressions', 'update klaviyo_revoke_targets'])
      && /on conflict do nothing/.test(apply) && !/public\.contacts\s+(set|c\s+set)/.test(code(apply))
    check('BR', rbOk && applyOk, { rbDml, applyDml })

    // the revoke statement and the target table, as generated
    const ins = (code(apply).match(/insert into public\.consent_events[\s\S]*?;/) || [''])[0]
    const targets = (code(apply).match(/create temporary table klaviyo_revoke_targets[\s\S]*?;/) || [''])[0]
    const verifyAt = code(apply).indexOf("is distinct from 'marketing_revoked'"), commitAt = code(apply).lastIndexOf('commit;')
    // KA: occurred_at is the apply time; the Klaviyo date lives only in evidence; the latest event is checked before commit
    check('KA', /occurred_at\)\s*select/.test(ins) && /\),\s*v_now\s+from klaviyo_revoke_targets t/.test(ins) && /v_now timestamptz := now\(\);/.test(apply)
      && verifyAt > code(apply).indexOf(ins) && verifyAt < commitAt && /raise exception 'klaviyo suppressions: %/.test(apply), { ins })
    // KM: contacts matched by lower(btrim(email)) against the lowercased, trimmed export address
    check('KM', /join public\.contacts c on c\.org_id = v_org and lower\(btrim\(c\.email\)\) = x\.address/.test(targets)
      && apply.includes("('a@example.test', 'marketing', 'unsubscribe'") && !/'\s+a@example\.test/i.test(apply), { targets })
    // KD: one revoke per surviving contact, none where the latest marketing email event is already revoked
    check('KD', /group by sc\.id/.test(targets) && /where not t\.already_revoked;$/.test(ins.trim())
      && /set already_revoked = true\s+where \(public\.consent_state\(t\.survivor, 'email', 'marketing'\) ->> 'reason'\) = 'marketing_revoked'/.test(code(apply)), { ins })
    // KS: channel email, kind marketing, action revoked, this org only, source import
    check('KS', /select v_org, t\.survivor, t\.survivor_address, 'email', 'marketing', 'revoked', t\.basis, 'import',/.test(ins)
      && /c\.org_id = v_org/.test(targets) && /sc\.org_id = v_org/.test(targets) && /hub_resolve_contact\(c\.id\)/.test(targets), { ins })

    // KE: the engaged apply adds one tag to the matched survivors and removes nothing; the rollback removes that tag only
    const eg = kl.buildEngaged([{ name: 'e.csv', text: 'Email,Last Open\n " Q@Example.test ",2026-11-01\nq@example.test,2026-11-02\nnope,2026-11-03\nr@example.test,\n' }])
    const ea = code(kl.renderEngaged('apply', eg.list, eg.counts, ['e.csv'], 'T')), er = code(kl.renderEngaged('rollback', eg.list, eg.counts, ['e.csv'], 'T'))
    const eUpd = (ea.match(/update public\.contacts c[\s\S]*?;/g) || []), rUpd = (er.match(/update public\.contacts c[\s\S]*?;/g) || [])
    check('KE', JSON.stringify(eg.list) === JSON.stringify(['q@example.test', 'r@example.test']) && eg.counts.invalid_email === 1 && eg.counts.duplicates === 1
      && eUpd.length === 1 && /set tags = array_append\(coalesce\(c\.tags, '\{\}'::text\[\]\), 'klaviyo_engaged_2026_12'\)\s+from klaviyo_engaged_targets t\s+where c\.id = t\.id and not/.test(eUpd[0])
      && rUpd.length === 1 && /set tags = array_remove\(c\.tags, 'klaviyo_engaged_2026_12'\)\s+from klaviyo_engaged_targets t/.test(rUpd[0])
      && /lower\(btrim\(c\.email\)\) = x\.address/.test(ea) && /set_config\('app\.suppress_enrollment_trigger', 'on', true\)/.test(ea)
      && !/consent_events|public\.suppressions/.test(ea + er), { eUpd, rUpd })
  }

  // BE: the "Sensorium, engaged only" list is accepted as saved, is the everyone list plus one rule, and picks only
  // SNW contacts with an email and the engaged tag (no selector)
  {
    const ce = match.checkDefinition(kl.LIST_ENGAGED), cv = match.checkDefinition(kl.LIST_EVERYONE), cx = match.checkDefinition(kl.LIST_EXCLUDE)
    const F = (id, tags, email) => ({ contact_id: id, tags, email, brand: 'np', created_at: '2026-01-01T00:00:00Z' })
    const facts = [F('a', ['SNW', 'klaviyo_engaged_2026_12'], 'a@example.test'), F('b', ['SNW'], 'b@example.test'),
      F('c', ['klaviyo_engaged_2026_12'], 'c@example.test'), F('d', ['SNW', 'klaviyo_engaged_2026_12'], null)]
    const pick = (d) => match.members(d, facts, Date.now()).map((f) => f.contact_id).join(',')
    const oneApart = JSON.stringify(kl.LIST_ENGAGED.rules.slice(0, kl.LIST_EVERYONE.rules.length)) === JSON.stringify(kl.LIST_EVERYONE.rules)
      && kl.LIST_ENGAGED.rules.length === kl.LIST_EVERYONE.rules.length + 1
    check('BE', ce.ok && cv.ok && cx.ok && oneApart && pick(ce.definition) === 'a' && pick(cv.definition) === 'a,b', { ce: ce.ok, cv: cv.ok, oneApart, engaged: ce.ok && pick(ce.definition), everyone: cv.ok && pick(cv.definition) })
  }

  // BF: the end: no pending, released or deferred row left means sent (no selector)
  {
    const w = world(); const id = w.add('sending')
    await run.prepare(w.deps, { ...w.broadcasts.get(id), status: 'draft' }, people(2), [])
    await run.releaseNextBatch(w.deps, id)
    const r = await run.processChunk(w.deps, id)
    check('BF', r.finished === true && w.broadcasts.get(id).status === 'sent', r)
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
