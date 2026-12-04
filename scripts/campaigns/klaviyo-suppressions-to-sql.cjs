#!/usr/bin/env node
// scripts/campaigns/klaviyo-suppressions-to-sql.cjs
//
// Turns one or more Klaviyo CSV exports (suppressed profiles: unsubscribes, bounces, spam complaints, manual
// suppressions) into two SQL files for the Hub: an apply file that inserts them into public.suppressions for the
// Neuro Progeny org, and a rollback file that deletes exactly those rows again. No network, no database, no
// dependency: it reads the CSVs and writes text.
//
//   node scripts/campaigns/klaviyo-suppressions-to-sql.cjs --out <dir> [--name <prefix>] export1.csv [export2.csv ...]
//
// Writes <dir>/<prefix>-apply.sql and <dir>/<prefix>-rollback.sql (prefix default klaviyo-suppressions) and prints
// counts only, never an address. The output holds people's email addresses: it is refused inside this repository,
// and it is never committed.
//
// MAPPING (the reason column is whichever header names a suppression reason; see reasonColumn):
//   a value containing "unsub"                  scope marketing  reason unsubscribe
//   a value containing "bounce"                 scope all        reason hard_bounce
//   a value containing "spam" or "complain"     scope all        reason complaint
//   "subscribed" or "never subscribed"          skipped and counted (a profile export row, not a suppression)
//   anything else, or no reason column / blank  scope all        reason manual
// Rows with no valid email are skipped and counted. Addresses are lower(btrim(email)), the gate's form, and the same
// address with the same reason collapses to one row (two different reasons stay two rows, as the table allows).
// Each row is inserted with channel email and source klaviyo_import_2026_12, on conflict do nothing.
const fs = require('fs'), path = require('path')

const ROOT = path.resolve(__dirname, '..', '..')
const SOURCE = 'klaviyo_import_2026_12'
// the gate's email test (public.gate_check), on the lowercased and trimmed address
const VALID_EMAIL = /^[^@\s:]+@[^@\s]+\.[a-z]{2,}$/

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
  for (const test of [(x) => /suppress/.test(x) && /reason/.test(x), (x) => /reason/.test(x), (x) => /suppress/.test(x), (x) => /consent|status/.test(x)]) {
    const i = h.findIndex(test)
    if (i >= 0) return i
  }
  return -1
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

/** Every file's rows to the deduplicated insert list, with counts. Pure. */
function buildRows(files) {
  const counts = { files: files.length, read: 0, invalid_email: 0, not_a_suppression: 0, duplicates: 0, to_insert: 0, by_reason: {} }
  const seen = new Map()
  for (const f of files) {
    const rows = parseCsv(f.text)
    if (!rows.length) continue
    const [head, ...body] = rows
    const ei = emailColumn(head), ri = reasonColumn(head)
    if (ei < 0) throw new Error(`${f.name}: no email column in the header`)
    for (const r of body) {
      counts.read++
      const address = String(r[ei] ?? '').trim().toLowerCase()
      if (!VALID_EMAIL.test(address)) { counts.invalid_email++; continue }
      const m = ri >= 0 ? mapReason(r[ri]) : { scope: 'all', reason: 'manual' }
      if (!m) { counts.not_a_suppression++; continue }
      const key = `${address}|${m.reason}`
      if (seen.has(key)) { counts.duplicates++; continue }
      seen.set(key, { address, ...m })
    }
  }
  const list = [...seen.values()].sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : a.reason < b.reason ? -1 : 1))
  counts.to_insert = list.length
  for (const x of list) counts.by_reason[x.reason] = (counts.by_reason[x.reason] ?? 0) + 1
  return { list, counts }
}

const lit = (s) => `'${String(s).replace(/'/g, "''")}'`
const ORG_BLOCK = `  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'klaviyo suppressions: expected exactly one Neuro Progeny org, found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';`

function header(kind, names, counts, stamp) {
  return `-- klaviyo-suppressions ${kind}. Generated ${stamp} by scripts/campaigns/klaviyo-suppressions-to-sql.cjs from ${names.length} file(s): ${names.join(', ')}.
-- Rows read ${counts.read}; invalid email skipped ${counts.invalid_email}; not a suppression skipped ${counts.not_a_suppression};
-- duplicates collapsed ${counts.duplicates}; rows to insert ${counts.to_insert} (${Object.entries(counts.by_reason).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}).
-- CONTAINS EMAIL ADDRESSES. Never commit this file. Proposed for a go from Cameron or Shane, nonprod first; the coordinator applies it.
-- Changes public.suppressions only (source ${SOURCE}); no consent_events row and no contact is touched.
`
}

