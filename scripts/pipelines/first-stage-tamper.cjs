// scripts/pipelines/first-stage-tamper.cjs
// Every "first stage" default skips the lapsed-booking stage (Shane, Dec 18 2026): "Booking started, not confirmed" is the
// first column of the Sales and WNW pipelines (lib/bookings/lapsed.ts), but a hand-add, an import row, a move-to-pipeline
// or a booking route must still start at the first real stage (New Lead in Sales). The board still shows the column.
// Red-set convention: each selector's red set is declared here first, the sets are disjoint, TAMPER=1 reddens the sum,
// the untampered run exits 0.
//
//   F_CORE    firstStage / firstDefaultStage skip the lapsed stage, by key or by name; a pipeline of only that stage keeps it
//   F_NAME    a stage known only by its name (an import row, a route's stage list) is skipped too
//   F_BOARD   the Pipelines page: Add contact, move-to-pipeline and the orphan column all start at the first real stage
//   F_IMPORT  the CRM import: bulk, per-row and the placement default start at the first real stage
//   F_ROUTE   the booking route editor's default stage
//   F_SMS     the number routing label of a contact in the lapsed stage and another stage is the other stage
//   F_NO_RAW  no file under src picks stages[0] as a default (the one allowed: a brand new pipeline's own first stage)
//
//   selector          planted defect                                        red set
//   first-is-zero     firstDefaultStage returns the first stage as it is    {F_CORE}
//   name-ignored      the lapsed stage is matched by key only               {F_NAME}
//   board-zero        the board's move-to-pipeline takes target.stages[0]  {F_BOARD}
//   import-zero       the import's bulk assign takes stages[0]              {F_IMPORT}
//   route-zero        the route editor takes the pipeline's stages[0]       {F_ROUTE}
//   sms-zero          the SMS route label takes stages[0]                   {F_SMS}
//   raw-stage-zero    a new default taken as pipeline.stages[0]             {F_NO_RAW}
const fs = require('fs'), path = require('path')
const H = require('../agent/lib/harness.cjs')

const TAMPERS = {
  'first-is-zero': [['lib/pipelines/positions.ts', '  return list.find((s) => !isLapsedStage(s)) ?? list[0] ?? null', '  return list[0] ?? null']],
  'name-ignored': [['lib/pipelines/positions.ts', "  return key === LAPSED_STAGE_KEY || String(name ?? '').trim().toLowerCase() === LAPSED_STAGE_NAME.toLowerCase()", '  return key === LAPSED_STAGE_KEY']],
  'board-zero': [['src/app/(dashboard)/crm/pipelines/page.tsx', 'const cfgFirst = firstDefaultStage(target?.stages)', 'const cfgFirst = target?.stages[0]']],
  'import-zero': [['src/app/(dashboard)/crm/import/page.tsx', "_pipelineId: bulkPipeline,\n      _pipelineStage: firstDefaultStage(pl?.stages)?.name || 'New Lead',", "_pipelineId: bulkPipeline,\n      _pipelineStage: pl?.stages?.[0]?.name || 'New Lead',"]],
  'route-zero': [['src/components/settings/booking-routes-section.tsx', 'stage_name: firstDefaultName(p?.stages) })', "stage_name: p?.stages[0] ?? '' })"]],
  'sms-zero': [['src/app/api/sms/send/route.ts', 'stages.find(s => !isLapsedStage(s)) ?? ', '']],
  'raw-stage-zero': [['src/lib/lead-devices/intake.ts', 'const stage = pipeline.stages.find(', 'const stage0 = pipeline.stages[0]; const stage = pipeline.stages.find(']],
}
const RED_OF = {
  'first-is-zero': ['F_CORE'], 'name-ignored': ['F_NAME'], 'board-zero': ['F_BOARD'], 'import-zero': ['F_IMPORT'],
  'route-zero': ['F_ROUTE'], 'sms-zero': ['F_SMS'], 'raw-stage-zero': ['F_NO_RAW'],
}

