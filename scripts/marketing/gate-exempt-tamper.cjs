#!/usr/bin/env node
// scripts/marketing/gate-exempt-tamper.cjs   (hub_260: a campaign marked cap_exempt skips the frequency cap)
//
// Reads supabase/migrations/hub_260_campaign_cap_exempt.sql and src/lib/campaigns/broadcasts/backing.ts. There is no
// database here, so the checks work on the migration's own text, the way scripts/marketing/gate-cap-tamper.cjs does
// for hub_243: they pull out the campaign lookup and the cap condition from the new gate_check and evaluate them for
// each case, and prove by md5 that nothing else in the function changed and that the rollback restores the hub_243
// definition exactly. Checks, from intent (Cameron, Dec 4 2026: the whole Choose Your Year sequence is exempt; the
// Sensorium Dec 9 broadcast is not):
//   X_EXEMPT_AT_CAP   a campaign with cap_exempt true sends at the cap: the cap is skipped, live and dry run
//   X_PLAIN_HELD      a campaign with cap_exempt false or null, and a send with no campaign, is capped, live and dry
//                     run (a real contact); the hub_243 test-contact dry-run exemption is unchanged
//   X_LOOKUP_SCOPED   the flag is read from the send's own campaign in the contact's own org, never another
//   X_COLUMN          the column is boolean, default false, so every existing campaign reads not exempt
//   X_BROADCAST       a broadcast's backing campaign is never made exempt: nothing in src sets cap_exempt
//   X_UNCHANGED       undoing only the hub_260 lines gives back the hub_243 definition (md5 0436c63f...)
//   X_ROLLBACK        the commented rollback is the hub_243 definition exactly, the apply guard checks for it, and the
//                     column is dropped only after the function is restored
//
//   noexempt         the cap condition ignores v_cap_exempt                          {X_EXEMPT_AT_CAP}
//   exemptall        the lookup reads true for every campaign                       {X_PLAIN_HELD}
//   otherorg         the lookup is not limited to the contact's org                 {X_LOOKUP_SCOPED}
//   defaulttrue      the column defaults to true                                     {X_COLUMN}
//   broadcastexempt  createBroadcast marks its backing campaign exempt              {X_BROADCAST}
//   otherchange      another line of the gate changes (quiet hours)                  {X_UNCHANGED}
//   badrollback      the rollback text drifts from the hub_243 definition            {X_ROLLBACK}
// TAMPER=1 reddens the sum (7).
const fs = require('fs'), path = require('path'), crypto = require('crypto')
const H = require('../agent/lib/harness.cjs')

const FILE = 'supabase/migrations/hub_260_campaign_cap_exempt.sql'
const BACKING = 'src/lib/campaigns/broadcasts/backing.ts'
const OLD_MD5 = '0436c63f63ea95dca52aef90101bb421'   // the hub_243 definition, its own read-back value
const OLD_CAP_IF = "    if p_kind = 'marketing' and not (v_mode = 'dry_run' and v_test_contact) then"
const DECLARE = '  v_cap_exempt boolean := false;  -- HUB_260'
const BLOCK_START = '    -- HUB_260: a campaign marked cap_exempt'

const TAMPERS = {
  noexempt: [[FILE, " and not (v_mode = 'dry_run' and v_test_contact) and not v_cap_exempt then", " and not (v_mode = 'dry_run' and v_test_contact) then"]],
  exemptall: [[FILE, 'select coalesce(f.cap_exempt, false) into v_cap_exempt', 'select true into v_cap_exempt']],
  otherorg: [[FILE, 'where f.id = p_campaign and f.org_id = c.org_id;', 'where f.id = p_campaign;']],
  defaulttrue: [[FILE, 'add column if not exists cap_exempt boolean default false;', 'add column if not exists cap_exempt boolean default true;']],
  broadcastexempt: [[BACKING, "status: 'draft', live_enabled: false, created_by: userId,", "status: 'draft', live_enabled: false, cap_exempt: true, created_by: userId,"]],
  otherchange: [[FILE, "\n    v_start := (pol ->> 'quiet_start')::time;", "\n    v_start := '00:00'::time;"]],
  badrollback: [[FILE, '-- ROLLBACK BEGIN\n-- CREATE OR REPLACE FUNCTION public.gate_check(', '-- ROLLBACK BEGIN\n-- CREATE OR REPLACE FUNCTION public.gate_check (']],
}
const RED_OF = { noexempt: ['X_EXEMPT_AT_CAP'], exemptall: ['X_PLAIN_HELD'], otherorg: ['X_LOOKUP_SCOPED'], defaulttrue: ['X_COLUMN'],
  broadcastexempt: ['X_BROADCAST'], otherchange: ['X_UNCHANGED'], badrollback: ['X_ROLLBACK'] }
