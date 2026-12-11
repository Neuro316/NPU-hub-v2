#!/usr/bin/env node
// scripts/metrics/home-kpis-tamper.cjs   (hub-analytics inbox 012 Part C: "Key numbers to watch" on the Hub home)
//
// Runs the REAL card rules (src/lib/metrics/home-kpis.ts), the REAL route gate (src/app/api/metrics/home-kpis/route.ts)
// and the REAL strictOrgAdmin (src/lib/api-guard.ts) against a filtering stub database. No network; the data loader is
// stubbed, so no metric table is read. Checks, from intent:
//   K_ACCESS    a plain member of Neuro Progeny is refused (403); an org admin (org_members admin) and a platform
//               superadmin are allowed (200)
//   K_NODATA    a missing source reads "No data yet", never 0: a null value, a metric the registry lacks, and the call
//               show rate while no call is marked held or missed
//   K_NOTARGET  a card with no hub_metric_targets row has no status (no pill colour) and its target line is Cameron's
//               number marked "(proposed)"; a card with a row keeps the row's status
//   K_ORDER     the eleven card keys, in the inbox's order
//
//   kpiaccess    the route lets anyone with a staff role through                                 {K_ACCESS}
//   kpinodata    a missing value reads 0                                                         {K_NODATA}
//   kpinotarget  a card with no target row is shown green, without "(proposed)"                  {K_NOTARGET}
//   kpiorder     revenue moves ahead of close rate                                               {K_ORDER}
// TAMPER=1 reddens the sum (4).
const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const H = require('../agent/lib/harness.cjs')

const KPI = 'lib/metrics/home-kpis.ts', ROUTE = 'app/api/metrics/home-kpis/route.ts', GUARD = 'lib/api-guard.ts'
const TAMPERS = {
  kpiaccess: [[ROUTE, '  if (!ctx.isSuperadmin && !(await strictOrgAdmin(ctx.db, ctx.userId, HOME_KPI_ORG))) return forbidden(ONLY)\n', '']],
  kpinodata: [[KPI, '  if (v == null || !Number.isFinite(v)) return NO_DATA\n', "  if (v == null || !Number.isFinite(v)) return '0'\n"]],
  kpinotarget: [[KPI, "status: null, target_line: `${PROPOSED_LINE[key] ?? ''} (proposed)`.trim(), proposed: true",
    "status: 'green' as Status, target_line: PROPOSED_LINE[key] ?? '', proposed: false"]],
  kpiorder: [[KPI, "keys: ['close_rate', 'cost_per_client', 'revenue']", "keys: ['revenue', 'close_rate', 'cost_per_client']"]],
}
const RED_OF = { kpiaccess: ['K_ACCESS'], kpinodata: ['K_NODATA'], kpinotarget: ['K_NOTARGET'], kpiorder: ['K_ORDER'] }

const active = H.selectors(TAMPERS)
// the shared compile covers src/lib/metrics; the route and the guard are compiled here with their own tampers
const libOnly = Object.fromEntries(Object.entries(TAMPERS).map(([k, v]) => [k, v.filter(([f]) => f !== ROUTE && f !== GUARD)]))
const out = H.compile(libOnly, active, 'hub-home-kpis')
for (const rel of [ROUTE, GUARD]) {
  let src = fs.readFileSync(path.join(H.SRC, rel), 'utf8').replace(/\r\n/g, '\n')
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

// the route's guard: withStaff hands over the test's context; forbidden as the real one; strictOrgAdmin is the REAL one
const guardStub = {
  withStaff: (h) => (req, route) => h(req, global.__ctx, (route && route.params) || {}),
  forbidden: (msg) => ({ status: 403, body: { error: msg } }),
}
const load = H.install(out, {
  '@/lib/api-guard': guardStub,
  '@/lib/supabase': { createServerSupabase() { throw new Error('no session in a harness') }, createAdminSupabase() { throw new Error('no service role in a harness') } },
  '@/lib/metrics/home-kpis-load': { loadHomeKpis: async (db, range) => ({ range, cards: [] }) },
})
guardStub.strictOrgAdmin = require(path.join(out, 'lib/api-guard.js')).strictOrgAdmin
const kpi = load(KPI)
const route = load(ROUTE)

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })

