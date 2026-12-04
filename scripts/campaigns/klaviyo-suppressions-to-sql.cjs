#!/usr/bin/env node
// scripts/campaigns/klaviyo-suppressions-to-sql.cjs
//
// Turns Klaviyo CSV exports into proposal SQL for the Hub: an apply file and a rollback file, each one transaction,
// for the Neuro Progeny org. No network, no database, no dependency: it reads the CSVs and writes text. The SQL is
// applied only on a separate go, by the Hub chat; this script never runs it.
//
//   node scripts/campaigns/klaviyo-suppressions-to-sql.cjs --mode suppressions|engaged --out <dir>
//        [--name <prefix> | --apply-name <file.sql> --rollback-name <file.sql>] export1.csv [export2.csv ...]
//
// Writes <dir>/<prefix>-apply.sql and <dir>/<prefix>-rollback.sql (or the two names given) and prints counts only,
// never an address. The output holds people's email addresses: it is refused inside this repository, and it is never
// committed. Contact counts cannot come from here: matching to contacts happens inside the SQL at apply time, and the
// apply's final notice reports them.
//
// MODE suppressions (Klaviyo's suppressed profiles: unsubscribed, bounced, marked as spam, manual)
//   1. public.suppressions, one row per address and reason, source klaviyo_import_2026_12, on conflict do nothing.
//   2. consent_events: for every contact in the org whose lower(btrim(email)) is a suppressed address, resolved to its
//      surviving contact with public.hub_resolve_contact (the helpers' own resolution), one revoke: channel email,
//      kind marketing, source import, evidence.batch klaviyo_suppressions_2026_12 plus the Klaviyo reason and date as
//      exported. occurred_at is the APPLY time, never the Klaviyo date: the gate reads the latest event by occurred_at
//      then seq, and the bulk grant of Dec 3 2026 would beat any November date. A survivor whose latest marketing email
//      event is already revoked (public.consent_state) gets no new row. Before commit, every matched survivor must read
//      marketing_revoked through public.consent_state, or the apply raises and nothing is kept.
//   MAPPING (the reason column is whichever header names a suppression reason; see reasonColumn):
//     a value containing "unsub"               suppression marketing/unsubscribe   revoke basis unsubscribe
//     a value containing "bounce"              suppression all/hard_bounce         revoke basis bounce
//     a value containing "spam" or "complain"  suppression all/complaint           revoke basis complaint
//     "subscribed" or "never subscribed"       skipped and counted (a profile export row, not a suppression)
//     anything else, or blank / no column      suppression all/manual              revoke basis admin
//   One survivor matched by several rows gets one revoke, basis by severity: complaint, bounce, unsubscribe, admin.
//   ROLLBACK: deletes the suppressions rows by source and this file's address and reason. consent_events is
//   append-only (trigger consent_events_append_only refuses update and delete), so a revoke cannot be deleted: the
//   rollback appends one compensating grant per revoke of this batch that is still the survivor's latest event,
//   restoring the grant that event replaced (its basis and text_shown, source import, evidence naming both events).
//   A revoke with no earlier grant, or one already followed by a newer event, is left as it is and counted.
//
// MODE engaged (Klaviyo's engaged profiles: people who opened or clicked)
//   Adds the tag klaviyo_engaged_2026_12 to contacts.tags of every surviving contact in the org whose email is in the
//   export, with array_append, leaving every other tag alone; nothing about consent. The rollback removes that tag
//   only (array_remove), only from the contacts this file names. Both run with app.suppress_enrollment_trigger on,
//   the merge's own switch, so adding a tag raises no entry event. It also prints the smart list definition for
//   "Sensorium, engaged only". Being on that list never overrides the gate: an engaged, suppressed person is denied.
const fs = require('fs'), path = require('path')

const ROOT = path.resolve(__dirname, '..', '..')
const SOURCE = 'klaviyo_import_2026_12'
const REVOKE_BATCH = 'klaviyo_suppressions_2026_12'
const ENGAGED_TAG = 'klaviyo_engaged_2026_12'
// the gate's email test (public.gate_check), on the lowercased and trimmed address
const VALID_EMAIL = /^[^@\s:]+@[^@\s]+\.[a-z]{2,}$/
const BASIS_OF = { unsubscribe: 'unsubscribe', hard_bounce: 'bounce', complaint: 'complaint', manual: 'admin' }
const SEVERITY = ['complaint', 'bounce', 'unsubscribe', 'admin']