function renderApply(list, counts, names, stamp) {
  const values = list.map((x) => `    (${lit(x.address)}, ${lit(x.scope)}, ${lit(x.reason)})`).join(',\n')
  return `${header('APPLY', names, counts, stamp)}
begin;

do $kl$
declare v_org uuid; n int; v_lifted int; v_ins int;
  c_read constant int := ${counts.read}; c_invalid constant int := ${counts.invalid_email};
  c_notsup constant int := ${counts.not_a_suppression}; c_dupes constant int := ${counts.duplicates}; c_rows constant int := ${list.length};
begin
${ORG_BLOCK}
${list.length ? `
  create temporary table klaviyo_suppressions_in (address text, scope text, reason text) on commit drop;
  insert into klaviyo_suppressions_in (address, scope, reason) values
${values};

  -- addresses the Hub had suppressed for the same reason and later lifted (for example a new opt-in): reported, and
  -- suppressed again by this import, because Klaviyo's record is the reason for this file
  select count(*) into v_lifted from klaviyo_suppressions_in x
   where exists (select 1 from public.suppressions s where s.org_id = v_org and s.channel = 'email' and s.address = x.address
                  and s.reason = x.reason and s.lifted_at is not null)
     and not exists (select 1 from public.suppressions s where s.org_id = v_org and s.channel = 'email' and s.address = x.address
                      and s.reason = x.reason and s.lifted_at is null);

  insert into public.suppressions (org_id, channel, address, scope, reason, source)
  select v_org, 'email', lower(btrim(x.address)), x.scope, x.reason, '${SOURCE}' from klaviyo_suppressions_in x
  on conflict do nothing;
  get diagnostics v_ins = row_count;
` : `
  v_lifted := 0; v_ins := 0;
`}
  raise notice 'klaviyo suppressions: rows read %, invalid email skipped %, not a suppression skipped %, duplicates collapsed %, rows to insert %, inserted %, already present %, of which previously lifted in the Hub %',
    c_read, c_invalid, c_notsup, c_dupes, c_rows, v_ins, c_rows - v_ins, v_lifted;
end
$kl$;

commit;
`
}

function renderRollback(list, counts, names, stamp) {
  const values = list.map((x) => `    (${lit(x.address)}, ${lit(x.reason)})`).join(',\n')
  return `${header('ROLLBACK', names, counts, stamp)}-- Deletes only rows with source ${SOURCE} whose address and reason are in this file, in the Neuro Progeny org,
-- channel email. Rows that were already present when the apply ran have another source and are not touched.

begin;

do $rb$
declare v_org uuid; n int; v_del int;
begin
${ORG_BLOCK}
${list.length ? `
  delete from public.suppressions s
   using (values
${values}) as x(address, reason)
   where s.org_id = v_org and s.channel = 'email' and s.source = '${SOURCE}'
     and s.address = x.address and s.reason = x.reason;
  get diagnostics v_del = row_count;
` : `
  v_del := 0;
`}
  raise notice 'klaviyo suppressions rollback: rows deleted %', v_del;
end
$rb$;

commit;
`
}

function main(argv) {
  const args = argv.slice(2)
  let out = null, name = 'klaviyo-suppressions'
  const files = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out') out = args[++i]
    else if (args[i] === '--name') name = args[++i]
    else files.push(args[i])
  }
  if (!out || !files.length || !/^[A-Za-z0-9._-]{1,80}$/.test(name)) {
    console.error('usage: node scripts/campaigns/klaviyo-suppressions-to-sql.cjs --out <dir outside the repo> [--name <prefix>] export.csv [...]')
    process.exit(2)
  }
  const outDir = path.resolve(out)
  const rel = path.relative(ROOT, outDir)
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    console.error('refused: the output holds email addresses and must be written outside the repository')
    process.exit(2)
  }
  const input = files.map((f) => ({ name: path.basename(f), text: fs.readFileSync(f, 'utf8') }))
  const { list, counts } = buildRows(input)
  const stamp = new Date().toISOString()
  const names = input.map((f) => f.name)
  const applyPath = path.join(outDir, `${name}-apply.sql`), rollbackPath = path.join(outDir, `${name}-rollback.sql`)
  fs.writeFileSync(applyPath, renderApply(list, counts, names, stamp))
  fs.writeFileSync(rollbackPath, renderRollback(list, counts, names, stamp))
  console.log(JSON.stringify({ apply: applyPath, rollback: rollbackPath, ...counts }))
}

module.exports = { parseCsv, emailColumn, reasonColumn, mapReason, buildRows, renderApply, renderRollback, SOURCE }
if (require.main === module) main(process.argv)
