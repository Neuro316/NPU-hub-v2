#!/usr/bin/env node
// scripts/guards/run-guards.cjs
//
// Six build-failing guards (hardening b). Each guard is a pure function over a "tree"
// (a map of path -> text), so it is first run against FIXTURES that each plant one
// instance of the exact defect it exists to catch, and must report exactly that
// finding, and a clean fixture must report none. Only then is it run on the real repo.
// A guard that cannot find its planted defect fails the build: it would be decoration.
//
//   G1 service-role route without an auth wrapper or a verified secret
//   G2 cron not in vercel.json, unreachable through middleware, or not failing closed
//   G3 environment variable read in src/ but missing from .env.example
//   G4 table created by a Hub migration (hub_211 onward) without RLS enabled
//   G5 Hub migration (211 onward) whose FULL PREFIXED name collides with a platform one, or a
//      Hub number used twice. pf_NNN is the platform's; hub_NNN and bare NNN are the Hub's;
//      equal numbers under different prefixes are not collisions (ruled 2026-10-04).
//   G6 platform-migrations.txt missing a migration the sibling checkout has (stale snapshot)
//   G7 Hub code writing contacts.pipeline_id / contacts.pipeline_stage. Pipeline membership and stage live in
//      contact_pipeline_positions only (hub_229); the legacy columns are read-only for the Hub.
//   G8 a Hub migration numbered after hub_256 that creates, replaces or drops hub_contact_facts or one of the
//      consent helpers its set-based body restates, without hub_contact_facts_drift( in the same file (LOCKED.md).
//
// Code that predates this build is listed in scripts/guards/baseline.json by name, so
// the guards fail on NEW violations. The baseline is a list of known findings, reported
// on every run; it is never a silence. `--write-baseline` regenerates it.
//
// TAMPER=<guard> disables that guard's detection; the self-test must then fail (exit 3).
const fs = require('fs'), path = require('path')

const ROOT = path.resolve(__dirname, '..', '..')
const BASELINE_FILE = path.join(__dirname, 'baseline.json')
const PLATFORM_SNAPSHOT = path.join(__dirname, 'platform-migrations.txt')
const TAMPER = process.env.TAMPER || ''

