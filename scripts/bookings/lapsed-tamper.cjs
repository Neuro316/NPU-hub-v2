// scripts/bookings/lapsed-tamper.cjs
// Released, never-confirmed discovery bookings into Sales (src/lib/bookings/lapsed.ts, coordinator Dec 17 2026), run
// for real against a stateful in-memory database. Red-set convention: each selector's red set is declared below, the
// sets are disjoint, TAMPER=1 reddens the sum, and the untampered run exits 0.
//
//   L_PLACED     a released, unverified booking: contact, opt-out grant, tag, note, card at the new stage, marker
//   L_CONFIRMED  only a released booking is placed: not a confirmed one, not a cancelled one
//   L_OTHER      someone with another confirmed discovery booking is skipped
//   L_FORWARD    a card at a later Sales stage stays; the tag and note are still written
//   L_RERUN      a second run writes nothing
//   L_TEST       a test address is skipped
//   L_STAFF      a staff address is skipped
//   L_HOLD       the booking sync does not place an unconfirmed hold, and does once confirmed or after the hold
//   L_OFF        with no setting nothing is read beyond the setting and nothing is written
//   L_WNW        a WNW discovery booking goes to the WNW pipeline's stage, an NP one to Sales
//   L_DRY        the dry run lists the person and writes nothing
//
//   selector            planted defect                                   red set
//   wrong-source        the card is recorded as a booking route's        {L_PLACED}
//   confirmed-counted   the read takes confirmed and cancelled ones too            {L_CONFIRMED}
//   other-ignored       another confirmed booking is not looked for      {L_OTHER}
//   moves-back          placement is not forward only                    {L_FORWARD}
//   rerun-writes        a handled booking is handled again               {L_RERUN}
//   test-placed         the test filter is skipped                       {L_TEST}
//   staff-placed        the staff skip is removed                        {L_STAFF}
//   hold-placed         the hold is not waited for                       {L_HOLD}
//   on-by-default       a setting with no start_at counts as on          {L_OFF}
//   all-to-sales        every type goes to the type's Sales entry        {L_WNW}
//   dry-writes          the dry run writes                               {L_DRY}
const H = require('../agent/lib/harness.cjs')

const F = 'lib/bookings/lapsed.ts'
const TAMPERS = {
  'wrong-source': [[F, "export const LAPSED_SOURCE = 'automation:lapsed_booking'", "export const LAPSED_SOURCE = 'booking_route:hub'"]],
  'confirmed-counted': [[F, ".eq('status', 'released')", ".in('status', ['released', 'confirmed', 'cancelled'])"]],
  'other-ignored': [[F, 'if (await hasRealBooking(db, orgId, email, typeIds)) { counts.skipped_booked++; continue }', '']],
  'moves-back': [['lib/pipelines/positions.ts', 'p_only_forward: onlyForward', 'p_only_forward: false']],
  'rerun-writes': [[F, 'const todo = bookings.filter((b) => !done.has(b.id))', 'const todo = bookings']],
  'test-placed': [[F, 'if (filter.isTestEmail(email)) { counts.skipped_test++; continue }', ''], [F, 'if (c && filter.isTestContact(c as any)) { counts.skipped_test++; continue }', '']],
  'staff-placed': [[F, 'if (staff.has(email)) { counts.skipped_staff++; continue }', '']],
  'hold-placed': [[F, 'return Number.isFinite(made) && nowMs - made < HOLD_MINUTES * 60_000', 'return false']],
  'on-by-default': [[F, "if (typeof r.start_at !== 'string' || Number.isNaN(Date.parse(r.start_at))) return null", "if (typeof r.start_at !== 'string') r.start_at = '2026-01-01T00:00:00Z'"]],
  'all-to-sales': [[F, "pipeline_id: config.types.get(b.appointment_type_id)!.pipeline,", "pipeline_id: 'default',"]],
  'dry-writes': [[F, '      if (dry) {\n        let current', '      if (dry && !target.ok) {\n        let current']],
}
const RED_OF = {
  'wrong-source': ['L_PLACED'], 'confirmed-counted': ['L_CONFIRMED'], 'other-ignored': ['L_OTHER'], 'moves-back': ['L_FORWARD'],
  'rerun-writes': ['L_RERUN'], 'test-placed': ['L_TEST'], 'staff-placed': ['L_STAFF'], 'hold-placed': ['L_HOLD'],
  'on-by-default': ['L_OFF'], 'all-to-sales': ['L_WNW'], 'dry-writes': ['L_DRY'],
}