const active = H.selectors(TAMPERS)
for (const t of active) if (!TAMPERS[t]) { console.error(`unknown selector ${t}`); process.exit(2) }
// the compiled library (positions.ts) takes the tampers through the shared compiler; text files take them here
const libOnly = Object.fromEntries(Object.entries(TAMPERS).map(([k, v]) => [k, v.filter(([f]) => f.startsWith('lib/'))]))
const textOf = (rel) => {
  let src = fs.readFileSync(path.join(H.ROOT, rel), 'utf8').replace(/\r\n/g, '\n')
  for (const t of active) for (const [file, from, to] of TAMPERS[t]) {
    if (file !== rel) continue
    if (!src.includes(from)) { console.error(`dead anchor: ${t} in ${file}`); process.exit(2) }
    src = src.split(from).join(to)
  }
  return src
}
const out = H.compile(libOnly, active, 'hub-first-stage')
const P = H.install(out)('lib/pipelines/positions.ts')

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })
const st = (name, key) => ({ id: `id-${name}`, key: key ?? `k-${name}`, name, position: 0, color: null, is_closed_won: false, is_closed_lost: false })
const L = st('Booking started, not confirmed', 'stage-lapsed-booking'), NL = st('New Lead'), DS = st('Discovery call Scheduled')
const pipe = (stages) => ({ id: 'P', key: 'default', name: 'Sales', position: 0, stages })

check('F_CORE', P.firstStage(pipe([L, NL, DS]))?.name === 'New Lead' && P.firstStage(pipe([NL, DS]))?.name === 'New Lead'
  && P.firstStage(pipe([L]))?.name === L.name && P.firstStage(pipe([]))=== null && P.firstStage(null) === null
  && P.firstDefaultStage([{ id: 'stage-lapsed-booking', name: 'x' }, { id: 's1', name: 'New Lead' }])?.name === 'New Lead',
  P.firstStage(pipe([L, NL, DS]))?.name)
check('F_NAME', P.isLapsedStage('Booking started, not confirmed') && P.isLapsedStage('  booking STARTED, not confirmed ') && !P.isLapsedStage('New Lead')
  && P.firstDefaultName(['Booking started, not confirmed', 'New Lead', 'Contacted']) === 'New Lead' && P.firstDefaultName([]) === '', null)

const has = (src, s) => src.includes(s)
const board = textOf('src/app/(dashboard)/crm/pipelines/page.tsx')
check('F_BOARD', has(board, 'const cfgFirst = firstDefaultStage(target?.stages)') && has(board, 'const firstRealColumn = firstDefaultStage(activePipeline.stages)')
  && has(board, 'firstDefaultStage(stages.map(') && !/\.stages\[0\]/.test(board), null)
const imp = textOf('src/app/(dashboard)/crm/import/page.tsx')
check('F_IMPORT', (imp.match(/firstDefaultStage\(pl\?\.stages\)/g) || []).length === 3 && has(imp, 'firstStage(pl)')
  && (imp.match(/stages\??\.?\[0\]/g) || []).length === 1 && has(imp, 'newPipeline.stages[0].name'), (imp.match(/stages\??\.?\[0\]/g) || []).length)
const route = textOf('src/components/settings/booking-routes-section.tsx')
check('F_ROUTE', has(route, 'stage_name: firstDefaultName(p?.stages) })') && !/stages\[0\]/.test(route), null)
const sms = textOf('src/app/api/sms/send/route.ts'), fol = textOf('src/lib/touchpoints/followup-live.ts')
check('F_SMS', has(sms, 'stages.find(s => !isLapsedStage(s))') && has(fol, 'stages.find((s) => !isLapsedStage(s))'), null)

// no other file picks stages[0] as a default; the allowed lines are named here
// (the SMS routing label keeps stages[0] only as the last fallback, after a client stage and a real stage)
const ALLOWED = { 'src/app/(dashboard)/ehr/ecr/page.tsx': 2, 'src/app/api/sms/send/route.ts': 1, 'src/lib/touchpoints/followup-live.ts': 1 }
const walk = (d) => fs.readdirSync(path.join(H.ROOT, d), { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(`${d}/${e.name}`) : /\.tsx?$/.test(e.name) ? [`${d}/${e.name}`] : [])
// the three files above (board, import, route editor) are held by their own checks, so each defect is red once
const OWN = new Set(['src/app/(dashboard)/crm/pipelines/page.tsx', 'src/app/(dashboard)/crm/import/page.tsx', 'src/components/settings/booking-routes-section.tsx'])
const offenders = []
for (const rel of walk('src')) {
  if (rel.includes('/generated/') || OWN.has(rel)) continue
  const src = textOf(rel)
  const n = (src.match(/\bstages\??\.?\[0\]/g) || []).length
  if (n > (ALLOWED[rel] || 0)) offenders.push(`${rel} ${n}`)
}
check('F_NO_RAW', offenders.length === 0, offenders)

H.report(rows, active, RED_OF)