/** Smart list definitions for the runbook: both one rule apart, Check contact details is the broadcast's exclude list. */
const LIST_EVERYONE = { match: 'all', rules: [{ field: 'tags', op: 'any', value: ['SNW'] }, { field: 'has_email', op: 'is', value: true }] }
const LIST_ENGAGED = { match: 'all', rules: [...LIST_EVERYONE.rules, { field: 'tags', op: 'any', value: [ENGAGED_TAG] }] }
const LIST_EXCLUDE = { match: 'all', rules: [{ field: 'tags', op: 'any', value: ['Check contact details'] }] }

/** RFC 4180 CSV: quoted fields, doubled quotes, commas and newlines inside quotes, CRLF, a leading BOM. */
function parseCsv(text) {
  const s = String(text).replace(/^﻿/, '')
  const rows = []
  let row = [], field = '', q = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (q) {
      if (ch === '"' && s[i + 1] === '"') { field += '"'; i++ }
      else if (ch === '"') q = false
      else field += ch
    } else if (ch === '"') q = true
    else if (ch === ',') { row.push(field); field = '' }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++
      row.push(field); field = ''
      if (row.some((f) => f !== '')) rows.push(row)
      row = []
    } else field += ch
  }
  row.push(field)
  if (row.some((f) => f !== '')) rows.push(row)
  return rows
}

const norm = (h) => String(h || '').trim().toLowerCase()
/** The email column: "Email", "Email Address", or else the first header that mentions email and not consent. */
function emailColumn(headers) {
  const h = headers.map(norm)
  let i = h.findIndex((x) => x === 'email' || x === 'email address' || x === '$email')
  if (i < 0) i = h.findIndex((x) => x.includes('email') && !/consent|suppress|reason|status/.test(x))
  return i
}
/** The reason column: a suppression reason, else a suppression column, else a consent or status column. */
function reasonColumn(headers) {
  const h = headers.map(norm)
  for (const test of [(x) => /suppress/.test(x) && /reason/.test(x), (x) => /reason/.test(x), (x) => /suppress/.test(x) && !/date|time|_at$| at$/.test(x), (x) => /consent|status/.test(x) && !/date|time/.test(x)]) {
    const i = h.findIndex(test)
    if (i >= 0) return i
  }
  return -1
}
/** The Klaviyo date column, if any: kept as exported, for evidence only. */
function dateColumn(headers) {
  const h = headers.map(norm)
  return h.findIndex((x) => /date|time|_at$| at$/.test(x) && !x.includes('email'))
}

/** A Klaviyo reason value to { scope, reason }, or null for a value that is not a suppression. */
function mapReason(raw) {
  const v = norm(raw).replace(/[_-]+/g, ' ')
  if (/^(subscribed|never subscribed)$/.test(v)) return null
  if (v.includes('unsub')) return { scope: 'marketing', reason: 'unsubscribe' }
  if (v.includes('bounce')) return { scope: 'all', reason: 'hard_bounce' }
  if (v.includes('spam') || v.includes('complain')) return { scope: 'all', reason: 'complaint' }
  return { scope: 'all', reason: 'manual' }
}
const normAddress = (raw) => String(raw ?? '').trim().toLowerCase()

/** Every file's rows to the deduplicated insert list, with counts. Pure. */
function buildRows(files) {
  const counts = { files: files.length, read: 0, invalid_email: 0, not_a_suppression: 0, duplicates: 0, to_insert: 0, addresses: 0, by_reason: {} }
  const seen = new Map()
  for (const f of files) {
    const rows = parseCsv(f.text)
    if (!rows.length) continue
    const [head, ...body] = rows
    const ei = emailColumn(head), ri = reasonColumn(head), di = dateColumn(head)
    if (ei < 0) throw new Error(`${f.name}: no email column in the header`)
    for (const r of body) {
      counts.read++
      const address = normAddress(r[ei])
      if (!VALID_EMAIL.test(address)) { counts.invalid_email++; continue }
      const m = ri >= 0 ? mapReason(r[ri]) : { scope: 'all', reason: 'manual' }
      if (!m) { counts.not_a_suppression++; continue }
      const key = `${address}|${m.reason}`
      if (seen.has(key)) { counts.duplicates++; continue }
      seen.set(key, { address, ...m, basis: BASIS_OF[m.reason], klaviyo_reason: ri >= 0 ? String(r[ri] ?? '').trim() : '', klaviyo_date: di >= 0 ? String(r[di] ?? '').trim() : '' })
    }
  }
  const list = [...seen.values()].sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : a.reason < b.reason ? -1 : 1))
  counts.to_insert = list.length
  counts.addresses = new Set(list.map((x) => x.address)).size
  for (const x of list) counts.by_reason[x.reason] = (counts.by_reason[x.reason] ?? 0) + 1
  return { list, counts }
}