const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-lapsed')
// booking-attribution is outside the shared compiler's folders; the sync imports it
{
  const fs = require('fs'), path = require('path'), ts = require('typescript')
  const rel = 'lib/ads/booking-attribution.ts'
  const js = ts.transpileModule(fs.readFileSync(path.join(H.SRC, rel), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText
  fs.mkdirSync(path.join(out, 'lib/ads'), { recursive: true })
  fs.writeFileSync(path.join(out, rel.replace(/\.ts$/, '.js')), js)
}
const load = H.install(out)
const L = load(F), S = load('lib/bookings/sync.ts')

const ORG = 'o1', TYPE = 'e93799e2-4340-494c-881a-94b8792d0ee5', WTYPE = 'eeeb4aac-4991-4785-a505-0c40a930c366', NEW = 'Booking started, not confirmed'
const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })

/** A database that keeps what is written. rpc hub_pipeline_place applies the real forward-only rule. */
function world(o = {}) {
  const t = {
    org_settings: o.setting === null ? [] : [{ org_id: ORG, setting_key: 'hub_lapsed_bookings', setting_value: o.setting ?? { start_at: '2026-12-01T00:00:00Z', types: { [TYPE]: { pipeline: 'default', stage: NEW } } } }],
    nr_bookings: o.bookings ?? [{ id: 'B1', org_id: ORG, appointment_type_id: TYPE, lead_id: 'L1', status: 'released', starts_at: '2026-12-22T20:50:00Z', created_at: '2026-12-10T15:00:00Z', updated_at: new Date().toISOString(), intake_answers: { goal: 'sleep' } }],
    nr_booking_leads: o.leads ?? [{ id: 'L1', org_id: ORG, name: 'Pat Sample', email: 'pat@x.test', phone: null, topic: 'focus', verified_at: null, created_at: '2026-12-10T15:00:00Z' }],
    nr_appointment_types: [{ id: TYPE, org_id: ORG, name: 'Discovery Call', intake_questions: [{ key: 'goal', label: 'Your goal' }] }, { id: WTYPE, org_id: ORG, name: 'WNW Discovery Call', intake_questions: [] }],
    nr_booking_pipeline_routes: [{ id: 'R1', appointment_type_id: TYPE, org_id: ORG, pipeline_id: 'default', stage_name: 'Discovery call Scheduled', move_earlier_stages_only: true, create_contact_if_missing: true }],
    team_profiles: [{ org_id: ORG, email: 'team@np.test', status: 'active' }],
    campaign_test_contacts: [{ email: 'tester@x.test', phone: null }], hub_metric_exclusions: [], profiles: [], contacts: o.contacts ?? [],
    pipelines: [{ id: 'P', org_id: ORG, legacy_key: 'default', name: 'Sales Pipeline', position: 0, archived_at: null }, { id: 'PW', org_id: ORG, legacy_key: 'pipeline-1790143608575', name: 'WNW', position: 1, archived_at: null }],
    pipeline_stages: [...[NEW, 'New Lead', 'Discovery call Scheduled'].map((name, i) => ({ id: `S${i}`, org_id: ORG, pipeline_id: 'P', legacy_key: `s${i}`, name, position: i, archived_at: null })),
      ...[NEW, 'Scheduled discovery call'].map((name, i) => ({ id: `W${i}`, org_id: ORG, pipeline_id: 'PW', legacy_key: `w${i}`, name, position: i, archived_at: null }))],
    contact_pipeline_positions: o.positions ?? [], contact_timeline: [], contact_notes: [], hub_pipeline_deals: [], hub_booking_syncs: [], contact_attribution: [],
  }
  const writes = [], rpcs = []
  let n = 0
  const like = (v, p) => new RegExp(`^${String(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*')}$`, 'i').test(String(v ?? ''))
  const db = {
    writes, rpcs, t,
    async rpc(name, a) {
      rpcs.push({ name, a })
      if (name === 'consent_state') return { data: { reason: 'no_marketing_consent' }, error: null }
      if (name === 'hub_contact_has_real_dnc') return { data: false, error: null }
      if (name === 'record_consent') return { data: null, error: null }
      if (name === 'hub_pipeline_place') {
        const to = t.pipeline_stages.find((s) => s.id === a.p_stage)
        const cur = t.contact_pipeline_positions.find((p) => p.contact_id === a.p_contact && p.pipeline_id === to.pipeline_id)
        if (cur) {
          if (a.p_only_forward && t.pipeline_stages.find((s) => s.id === cur.stage_id).position >= to.position) return { data: { placed: false, reason: 'already_further' }, error: null }
          cur.stage_id = to.id; return { data: { placed: true, moved: true }, error: null }
        }
        t.contact_pipeline_positions.push({ contact_id: a.p_contact, pipeline_id: to.pipeline_id, stage_id: to.id })
        return { data: { placed: true, moved: false }, error: null }
      }
      return { data: null, error: null }
    },
    from(table) {
      const rowsOf = (t[table] = t[table] || [])
      const filters = []
      let write = null, one = false
      const b = {}
      const chain = (f) => (...args) => { if (f) filters.push(f(...args)); return b }
      b.select = chain(); b.order = chain(); b.limit = chain(); b.range = chain(); b.not = chain(); b.or = chain()
      b.eq = chain((k, v) => (r) => r[k] === v)
      b.is = chain((k, v) => (r) => (r[k] ?? null) === v)
      b.in = chain((k, v) => (r) => v.includes(r[k]))
      b.gte = chain((k, v) => (r) => String(r[k]) >= String(v))
      b.ilike = chain((k, v) => (r) => like(r[k], v))
      for (const m of ['insert', 'update', 'upsert', 'delete']) b[m] = (payload) => { write = [m, payload]; return b }
      const run = () => {
        const hit = rowsOf.filter((r) => filters.every((f) => f(r)))
        if (write) {
          writes.push({ table, op: write[0] })
          if (write[0] === 'update') { for (const r of hit) Object.assign(r, write[1]); return { data: one ? hit[0] ?? null : hit, error: null } }
          const row = { id: `N${++n}`, merged_into_id: null, ...write[1] }
          rowsOf.push(row)
          return { data: one ? row : [row], error: null }
        }
        return { data: one ? hit[0] ?? null : hit.slice(), error: null }
      }
      b.maybeSingle = b.single = () => { one = true; return Promise.resolve(run()) }
      b.then = (res, rej) => Promise.resolve(run()).then(res, rej)
      return b
    },
  }
  return db
}
const eq2 = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const run = async (db) => L.runLapsedBookings(db, Date.now() + 30_000)
const stageIn = (db, pipeline) => db.t.pipeline_stages.find((s) => s.id === db.t.contact_pipeline_positions.find((p) => p.pipeline_id === pipeline)?.stage_id)?.name ?? null
const stageOf = (db) => db.t.pipeline_stages.find((s) => s.id === db.t.contact_pipeline_positions[0]?.stage_id)?.name ?? null