// ── G1 ───────────────────────────────────────────────────────────────────────
// Reviewed public service-role routes, each with its own check (ruling 14).
const G1_REVIEWED_PUBLIC = {
  'src/app/api/intake/route.ts': 'published form + intake flag + honeypot + rate limit',
  'src/app/api/public/lead-capture/route.ts': 'exact path; declared origins only (CORS, no Origin refused); honeypot; validated source, email and phone; per-address rate limit; fills blanks only (scripts/marketing/lead-capture-tamper.cjs)',
  'src/app/a/[token]/route.ts': 'hashed single-purpose expiring token, redirect to the University only',
  'src/app/r/[code]/route.ts': 'exact path /r/ + 12-char random code; only an existing, unrevoked link whose resource is active; rate limited per code; reads and stores no visitor data (scripts/resources/resource-tamper.cjs)',
  'src/app/lead-device/[slug]/route.ts': 'exact public host only, live device or signed preview, reads no identity',
  'src/app/lead-device/[slug]/file/route.ts': 'exact public host only, live approved version or signed preview, sandboxed',
  'src/app/lead-device/[slug]/submit/route.ts': 'exact public host only, origin check, rate limit, honeypot, Turnstile that refuses when unset',
  'src/app/lead-device/[slug]/track/route.ts': 'exact public host only, rate limit, event name only',
  'src/app/api/intake/events/route.ts': 'exact path; constant-time Bearer HUB_INTAKE_SERVER_SECRET before the body is read, fails closed when unset (scripts/ads/ingest-tamper.cjs events-auth)',
  'src/app/api/webhooks/klaviyo-cyy/route.ts': 'under /api/webhooks; constant-time Bearer HUB_KLAVIYO_WEBHOOK_SECRET before the body is read, fails closed when unset or short; consent text never read from the body (scripts/ads/ingest-tamper.cjs consent-from-browser)',
  'src/app/api/intake/meta/route.ts': 'exact path; GET: constant-time META_WEBHOOK_VERIFY_TOKEN, refuses when unset; POST: X-Hub-Signature-256 HMAC of the raw body with META_APP_SECRET before parsing or any read (scripts/ads/ingest-tamper.cjs meta-verify, meta-signature)',
  'src/app/api/twilio/intelligence/route.ts': 'Twilio signature, fail closed, verified in handleIntelligenceCallback before any write (scripts/tests/voice-intelligence.test.mjs)',
  // not withStaff on purpose: withStaff trusts team_profiles, which cannot vouch for writes to itself (2026-11-09)
  'src/app/api/team/members/route.ts': 'session user; every write checks strictOrgAdmin (org_members owner/admin, or profiles admin/superadmin with membership) or own-row harmless fields only',
}
// verifyTwilioWebhook: the click-to-call webhooks (always enforced, fail closed). That it
// runs before the first database call is proved by scripts/click-to-call/c2c-tamper.cjs.
// withMailSearchAuth: a superadmin session or a constant-time Bearer secret mapped to one owner (src/lib/mail/search-auth.ts,
// proved by scripts/mail/mail-search-tamper.cjs).
const G1_WRAPPERS = /\bwithStaff\s*\(|\bwithMailSearchAuth\s*\(|\bcronAuthorized\s*\(|\bverifySvix\s*\(|\bverifyUnsubscribeToken\s*\(|\bverifyTwilioWebhook\s*\(/
function g1(tree) {
  const out = []
  for (const [f, src] of Object.entries(tree)) {
    if (!/^src\/app\/.*\/route\.tsx?$/.test(f)) continue
    if (!/createAdminSupabase\s*\(|SUPABASE_SERVICE_ROLE_KEY/.test(src)) continue
    if (TAMPER !== 'G1' && G1_WRAPPERS.test(src)) continue
    if (G1_REVIEWED_PUBLIC[f]) continue
    out.push(f)
  }
  return out.sort()
}

// ── G2 ───────────────────────────────────────────────────────────────────────
function middlewareReach(tree) {
  const mw = tree['src/middleware.ts'] || ''
  const neg = /\(\?!([^)]*)\)/.exec(mw)
  const excluded = neg ? neg[1].split('|').filter((x) => /^api\//.test(x)).map((x) => '/' + x.replace(/\$$/, '')) : []
  const sm = tree['src/lib/supabase-middleware.ts'] || ''
  const publicPrefixes = Array.from(sm.matchAll(/pathname\.startsWith\('([^']+)'\)/g)).map((m) => m[1])
  return (p) => excluded.some((x) => p === x || p.startsWith(x + '/')) || publicPrefixes.some((x) => p.startsWith(x))
}
const FAIL_CLOSED = /\bcronAuthorized\s*\(|if\s*\(\s*!secret\s*\|\|\s*!secret\.trim\(\)\s*\)/
function g2(tree) {
  const out = []
  let crons = []
  try { crons = JSON.parse(tree['vercel.json'] || '{}').crons || [] } catch { out.push('vercel.json: not valid JSON') }
  const reach = middlewareReach(tree)
  const paths = new Set(crons.map((c) => c.path))
  for (const p of paths) {
    const f = `src/app${p}/route.ts`
    if (!tree[f]) { out.push(`${p}: no route file`); continue }
    if (TAMPER !== 'G2' && !reach(p)) out.push(`${p}: unreachable, middleware redirects a cookieless cron to /login`)
    if (TAMPER !== 'G2' && !FAIL_CLOSED.test(tree[f])) out.push(`${p}: does not fail closed when CRON_SECRET is unset`)
  }
  for (const f of Object.keys(tree)) {
    const m = /^src\/app(\/api\/cron\/[^/]+)\/route\.ts$/.exec(f)
    if (m && !paths.has(m[1]) && TAMPER !== 'G2') out.push(`${m[1]}: cron route not scheduled in vercel.json`)
  }
  return out.sort()
}

// ── G3 ───────────────────────────────────────────────────────────────────────
function g3(tree) {
  const listed = new Set(Array.from((tree['.env.example'] || '').matchAll(/^([A-Z][A-Z0-9_]*)=/gm)).map((m) => m[1]))
  const ignore = new Set(['NODE_ENV', 'NEXT_RUNTIME'])
  const used = new Map()
  for (const [f, src] of Object.entries(tree)) {
    if (!/^src\/.*\.(ts|tsx)$/.test(f)) continue
    for (const m of src.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) if (!used.has(m[1])) used.set(m[1], f)
  }
  const out = []
  for (const [name, f] of used) if (!ignore.has(name) && (TAMPER === 'G3' ? false : !listed.has(name))) out.push(`${name} (read in ${f})`)
  return out.sort()
}

// ── G4 ───────────────────────────────────────────────────────────────────────
const stripSqlComments = (s) => s.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
function g4(tree) {
  const out = []
  for (const [f, raw] of Object.entries(tree)) {
    const m = /^supabase\/migrations\/(?:hub_)?(\d{3})_[^/]+\.sql$/.exec(f)
    if (!m || Number(m[1]) < 211) continue
    const src = stripSqlComments(raw)
    const created = Array.from(src.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?"?([a-z_][a-z0-9_]*)"?/gi)).map((x) => x[1].toLowerCase())
    const enabled = new Set(Array.from(src.matchAll(/alter\s+table\s+(?:public\.)?"?([a-z_][a-z0-9_]*)"?\s+enable\s+row\s+level\s+security/gi)).map((x) => x[1].toLowerCase()))
    // the loop form: foreach t in array array['a','b'] loop ... enable row level security
    for (const loop of src.matchAll(/array\s*\[([^\]]*)\]\s*loop([\s\S]*?)end\s+loop/gi)) {
      if (/enable\s+row\s+level\s+security/i.test(loop[2])) for (const n of loop[1].matchAll(/'([a-z_][a-z0-9_]*)'/g)) enabled.add(n[1])
    }
    for (const t of created) if (TAMPER === 'G4' ? false : !enabled.has(t)) out.push(`${f}: table ${t} has no RLS`)
  }
  return out.sort()
}

// ── G5 ───────────────────────────────────────────────────────────────────────
// Keys keep their prefix: hub_211, 202, pf_211, 189. A cross-repo collision is an IDENTICAL
// key (in practice bare NNN against bare NNN); pf_211 against hub_211 is not one. Within the
// Hub both prefixes are ours, so hub_214 and bare 214 together are one number used twice.
const lines = (s) => (s || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
const platformNames = (tree) => [...lines(tree['__platform_snapshot__']), ...lines(tree['__platform_sibling__'])]
function g5(tree) {
  const hub = Object.keys(tree).map((f) => /^supabase\/migrations\/((?:hub_)?(\d{3}))_/.exec(f)).filter(Boolean)
  const plat = new Set(platformNames(tree).map((l) => /^((?:pf_)?\d{3})_/.exec(l)).filter(Boolean).map((m) => m[1]))
  const out = []
  const seen = new Map()
  for (const [, key, num] of hub) {
    const n = Number(num)
    if (n < 211) continue
    if (TAMPER !== 'G5' && plat.has(key)) out.push(`hub migration ${key} collides with platform migration ${key}`)
    if (TAMPER !== 'G5' && seen.has(n)) out.push(`hub migration ${n} is numbered twice`)
    seen.set(n, true)
  }
  return out.sort()
}

// ── G6 ───────────────────────────────────────────────────────────────────────
// CI has no sibling checkout, so G5 there sees the snapshot alone. Wherever the sibling IS
// present, the snapshot must hold every migration it has, or the two G5s disagree.
// Names, not mtimes: a git checkout resets mtimes.
function g6(tree) {
  if (tree['__platform_sibling__'] == null) return []
  const snap = new Set(lines(tree['__platform_snapshot__']))
  return lines(tree['__platform_sibling__']).filter((n) => /\.sql$/.test(n) && (TAMPER === 'G6' ? false : !snap.has(n)))
    .map((n) => `platform-migrations.txt is stale: missing ${n} (npm run guards:refresh)`).sort()
}

// ── G7 ───────────────────────────────────────────────────────────────────────
// A write to the contacts table whose payload names pipeline_id or pipeline_stage, or an assignment of either onto
// a payload object. Other tables with a pipeline_id column (booking routes, positions, stages) are not contacts and
// are not flagged.
const G7_WRITE = /\.from\(\s*['"]contacts['"]\s*\)[^;]{0,600}?\.(?:update|insert|upsert)\(\s*\{[^}]*?\b(pipeline_stage|pipeline_id)\s*:/gs
const G7_ASSIGN = /\b(?:updates|update|patch|payload|contactData|newContact|insertRow)\s*(?:\.|\[\s*['"])(pipeline_stage|pipeline_id)\b['"]?\s*\]?\s*=(?!=)/g
function g7(tree) {
  const out = new Set()
  for (const [f, src] of Object.entries(tree)) {
    if (!/^src\/.*\.tsx?$/.test(f)) continue
    for (const re of [G7_WRITE, G7_ASSIGN]) {
      re.lastIndex = 0
      let m
      while ((m = re.exec(src))) if (TAMPER !== 'G7') out.add(`${f}: writes contacts.${m[1]}`)
    }
  }
  return Array.from(out).sort()
}

// ── G8 ───────────────────────────────────────────────────────────────────────
// hub_256 made hub_contact_facts a set-based restatement of the per-contact consent helpers. A later change to any of
// them, or to hub_contact_facts itself, must run hub_contact_facts_drift for every org in its read-back (LOCKED.md).
// Statements are read with -- comments removed (rollback steps are often kept as comments); the drift call may sit
// anywhere in the file, comments included, because the read-back is written as comments.
const G8_FUNCS = ['hub_contact_facts', 'hub_current_client_reasons', 'hub_email_marketing_allowed', 'hub_texting_allowed',
  'hub_contact_has_real_dnc', 'hub_contact_is_blocked_test_record', 'consent_state', 'hub_resolve_contact', 'hub_contact_family']
const G8_DEF = new RegExp(`\\b(?:create\\s+(?:or\\s+replace\\s+)?function|drop\\s+function(?:\\s+if\\s+exists)?)\\s+(?:"?public"?\\s*\\.\\s*)?"?(${G8_FUNCS.join('|')})"?\\s*\\(`, 'gi')
function g8(tree) {
  const out = new Set()
  for (const [f, src] of Object.entries(tree)) {
    const m = /^supabase\/migrations\/(?:hub_)?(\d{3})_[^/]*\.sql$/.exec(f)
    if (!m || Number(m[1]) <= 256) continue
    if (src.includes('hub_contact_facts_drift(')) continue
    const code = src.replace(/--[^\n]*/g, '')
    G8_DEF.lastIndex = 0
    let d
    while ((d = G8_DEF.exec(code))) if (TAMPER !== 'G8') out.add(`${f}: changes public.${d[1].toLowerCase()} without hub_contact_facts_drift( in the file`)
  }
  return Array.from(out).sort()
}

const GUARDS = { G1: g1, G2: g2, G3: g3, G4: g4, G5: g5, G6: g6, G7: g7, G8: g8 }

// ── self-test: one planted defect per guard, and a clean tree ────────────────
const CLEAN = {
  'src/middleware.ts': "matcher: ['/((?!_next/static|api/cron|api/notify/sms$).*)']",
  'src/lib/supabase-middleware.ts': "pathname.startsWith('/api/webhooks') ||",
  'vercel.json': JSON.stringify({ crons: [{ path: '/api/cron/good', schedule: '* * * * *' }] }),
  'src/app/api/cron/good/route.ts': "import { cronAuthorized } from '@/lib/cron-auth'\nif (!cronAuthorized(req, 'x')) {}\nconst db = createAdminSupabase()",
  'src/app/api/staff/route.ts': 'export const GET = withStaff(async () => { createAdminSupabase() })',
  '.env.example': 'CRON_SECRET=\nRESEND_API_KEY=\n',
  'src/lib/x.ts': 'process.env.RESEND_API_KEY; process.env.CRON_SECRET',
  'supabase/migrations/hub_211_x.sql': "create table public.a (id int);\nalter table public.a enable row level security;\ndo $$ begin foreach t in array array['b'] loop execute format('alter table public.%I enable row level security', t); end loop; end $$;\ncreate table public.b (id int);",
  '__platform_snapshot__': 'pf_201_x.sql\npf_202_y.sql\n',
  '__platform_sibling__': 'pf_201_x.sql\npf_202_y.sql\n',
}
const PLANTED = {
  G1: [{ 'src/app/api/leak/route.ts': 'export async function GET() { const db = createAdminSupabase() }' }, ['src/app/api/leak/route.ts']],
  G2: [{ 'vercel.json': JSON.stringify({ crons: [{ path: '/api/cron/good', schedule: '* * * * *' }, { path: '/api/stats/rollup', schedule: '* * * * *' }] }),
         'src/app/api/stats/rollup/route.ts': "if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {}" },
       ['/api/stats/rollup: does not fail closed when CRON_SECRET is unset', '/api/stats/rollup: unreachable, middleware redirects a cookieless cron to /login']],
  G3: [{ 'src/lib/y.ts': 'process.env.SECRET_NOBODY_LISTED' }, ['SECRET_NOBODY_LISTED (read in src/lib/y.ts)']],
  G4: [{ 'supabase/migrations/hub_212_y.sql': 'create table public.open_table (id int);' }, ['supabase/migrations/hub_212_y.sql: table open_table has no RLS']],
  // a true cross-repo collision (bare 213 on both sides), a Hub number used twice, and the
  // ruled NON-collision hub_212 vs pf_212, which must stay silent: a G5 that reports nothing
  // fails, and so does one that still strips the prefix.
  G5: [{ 'supabase/migrations/213_z.sql': '', 'supabase/migrations/hub_214_a.sql': '', 'supabase/migrations/hub_214_b.sql': '',
         'supabase/migrations/hub_212_y.sql': '', '__platform_snapshot__': 'pf_202_y.sql\npf_212_y.sql\n213_q.sql\n' },
       ['hub migration 213 collides with platform migration 213', 'hub migration 214 is numbered twice']],
  G6: [{ '__platform_sibling__': 'pf_201_x.sql\npf_202_y.sql\npf_203_new.sql\n' }, ['platform-migrations.txt is stale: missing pf_203_new.sql (npm run guards:refresh)']],
  // both shapes of a legacy write, and a booking route's own pipeline_id, which must stay silent
  G7: [{ 'src/lib/legacy.ts': "await db.from('contacts').update({ pipeline_stage: 'Won', updated_at: now }).eq('id', id)\nupdates.pipeline_id = key",
         'src/lib/routes.ts': "await db.from('nr_booking_pipeline_routes').insert({ pipeline_id: key, stage_name: s })" },
       ['src/lib/legacy.ts: writes contacts.pipeline_id', 'src/lib/legacy.ts: writes contacts.pipeline_stage']],
  // a later migration replacing a helper with no drift read-back is the finding; hub_256 itself, a later file that
  // carries the drift call, and a helper named only in a comment must stay silent
  G8: [{ 'supabase/migrations/hub_257_a.sql': 'create or replace function public.hub_texting_allowed(p_contact uuid) returns jsonb',
         'supabase/migrations/hub_256_b.sql': 'create or replace function public.hub_contact_facts(p_org uuid)',
         'supabase/migrations/hub_258_c.sql': 'drop function public.consent_state(uuid, text, text);\n-- select count(*) from public.hub_contact_facts_drift(org);',
         'supabase/migrations/hub_259_d.sql': '-- rollback: drop function public.hub_contact_family(uuid);\ncreate table public.z (id int);' },
       ['supabase/migrations/hub_257_a.sql: changes public.hub_texting_allowed without hub_contact_facts_drift( in the file']],
}
let selfFail = 0
for (const [g, fn] of Object.entries(GUARDS)) {
  const clean = fn(CLEAN)
  const [patch, want] = PLANTED[g]
  const got = fn({ ...CLEAN, ...patch })
  const ok = clean.length === 0 && JSON.stringify(got) === JSON.stringify([...want].sort())
  console.log(`${ok ? 'ok  ' : 'RED '} self-test ${g}: clean=${clean.length} planted=${JSON.stringify(got)}`)
  if (!ok) selfFail++
}
// G6 without a sibling (CI) reports nothing, even against an empty snapshot
{
  const { __platform_sibling__: _, ...noSibling } = { ...CLEAN, '__platform_snapshot__': '' }
  const got = g6(noSibling)
  console.log(`${got.length ? 'RED ' : 'ok  '} self-test G6 without a sibling: ${JSON.stringify(got)}`)
  if (got.length) selfFail++
}
if (selfFail) {
  console.error(`FATAL: ${selfFail} guard(s) cannot find the defect they exist to catch.`)
  process.exit(TAMPER ? 3 : 1)
}
if (TAMPER) { console.error('FATAL: a TAMPERED guard still passed its self-test.'); process.exit(3) }

// ── the real repository ─────────────────────────────────────────────────────
function walk(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.next', '.git', '.vercel'].includes(e.name)) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, acc); else acc.push(p)
  }
  return acc
}
const tree = {}
for (const p of [...walk(path.join(ROOT, 'src')), ...walk(path.join(ROOT, 'supabase', 'migrations'))]) {
  if (/\.(ts|tsx|sql)$/.test(p)) tree[path.relative(ROOT, p).split(path.sep).join('/')] = fs.readFileSync(p, 'utf8')
}
for (const f of ['vercel.json', '.env.example']) tree[f] = fs.existsSync(path.join(ROOT, f)) ? fs.readFileSync(path.join(ROOT, f), 'utf8') : ''
const sibling = path.resolve(ROOT, '..', 'npu-platform-v2', 'supabase', 'migrations')
const siblingNames = fs.existsSync(sibling) ? fs.readdirSync(sibling).filter((n) => /\.sql$/.test(n)).sort() : null
// `npm run guards:refresh`: regenerate the snapshot from the sibling, whenever the platform adds a migration
if (process.argv.includes('--refresh-platform')) {
  if (!siblingNames) { console.error(`FATAL: no sibling checkout at ${sibling}; cannot refresh the snapshot`); process.exit(1) }
  fs.writeFileSync(PLATFORM_SNAPSHOT, siblingNames.join('\n') + '\n')
  console.log(`platform snapshot written: ${siblingNames.length} migrations, newest ${siblingNames[siblingNames.length - 1]}`)
  process.exit(0)
}
tree['__platform_snapshot__'] = fs.existsSync(PLATFORM_SNAPSHOT) ? fs.readFileSync(PLATFORM_SNAPSHOT, 'utf8') : ''
if (siblingNames) tree['__platform_sibling__'] = siblingNames.join('\n')

const results = Object.fromEntries(Object.entries(GUARDS).map(([g, fn]) => [g, fn(tree)]))
if (process.argv.includes('--write-baseline')) {
  fs.writeFileSync(BASELINE_FILE, JSON.stringify(results, null, 2) + '\n')
  console.log(`baseline written: ${Object.entries(results).map(([g, r]) => `${g}=${r.length}`).join(' ')}`)
  process.exit(0)
}
const baseline = fs.existsSync(BASELINE_FILE) ? JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')) : {}
let fail = 0
for (const [g, found] of Object.entries(results)) {
  const known = new Set(baseline[g] || [])
  const fresh = found.filter((x) => !known.has(x))
  const known_now = found.filter((x) => known.has(x))
  console.log(`${fresh.length ? 'FAIL' : 'ok  '} ${g}: ${fresh.length} new, ${known_now.length} known (baseline)`)
  for (const x of fresh) console.log(`       NEW   ${x}`)
  for (const x of known_now) console.log(`       known ${x}`)
  fail += fresh.length
}
console.log(fail ? `FAIL: ${fail} new finding(s)` : 'PASS: no new findings')
process.exit(fail ? 1 : 0)