;(async () => {
  // ── K_ACCESS ──
  const ORG = kpi.HOME_KPI_ORG
  const req = { nextUrl: { searchParams: new URLSearchParams('range=30') } }
  const as = async (userId, isSuperadmin, data) => {
    global.__ctx = { userId, orgIds: [ORG], orgRoles: { [ORG]: 'team_member' }, isSuperadmin, db: H.stubDb(data) }
    return (await route.GET(req, {})).status
  }
  const member = await as('m1', false, { org_members: [{ user_id: 'm1', organization_id: ORG, role: 'member' }], profiles: [{ id: 'm1', role: 'user' }] })
  const admin = await as('a1', false, { org_members: [{ user_id: 'a1', organization_id: ORG, role: 'admin' }], profiles: [{ id: 'a1', role: 'user' }] })
  const superadmin = await as('s1', true, { org_members: [], profiles: [{ id: 's1', role: 'superadmin' }] })
  check('K_ACCESS', member === 403 && admin === 200 && superadmin === 200, { member, admin, superadmin })

  // ── fixtures for the cards ──
  const TO = '2026-12-10'
  const targets = [
    { metric_key: 'leads', month: '2026-11-01', target_value: 150, amber_threshold: 0.9, red_threshold: 0.75, direction: 'higher' },
    { metric_key: 'revenue', month: '2026-11-01', target_value: 90000, amber_threshold: 0.9, red_threshold: 0.75, direction: 'higher' },
  ]
  const tiles = {
    leads: { value: 40, pace: 48.39, target: 48.39, status: 'amber' },
    close_rate: { value: 30 },
    show_rate: { value: 50 },
    show_outcomes: { value: 0 },
    cost_per_lead: { value: null },
  }
  const cards = kpi.buildCards(tiles, targets, TO, null, null)
  const card = (k) => cards.find((c) => c.key === k)
  const noReg = kpi.buildCards(tiles, targets, TO, null, null, {})

  // ── K_NODATA ──
  check('K_NODATA', kpi.fmtKpi(null, 'usd') === kpi.NO_DATA && kpi.NO_DATA === 'No data yet'
    && kpi.fmtKpi(card('cost_per_lead').value, 'usd') === 'No data yet'
    && card('show_rate').value === null && kpi.fmtKpi(card('show_rate').value, 'pct') === 'No data yet'
    && kpi.fmtKpi(noReg.find((c) => c.key === 'close_rate').value, 'pct') === 'No data yet'
    && kpi.fmtKpi(card('ad_ctr').value, 'pct') === 'No data yet',
  { cpl: kpi.fmtKpi(card('cost_per_lead').value, 'usd'), show: card('show_rate').value, nullText: kpi.fmtKpi(null, 'usd') })

  // ── K_NOTARGET ──
  const close = card('close_rate'), leads = card('leads')
  check('K_NOTARGET', close.status === null && close.proposed === true && close.target_line === 'Ideal 25%+. Act under 15%. (proposed)'
    && leads.status === 'amber' && leads.proposed === false && !leads.target_line.includes('proposed'),
  { close: [close.status, close.proposed, close.target_line], leads: [leads.status, leads.proposed, leads.target_line] })

  // ── K_ORDER ──
  const want = ['ad_ctr', 'cost_per_lead', 'leads', 'speed_to_lead', 'lead_to_booked_rate', 'webinar_show_rate', 'show_rate', 'close_rate', 'cost_per_client', 'revenue', 'coaching_capacity_used']
  check('K_ORDER', JSON.stringify(kpi.KPI_KEYS) === JSON.stringify(want) && JSON.stringify(cards.map((c) => c.key)) === JSON.stringify(want), kpi.KPI_KEYS)

  H.report(rows, active, RED_OF, () => fs.rmSync(out, { recursive: true, force: true }))
})().catch((e) => { console.error(e); process.exit(2) })