/** Engaged export rows to a deduplicated address list, with counts. Pure. */
function buildEngaged(files) {
  const counts = { files: files.length, read: 0, invalid_email: 0, duplicates: 0, addresses: 0 }
  const seen = new Set()
  for (const f of files) {
    const rows = parseCsv(f.text)
    if (!rows.length) continue
    const [head, ...body] = rows
    const ei = emailColumn(head)
    if (ei < 0) throw new Error(`${f.name}: no email column in the header`)
    for (const r of body) {
      counts.read++
      const address = normAddress(r[ei])
      if (!VALID_EMAIL.test(address)) { counts.invalid_email++; continue }
      if (seen.has(address)) { counts.duplicates++; continue }
      seen.add(address)
    }
  }
  const list = [...seen].sort()
  counts.addresses = list.length
  return { list, counts }
}

const lit = (s) => `'${String(s).replace(/'/g, "''")}'`
const ORG_BLOCK = `  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'klaviyo: expected exactly one Neuro Progeny org, found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';`

function header(kind, names, counts, stamp, what) {
  return `-- ${kind}. Generated ${stamp} by scripts/campaigns/klaviyo-suppressions-to-sql.cjs from ${names.length} file(s): ${names.join(', ')}.
-- Counts from the files: ${Object.entries(counts).filter(([k]) => k !== 'by_reason').map(([k, v]) => `${k} ${v}`).join(', ')}${counts.by_reason ? ` (${Object.entries(counts.by_reason).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'})` : ''}.
-- Contact counts come from this file's own notice at apply time; the generator cannot see the database.
-- CONTAINS EMAIL ADDRESSES. Never commit this file. Proposal SQL for a go from Cameron or Shane, nonprod first; the Hub chat applies it.
-- ${what}
`
}

// ── suppressions mode ──
// the match: contacts in the org by lower(btrim(email)), resolved to the surviving contact the gate reads
const KS_TARGETS = `  create temporary table klaviyo_revoke_targets on commit drop as
  select sc.id as survivor, lower(btrim(sc.email)) as survivor_address,
         array_agg(distinct c.id) as matched_ids,
         array_agg(distinct x.klaviyo_reason) filter (where x.klaviyo_reason <> '') as klaviyo_reasons,
         array_agg(distinct x.klaviyo_date) filter (where x.klaviyo_date <> '') as klaviyo_dates,
         (array_agg(x.basis order by array_position(array['complaint','bounce','unsubscribe','admin'], x.basis)))[1] as basis,
         false as already_revoked
    from klaviyo_suppressions_in x
    join public.contacts c on c.org_id = v_org and lower(btrim(c.email)) = x.address
    join public.contacts sc on sc.id = public.hub_resolve_contact(c.id) and sc.org_id = v_org
   group by sc.id, sc.email;
  update klaviyo_revoke_targets t set already_revoked = true
   where (public.consent_state(t.survivor, 'email', 'marketing') ->> 'reason') = 'marketing_revoked';`
const KS_INSERT = `  insert into public.consent_events (org_id, contact_id, address, channel, kind, action, basis, source, evidence, occurred_at)
  select v_org, t.survivor, t.survivor_address, 'email', 'marketing', 'revoked', t.basis, 'import',
         jsonb_build_object('batch', '${REVOKE_BATCH}', 'klaviyo_reasons', coalesce(to_jsonb(t.klaviyo_reasons), '[]'::jsonb),
                            'klaviyo_dates', coalesce(to_jsonb(t.klaviyo_dates), '[]'::jsonb), 'matched_contact_ids', to_jsonb(t.matched_ids)),
         v_now
    from klaviyo_revoke_targets t
   where not t.already_revoked;`
const KS_VERIFY = `  -- every matched survivor must now read revoked through the gate's own helper, or nothing is kept
  select count(*) into v_bad from klaviyo_revoke_targets t
   where (public.consent_state(t.survivor, 'email', 'marketing') ->> 'reason') is distinct from 'marketing_revoked';
  if v_bad > 0 then raise exception 'klaviyo suppressions: % matched contact(s) do not read marketing_revoked after the apply; nothing kept', v_bad; end if;`

function renderApply(list, counts, names, stamp) {
  const values = list.map((x) => `    (${lit(x.address)}, ${lit(x.scope)}, ${lit(x.reason)}, ${lit(x.basis)}, ${lit(x.klaviyo_reason)}, ${lit(x.klaviyo_date)})`).join(',\n')
  return `${header('klaviyo-suppressions APPLY', names, counts, stamp, `Writes public.suppressions (source ${SOURCE}) and consent_events revokes (evidence.batch ${REVOKE_BATCH}, occurred_at = apply time). No contact row is touched.`)}
begin;

do $kl$
declare v_org uuid; n int; v_lifted int := 0; v_sup int := 0; v_matched int := 0; v_survivors int := 0; v_rev int := 0;
  v_already int := 0; v_nocontact int := 0; v_bad int := 0;
  -- apply time: the revoke must sort after the Dec 3 2026 grant, so it never carries the Klaviyo date
  v_now timestamptz := now();
  c_read constant int := ${counts.read}; c_invalid constant int := ${counts.invalid_email};
  c_notsup constant int := ${counts.not_a_suppression}; c_rows constant int := ${list.length}; c_addr constant int := ${counts.addresses};
begin
${ORG_BLOCK}
${list.length ? `
  create temporary table klaviyo_suppressions_in (address text, scope text, reason text, basis text, klaviyo_reason text, klaviyo_date text) on commit drop;
  insert into klaviyo_suppressions_in (address, scope, reason, basis, klaviyo_reason, klaviyo_date) values
${values};

  -- 1. address-level suppressions: block the address itself, also for a contact created later
  -- (addresses the Hub had suppressed for the same reason and later lifted are counted, and suppressed again)
  select count(*) into v_lifted from klaviyo_suppressions_in x
   where exists (select 1 from public.suppressions s where s.org_id = v_org and s.channel = 'email' and s.address = x.address
                  and s.reason = x.reason and s.lifted_at is not null)
     and not exists (select 1 from public.suppressions s where s.org_id = v_org and s.channel = 'email' and s.address = x.address
                      and s.reason = x.reason and s.lifted_at is null);
  insert into public.suppressions (org_id, channel, address, scope, reason, source)
  select v_org, 'email', x.address, x.scope, x.reason, '${SOURCE}' from klaviyo_suppressions_in x
  on conflict do nothing;
  get diagnostics v_sup = row_count;

  -- 2. consent revokes, one per surviving contact
${KS_TARGETS}
  select count(*), coalesce(sum(cardinality(matched_ids)), 0), count(*) filter (where already_revoked)
    into v_survivors, v_matched, v_already from klaviyo_revoke_targets;
  select count(distinct x.address) into v_nocontact from klaviyo_suppressions_in x
   where not exists (select 1 from public.contacts c where c.org_id = v_org and lower(btrim(c.email)) = x.address);
${KS_INSERT}
  get diagnostics v_rev = row_count;

${KS_VERIFY}
` : ''}
  raise notice 'klaviyo suppressions: rows read %, invalid %, not a suppression %, suppression rows %, addresses suppressed %, suppression rows inserted % (already present %, previously lifted in the Hub %), contacts matched %, surviving contacts %, revokes written %, already revoked %, addresses with no contact in the org %',
    c_read, c_invalid, c_notsup, c_rows, c_addr, v_sup, c_rows - v_sup, v_lifted, v_matched, v_survivors, v_rev, v_already, v_nocontact;
end
$kl$;

commit;
`
}

// the revoke rollback: append-only ledger, so a compensating grant restores the grant each revoke replaced
const KS_ROLLBACK_REVOKES = `  create temporary table klaviyo_rollback on commit drop as
  select e.id as revoke_id, e.survivor as contact_id, e.address,
         (public.consent_state(e.survivor, 'email', 'marketing') ->> 'event_id')::uuid = e.id as still_latest,
         p.id as prior_id, p.action as prior_action, p.basis as prior_basis, p.text_shown as prior_text
    from (select ce.*, public.hub_resolve_contact(ce.contact_id) as survivor from public.consent_events ce
           where ce.org_id = v_org and ce.contact_id is not null and ce.channel = 'email' and ce.kind = 'marketing'
             and ce.action = 'revoked' and ce.source = 'import' and ce.evidence ->> 'batch' = '${REVOKE_BATCH}') e
    left join lateral (
      select q.id, q.action, q.basis, q.text_shown from public.consent_events q
       where q.contact_id in (select public.hub_contact_family(e.survivor)) and q.channel = 'email' and q.kind = 'marketing'
         and (q.occurred_at, q.seq) < (e.occurred_at, e.seq)
       order by q.occurred_at desc, q.seq desc limit 1) p on true;
  insert into public.consent_events (org_id, contact_id, address, channel, kind, action, basis, source, text_shown, evidence, occurred_at)
  select v_org, r.contact_id, r.address, 'email', 'marketing', 'granted', r.prior_basis, 'import', r.prior_text,
         jsonb_build_object('batch', '${REVOKE_BATCH}_rollback', 'reverses_event_id', r.revoke_id, 'restores_event_id', r.prior_id), now()
    from klaviyo_rollback r
   where r.still_latest and r.prior_action = 'granted';`

function renderRollback(list, counts, names, stamp) {
  const values = list.map((x) => `    (${lit(x.address)}, ${lit(x.reason)})`).join(',\n')
  return `${header('klaviyo-suppressions ROLLBACK', names, counts, stamp, `Deletes the suppressions rows with source ${SOURCE} and this file's address and reason. consent_events is append-only, so each revoke of batch ${REVOKE_BATCH} that is still the latest event gets a compensating grant restoring the grant it replaced; nothing in consent_events is deleted or edited.`)}
begin;

do $rb$
declare v_org uuid; n int; v_del int := 0; v_restored int := 0; v_noprior int := 0; v_superseded int := 0; v_bad int := 0;
begin
${ORG_BLOCK}
${list.length ? `
  delete from public.suppressions s
   using (values
${values}) as x(address, reason)
   where s.org_id = v_org and s.channel = 'email' and s.source = '${SOURCE}'
     and s.address = x.address and s.reason = x.reason;
  get diagnostics v_del = row_count;
` : ''}
${KS_ROLLBACK_REVOKES}
  get diagnostics v_restored = row_count;
  select count(*) filter (where still_latest and prior_action is distinct from 'granted'), count(*) filter (where not still_latest)
    into v_noprior, v_superseded from klaviyo_rollback;
  select count(*) into v_bad from klaviyo_rollback r
   where r.still_latest and r.prior_action = 'granted'
     and (public.consent_state(r.contact_id, 'email', 'marketing') ->> 'reason') is distinct from 'marketing_granted';
  if v_bad > 0 then raise exception 'klaviyo suppressions rollback: % contact(s) do not read marketing_granted after the rollback; nothing kept', v_bad; end if;
  raise notice 'klaviyo suppressions rollback: suppression rows deleted %, revokes restored by a compensating grant %, left revoked (no earlier grant) %, left as is (a newer event follows) %',
    v_del, v_restored, v_noprior, v_superseded;
end
$rb$;

commit;
`
}

// ── engaged mode ──
const KE_TARGETS = `  create temporary table klaviyo_engaged_targets on commit drop as
  select distinct sc.id
    from klaviyo_engaged_in x
    join public.contacts c on c.org_id = v_org and lower(btrim(c.email)) = x.address
    join public.contacts sc on sc.id = public.hub_resolve_contact(c.id) and sc.org_id = v_org;`
const KE_UPDATE = `  update public.contacts c set tags = array_append(coalesce(c.tags, '{}'::text[]), '${ENGAGED_TAG}')
    from klaviyo_engaged_targets t
   where c.id = t.id and not (coalesce(c.tags, '{}'::text[]) @> array['${ENGAGED_TAG}']);`
const KE_REMOVE = `  update public.contacts c set tags = array_remove(c.tags, '${ENGAGED_TAG}')
    from klaviyo_engaged_targets t
   where c.id = t.id and coalesce(c.tags, '{}'::text[]) @> array['${ENGAGED_TAG}'];`

function renderEngaged(kind, list, counts, names, stamp) {
  const apply = kind === 'apply'
  const values = list.map((a) => `    (${lit(a)})`).join(',\n')
  return `${header(`klaviyo-engaged ${apply ? 'APPLY' : 'ROLLBACK'}`, names, counts, stamp, apply
    ? `Adds the tag ${ENGAGED_TAG} to contacts.tags of the surviving contacts with these emails, leaving every other tag alone. Nothing about consent.`
    : `Removes the tag ${ENGAGED_TAG} only, only from the surviving contacts with these emails (the tag name is used by nothing else).`)}
begin;

do $ke$
declare v_org uuid; n int; v_tagged int := 0; v_already int := 0; v_targets int := 0; v_nocontact int := 0;
  c_read constant int := ${counts.read}; c_invalid constant int := ${counts.invalid_email};
begin
${ORG_BLOCK}
  -- the merge's own switch: adding or removing this tag raises no entry event and enrolls nobody
  perform set_config('app.suppress_enrollment_trigger', 'on', true);
${list.length ? `
  create temporary table klaviyo_engaged_in (address text) on commit drop;
  insert into klaviyo_engaged_in (address) values
${values};
${KE_TARGETS}
  select count(*) into v_targets from klaviyo_engaged_targets;
  select count(*) into v_nocontact from klaviyo_engaged_in x
   where not exists (select 1 from public.contacts c where c.org_id = v_org and lower(btrim(c.email)) = x.address);
${apply ? `  select count(*) into v_already from klaviyo_engaged_targets t join public.contacts c on c.id = t.id
   where coalesce(c.tags, '{}'::text[]) @> array['${ENGAGED_TAG}'];
${KE_UPDATE}` : KE_REMOVE}
  get diagnostics v_tagged = row_count;
` : ''}
${apply ? `  raise notice 'klaviyo engaged apply: rows read %, invalid %, contacts matched %, contacts tagged %, already tagged %, addresses with no contact in the org %',
    c_read, c_invalid, v_targets, v_tagged, v_already, v_nocontact;` : `  raise notice 'klaviyo engaged rollback: rows read %, invalid %, contacts matched %, tag removed from %, addresses with no contact in the org %',
    c_read, c_invalid, v_targets, v_tagged, v_nocontact;`}
end
$ke$;

commit;
`
}

function main(argv) {
  const args = argv.slice(2)
  let out = null, name = null, applyName = null, rollbackName = null, mode = 'suppressions'
  const files = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out') out = args[++i]
    else if (args[i] === '--name') name = args[++i]
    else if (args[i] === '--apply-name') applyName = args[++i]
    else if (args[i] === '--rollback-name') rollbackName = args[++i]
    else if (args[i] === '--mode') mode = args[++i]
    else files.push(args[i])
  }
  const okName = (s) => /^[A-Za-z0-9._-]{1,120}$/.test(s)
  if (!name) name = mode === 'engaged' ? 'klaviyo-engaged' : 'klaviyo-suppressions'
  applyName = applyName || `${name}-apply.sql`; rollbackName = rollbackName || `${name}-rollback.sql`
  if (!out || !files.length || !['suppressions', 'engaged'].includes(mode) || ![name, applyName, rollbackName].every(okName)) {
    console.error('usage: node scripts/campaigns/klaviyo-suppressions-to-sql.cjs --mode suppressions|engaged --out <dir outside the repo> [--name <prefix> | --apply-name <f> --rollback-name <f>] export.csv [...]')
    process.exit(2)
  }
  const outDir = path.resolve(out)
  const rel = path.relative(ROOT, outDir)
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    console.error('refused: the output holds email addresses and must be written outside the repository')
    process.exit(2)
  }
  const input = files.map((f) => ({ name: path.basename(f), text: fs.readFileSync(f, 'utf8') }))
  const stamp = new Date().toISOString()
  const names = input.map((f) => f.name)
  const applyPath = path.join(outDir, applyName), rollbackPath = path.join(outDir, rollbackName)
  if (mode === 'engaged') {
    const { list, counts } = buildEngaged(input)
    fs.writeFileSync(applyPath, renderEngaged('apply', list, counts, names, stamp))
    fs.writeFileSync(rollbackPath, renderEngaged('rollback', list, counts, names, stamp))
    console.log(JSON.stringify({ mode, apply: applyPath, rollback: rollbackPath, ...counts }))
    console.log(`smart list "Sensorium, engaged only": ${JSON.stringify(LIST_ENGAGED)}; exclude list on the broadcast: ${JSON.stringify(LIST_EXCLUDE)}`)
    return
  }
  const { list, counts } = buildRows(input)
  fs.writeFileSync(applyPath, renderApply(list, counts, names, stamp))
  fs.writeFileSync(rollbackPath, renderRollback(list, counts, names, stamp))
  console.log(JSON.stringify({ mode, apply: applyPath, rollback: rollbackPath, ...counts }))
}

module.exports = { parseCsv, emailColumn, reasonColumn, dateColumn, mapReason, buildRows, buildEngaged, renderApply, renderRollback, renderEngaged,
  SOURCE, REVOKE_BATCH, ENGAGED_TAG, LIST_EVERYONE, LIST_ENGAGED, LIST_EXCLUDE }
if (require.main === module) main(process.argv)