;(async () => {
  {
    const db = world(); const c = await run(db)
    const k = db.t.contacts[0], note = db.t.contact_notes[0]?.body ?? ''
    check('L_PLACED', c.placed === 1 && k?.email === 'pat@x.test' && k.tags.includes(NEW) && stageOf(db) === NEW
      && db.rpcs.some((r) => r.name === 'record_consent' && r.a.p_basis === 'opt_out_default')
      && note.includes('Discovery Call') && note.includes('Dec 22, 2026') && note.includes('Your goal: sleep') && note.includes('Topic: focus')
      && db.t.contact_timeline[0]?.source_id === 'B1' && db.rpcs.find((r) => r.name === 'hub_pipeline_place')?.a.p_source === 'automation:lapsed_booking', { c, note })
  }
  {
    // a confirmed booking, and another person's booking cancelled before confirming: neither is released
    const lead = (id, email) => ({ id, org_id: ORG, name: id, email, phone: null, verified_at: null, created_at: '2026-12-10T15:00:00Z' })
    const bk = (id, lead_id, status) => ({ id, org_id: ORG, appointment_type_id: TYPE, lead_id, status, starts_at: '2026-12-22T20:50:00Z', created_at: '2026-12-10T15:00:00Z' })
    const db = world({ leads: [lead('L1', 'a@x.test'), lead('L2', 'b@x.test')], bookings: [bk('B1', 'L1', 'confirmed'), bk('B2', 'L2', 'cancelled')] })
    await run(db)
    check('L_CONFIRMED', db.writes.length === 0, db.writes)
  }
  {
    const lead = (id, verified_at) => ({ id, org_id: ORG, name: 'Pat Sample', email: 'pat@x.test', phone: null, verified_at, created_at: '2026-12-10T15:00:00Z' })
    const bk = (id, lead_id, status) => ({ id, org_id: ORG, appointment_type_id: TYPE, lead_id, status, starts_at: '2026-12-22T20:50:00Z', created_at: '2026-12-10T15:00:00Z' })
    const db = world({ leads: [lead('L1', null), lead('L2', null)], bookings: [bk('B1', 'L1', 'released'), bk('B2', 'L2', 'confirmed')] })
    await run(db)
    check('L_OTHER', db.writes.length === 0, db.writes)
  }
  {
    const db = world({ contacts: [{ id: 'C1', org_id: ORG, email: 'pat@x.test', tags: [], merged_into_id: null }], positions: [{ contact_id: 'C1', pipeline_id: 'P', stage_id: 'S2' }] })
    await run(db)
    check('L_FORWARD', stageOf(db) === 'Discovery call Scheduled' && db.t.contacts[0].tags.includes(NEW) && db.t.contact_notes.length === 1 && db.t.contacts.length === 1, { stage: stageOf(db), notes: db.t.contact_notes.length })
  }
  {
    const db = world(); await run(db); const first = db.writes.length; await run(db)
    check('L_RERUN', db.writes.length === first, { first, after: db.writes.length })
  }
  for (const [id, email] of [['L_TEST', 'tester@x.test'], ['L_STAFF', 'team@np.test']]) {
    const db = world({ leads: [{ id: 'L1', org_id: ORG, name: 'X', email, phone: null, verified_at: null, created_at: '2026-12-10T15:00:00Z' }] })
    await run(db)
    check(id, db.writes.length === 0, db.writes)
  }
  {
    const sync = async (status, verified_at, madeMinutesAgo) => {
      const made = new Date(Date.now() - madeMinutesAgo * 60_000).toISOString()
      const db = world({
        bookings: [{ id: 'B1', org_id: ORG, appointment_type_id: TYPE, lead_id: 'L1', status, starts_at: '2026-12-22T20:50:00Z', ends_at: '2099-01-01T00:00:00Z', updated_at: made, intake_answers: null }],
        leads: [{ id: 'L1', org_id: ORG, name: 'Pat Sample', email: 'pat@x.test', phone: null, verified_at, created_at: made }],
      })
      await S.runBookingSync(db, Date.now() + 30_000)
      return db.t.contacts.length
    }
    const got = [await sync('confirmed', null, 10), await sync('confirmed', new Date().toISOString(), 10), await sync('confirmed', null, 300), await sync('released', null, 300)]
    check('L_HOLD', JSON.stringify(got) === '[0,1,1,0]', got)
  }
  {
    const off = world({ setting: null }), half = world({ setting: { types: { [TYPE]: { pipeline: 'default', stage: NEW } } } })
    await run(off); await run(half)
    check('L_OFF', off.writes.length === 0 && half.writes.length === 0, { off: off.writes.length, half: half.writes.length })
  }
  {
    const setting = { start_at: '2026-12-01T00:00:00Z', types: { [TYPE]: { pipeline: 'default', stage: NEW }, [WTYPE]: { pipeline: 'pipeline-1790143608575', stage: NEW } } }
    const lead = (id, email) => ({ id, org_id: ORG, name: id, email, phone: null, verified_at: null, created_at: '2026-12-10T15:00:00Z' })
    const bk = (id, lead_id, type) => ({ id, org_id: ORG, appointment_type_id: type, lead_id, status: 'released', starts_at: '2026-12-22T20:50:00Z', created_at: '2026-12-10T15:00:00Z' })
    const db = world({ setting, leads: [lead('L1', 'np@x.test'), lead('L2', 'wnw@x.test')], bookings: [bk('B1', 'L1', TYPE), bk('B2', 'L2', WTYPE)] })
    await run(db)
    const whoIn = (pipeline) => db.t.contact_pipeline_positions.filter((p) => p.pipeline_id === pipeline).map((p) => db.t.contacts.find((c) => c.id === p.contact_id)?.email)
    check('L_WNW', eq2(whoIn('P'), ['np@x.test']) && eq2(whoIn('PW'), ['wnw@x.test']) && stageIn(db, 'PW') === NEW, { sales: whoIn('P'), wnw: whoIn('PW') })
  }
  {
    const db = world({ setting: null }); const r = await L.dryLapsedBookings(db, '2026-12-01')
    check('L_DRY', db.writes.length === 0 && r.people.length === 1 && r.people[0].name === 'Pat Sample' && !JSON.stringify(r).includes('@'), { writes: db.writes.length, r })
  }
  H.report(rows, active, RED_OF)
})().catch((e) => { console.error(e); process.exit(1) })