const sel = process.env.TAMPER || ''
const active = sel === '1' ? Object.keys(RED_OF) : sel ? sel.split(',') : []
for (const t of active) if (!RED_OF[t]) { console.error(`unknown selector ${t}`); process.exit(2) }

const read = (rel) => {
  let s = fs.readFileSync(path.join(H.ROOT, rel), 'utf8').replace(/\r\n/g, '\n')
  for (const t of active) for (const [file, from, to] of TAMPERS[t]) {
    if (file !== rel) continue
    if (!s.includes(from)) { console.error(`dead anchor: ${t}`); process.exit(2) }
    s = s.split(from).join(to)
  }
  return s
}
const sql = read(FILE)
const backing = read(BACKING)
const md5 = (s) => crypto.createHash('md5').update(s, 'utf8').digest('hex')

// the new definition (uncommented) and the rollback (commented) as pg_get_functiondef prints them
const start = sql.indexOf('\nCREATE OR REPLACE FUNCTION public.gate_check(')
const end = sql.indexOf('end $function$;', start)
const NEW = start > 0 && end > 0 ? sql.slice(start + 1, end) + 'end $function$\n' : ''
const rb = /-- ROLLBACK BEGIN\n([\s\S]*?)-- ROLLBACK END/.exec(sql)
const ROLLBACK = rb ? rb[1].split('\n').filter((l, i, a) => i < a.length - 1).map((l) => l.replace(/^-- ?/, '')).join('\n').replace(/;$/, '') + '\n' : ''

// the parts of step 5: the campaign lookup and the cap condition
const lines = NEW.split('\n')
const blockAt = lines.findIndex((l) => l.startsWith(BLOCK_START))
const capAt = lines.findIndex((l) => l.trim().startsWith('select count(*) into v_n'))
const capIf = capAt > 0 ? lines[capAt - 1] : ''
const lookupIfAt = lines.findIndex((l, i) => i > blockAt && blockAt >= 0 && /^\s*if .*p_campaign is not null then$/.test(l))
const lookupEndAt = lookupIfAt >= 0 ? lines.findIndex((l, i) => i > lookupIfAt && l.trim() === 'end if;') : -1
const lookup = lookupIfAt >= 0 && lookupEndAt > 0 ? lines.slice(lookupIfAt + 1, lookupEndAt).join('\n') : ''

function sqlCond(line, names) {
  const m = /^\s*if (.*) then$/.exec(line)
  if (!m) return () => true
  const js = m[1].replace(/\bis not null\b/g, '!== null').replace(/\band\b/g, '&&').replace(/\bor\b/g, '||').replace(/\bnot\b/g, '!').replace(/ = /g, ' === ')
  try { return new Function(...names, `return (${js})`) } catch { return () => true }
}
const capCond = sqlCond(capIf, ['p_kind', 'v_mode', 'v_test_contact', 'v_cap_exempt'])
const lookupGuard = sqlCond(lookupIfAt >= 0 ? lines[lookupIfAt] : '', ['p_kind', 'p_campaign'])
// what the lookup assigns for a campaign row (null when the row is missing), then the coalesce after it
function exemptFor(row) {
  const sel = /select (.*) into v_cap_exempt/.exec(lookup)
  if (!sel) return null
  let v
  if (sel[1] === 'coalesce(f.cap_exempt, false)') v = row ? (row.cap_exempt ?? false) : null
  else if (sel[1] === 'true') v = row ? true : null
  else return 'unknown'
  if (/v_cap_exempt := coalesce\(v_cap_exempt, false\);/.test(lookup)) v = v ?? false
  return v
}
// a send: runs the lookup when its guard holds, then the cap condition
function capped({ mode, testContact = false, campaign = 'C', row }) {
  let ex = false
  if (lookupGuard('marketing', campaign)) ex = exemptFor(campaign ? row : undefined)
  if (ex === 'unknown' || ex === null) ex = false
  return !!capCond('marketing', mode, testContact, ex)
}

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })

check('X_EXEMPT_AT_CAP', NEW && capped({ mode: 'live', row: { cap_exempt: true } }) === false && capped({ mode: 'dry_run', row: { cap_exempt: true } }) === false,
  { capIf: capIf.trim() })
// the value read for a campaign that is not marked, then what the cap does with it, so one wrong part never hides another
check('X_PLAIN_HELD', NEW && exemptFor({ cap_exempt: false }) === false && exemptFor({ cap_exempt: null }) === false && exemptFor(undefined) === false
  && ['live', 'dry_run'].every((mode) => capped({ mode, row: { cap_exempt: false } }) && capped({ mode, row: { cap_exempt: null } })
  && capped({ mode, row: undefined }) && capped({ mode, campaign: null }))
  && capped({ mode: 'dry_run', testContact: true, row: { cap_exempt: false } }) === false && capped({ mode: 'live', testContact: true, row: { cap_exempt: false } }) === true,
  { lookup, capIf: capIf.trim() })
check('X_LOOKUP_SCOPED', /from public\.funnel_campaigns f where f\.id = p_campaign and f\.org_id = c\.org_id;/.test(lookup), lookup)
check('X_COLUMN', /\nalter table public\.funnel_campaigns add column if not exists cap_exempt boolean default false;\n/.test(sql),
  /alter table public\.funnel_campaigns add column[^\n]*/.exec(sql)?.[0])
{
  // nothing in src sets the flag (a write is cap_exempt followed by : or =), the backing campaign insert included; only the documented update statement does
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])
  const hits = walk(path.join(H.ROOT, 'src')).filter((f) => /\.tsx?$/.test(f))
    .filter((f) => /['"]?\bcap_exempt\b['"]?\s*[:=]/.test(path.relative(H.ROOT, f) === BACKING ? backing : fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(H.ROOT, f))
  check('X_BROADCAST', hits.length === 0, hits)
}
// X_UNCHANGED: drop the declare line and the hub_260 block, put back the hub_243 cap line: the hub_243 definition
{
  const out = []
  let ok = blockAt > 0, skipping = false
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if (l === DECLARE) continue
    if (l.startsWith(BLOCK_START)) { skipping = true; continue }
    if (skipping) { if (lines[i + 1] && lines[i + 1].trim().startsWith('select count(*) into v_n')) { out.push(OLD_CAP_IF); skipping = false } continue }
    out.push(l)
  }
  if (skipping) ok = false
  check('X_UNCHANGED', ok && md5(out.join('\n')) === OLD_MD5, { md5: md5(out.join('\n')) })
}
// X_ROLLBACK: the rollback is the hub_243 definition, the guard checks that md5, and the column goes after it
{
  const guard = /md5\(pg_get_functiondef\('public\.gate_check\(uuid,text,text,uuid,timestamp with time zone\)'::regprocedure\)\)\s*<> '([0-9a-f]{32})'/.exec(sql)
  const after = sql.slice(sql.indexOf('-- ROLLBACK END'))
  check('X_ROLLBACK', md5(ROLLBACK) === OLD_MD5 && guard && guard[1] === OLD_MD5 && /^-- ROLLBACK END\n--   alter table public\.funnel_campaigns drop column if exists cap_exempt;/.test(after),
    { rollbackMd5: md5(ROLLBACK), guard: guard?.[1] })
}
if (!active.length) console.log(`hub_260 gate_check md5 ${md5(NEW)}`)

H.report(rows, active, RED_OF)
