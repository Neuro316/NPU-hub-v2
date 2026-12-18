#!/usr/bin/env node
// scripts/comms/actor-tamper.cjs   (hub_270: who made every call, note and pipeline move)
//
// Runs the real routes against an in-memory database, signed in as one test team member. The database stub refuses a
// call_logs status outside the live call_logs_status_check. Checks, from intent:
//   A_OUT      an outbound browser call is logged with the signed-in caller, even when the body names someone else
//   A_IN       answering an inbound call records the answerer, with a status the database accepts
//   A_CELL     the forwarded cell answering is marked cell_forward, only where no person answered, and only when signed
//   A_NOTE     a note typed in the Hub is inserted with the signed-in caller, even when the body names someone else
//   A_MOVE     a pipeline move from the Hub passes the signed-in caller to the database, not the body's
//   A_LABEL    a person shows by name, the cell and the system by label, an old row by nothing
//   A_GUARD    the migration makes a signed-in browser's actor its own login and unchangeable
//
//   outnull     the outbound row has no actor                          {A_OUT}
//   answered    the old 'answered' status, which the database refuses  {A_IN}
//   cellany     the cell mark overwrites a person                      {A_CELL}
//   notebody    the note's author comes from the request body          {A_NOTE}
//   movebody    the move's actor comes from the request body           {A_MOVE}
//   unknownsys  a row with no actor at all reads "System"              {A_LABEL}
//   forge       the trigger keeps an actor the browser sent            {A_GUARD}
// TAMPER=1 reddens the sum (7).
const fs = require('fs'), path = require('path')
const H = require('../agent/lib/harness.cjs')

const TOKEN = 'app/api/voice/token/route.ts', ANSWERED = 'app/api/voice/answered/route.ts', CELL = 'app/api/twilio/forward-answered/route.ts'
const NOTES = 'app/api/crm/notes/route.ts', MOVE = 'app/api/crm/pipeline-positions/route.ts', LABEL = 'lib/actor.ts'
const TAMPERS = {
  outnull: [[TOKEN, 'actor_user_id: user.id, actor_source: ACTOR.browser,', 'actor_source: ACTOR.browser,']],
  answered: [[ANSWERED, ".update({ status: 'in_progress' })", ".update({ status: 'answered' })"]],
  cellany: [[CELL, "      .is('actor_user_id', null)\n", '']],
  notebody: [[NOTES, 'actor_user_id: ctx.userId,', 'actor_user_id: input.actor_user_id,']],
  movebody: [[MOVE, 'await setStage(ctx.db, contactId, stageId, ctx.userId,', 'await setStage(ctx.db, contactId, stageId, body.actor,']],
  unknownsys: [[LABEL, "  return null\n}", "  return 'System'\n}"]],
  forge: [],
}
const RED_OF = { outnull: ['A_OUT'], answered: ['A_IN'], cellany: ['A_CELL'], notebody: ['A_NOTE'], movebody: ['A_MOVE'], unknownsys: ['A_LABEL'], forge: ['A_GUARD'] }
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-actor', ['lib/inbound-voice.ts', TOKEN, ANSWERED, CELL, NOTES])

const ORG = '00000000-0000-0000-0000-0000000000a1', C = '00000000-0000-4000-8000-000000000001', STAGE = '00000000-0000-4000-8000-000000000005'
const ME = '00000000-0000-4000-8000-0000000000b2', OTHER = '00000000-0000-4000-8000-0000000000c3', TM = 'tm-me'
const STATUSES = ['ringing', 'in_progress', 'completed', 'missed', 'voicemail', 'failed']

// A small database that applies writes, so a filtered update changes only the rows it matches.
function memDb() {
  const data = {
    contacts: [{ id: C, org_id: ORG, phone: '+18285550100', merged_into_id: null }],
    call_logs: [
      { id: 'in1', org_id: ORG, contact_id: null, external_call_sid: 'CAin', direction: 'inbound', status: 'ringing', actor_user_id: null, actor_source: 'system:inbound_call' },
      { id: 'in2', org_id: ORG, contact_id: null, external_call_sid: 'CAtaken', direction: 'inbound', status: 'completed', actor_user_id: OTHER, actor_source: 'browser' },
    ],
    team_members: [{ id: TM, org_id: ORG, user_id: ME, is_active: true }],
    profiles: [{ id: ME, role: 'facilitator' }],
    org_members: [{ id: 'om', organization_id: ORG, user_id: ME }],
    contact_notes: [],
  }
  const rpcs = []
  const db = {
    data, rpcs,
    auth: { getUser: async () => ({ data: { user: { id: ME } } }) },
    rpc: async (name, args) => { rpcs.push({ name, args }); return { data: {}, error: null } },
    from(table) {
      const ops = []
      const b = {}
      for (const m of ['select', 'eq', 'neq', 'is', 'not', 'in', 'order', 'limit', 'range', 'insert', 'update', 'delete', 'upsert', 'like', 'ilike', 'or', 'gte', 'lt']) b[m] = (...a) => { ops.push([m, a]); return b }
      const run = (mode) => {
        const all = (data[table] = data[table] || [])
        const match = (r) => ops.every(([m, a]) => (m === 'eq' ? r[a[0]] === a[1] : m === 'is' ? (r[a[0]] ?? null) === a[1] : true))
        const write = ops.find((o) => ['insert', 'update'].includes(o[0]))
        const payload = write && write[1][0]
        if (payload && table === 'call_logs' && payload.status && !STATUSES.includes(payload.status)) return { data: null, error: { code: '23514' } }
        let rows
        if (write && write[0] === 'insert') { const row = { id: `${table}-${all.length + 1}`, ...payload }; all.push(row); rows = [row] }
        else { rows = all.filter(match); if (write) rows.forEach((r) => Object.assign(r, payload)) }
        return { data: mode === 'many' ? rows : rows[0] || null, error: null }
      }
      b.maybeSingle = () => Promise.resolve(run('one'))
      b.single = () => Promise.resolve(run('one'))
      b.then = (res, rej) => Promise.resolve(run('many')).then(res, rej)
      return b
    },
  }
  return db
}

let db
let signed = true
const json = (body, init) => ({ status: (init && init.status) || 200, body })
function NextResponse(body, init) { return { status: (init && init.status) || 200, body } }
NextResponse.json = json
const nothing = async () => null
const load = H.install(out, {
  'next/server': { NextResponse },
  '@/lib/supabase': { createServerSupabase: () => db, createAdminSupabase: () => db },
  '@/lib/api-guard': {
    withStaff: (h) => (req, route) => h(req, { userId: ME, orgIds: [ORG], db }, (route && route.params) || {}),
    requireOrg: (_ctx, orgId) => orgId,
    requireOrgMember: async (orgId) => ({ userId: ME, orgId, db }),
    bad: (msg) => json({ error: msg }, { status: 400 }),
  },
  '@/lib/crm-server': { getOrCreateConversation: async () => ({ id: 'cv' }), bumpConversation: nothing, logActivity: nothing, isDNC: async () => false, updateLastContacted: nothing },
  '@/lib/twilio-org': { getOrgTwilioConfig: async () => ({ account_sid: 'a', api_key: 'k', api_secret: 's', twiml_app_sid: 't' }), generateOrgVoiceToken: () => 'token', getVoiceCallerId: () => '+18285550000', findOrgNumber: () => null },
  '@/lib/click-to-call/verify': { verifyTwilioWebhook: async (r) => (signed ? { params: r.params, orgId: ORG } : null) },
  '@/lib/pipelines/positions': {
    setStage: async (d, contact, stage, actor, source) => { await d.rpc('hub_pipeline_set_stage', { p_contact: contact, p_stage: stage, p_actor: actor, p_source: source }) },
    loadPositions: async () => [], removeFromPipeline: async () => true,
  },
})
const req = (body) => ({ json: async () => body })
const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })

;(async () => {
  db = memDb()
  await load(TOKEN).POST(req({ contact_id: C, actor_user_id: OTHER }))
  const o = db.data.call_logs.find((r) => r.direction === 'outbound') || {}
  check('A_OUT', o.actor_user_id === ME && o.team_member_id === TM, o)

  db = memDb()
  await load(ANSWERED).POST(req({ call_sid: 'CAin' }))
  const a = db.data.call_logs[0]
  check('A_IN', a.actor_user_id === ME && a.team_member_id === TM && a.status === 'in_progress', a)

  db = memDb()
  const cell = load(CELL)
  const hit = (sid) => cell.POST({ params: { CallStatus: 'in-progress', ParentCallSid: sid } })
  signed = false
  const refused = await hit('CAin')
  const untouched = db.data.call_logs[0].actor_source === 'system:inbound_call'
  signed = true
  await hit('CAin'); await hit('CAtaken')
  const [c1, c2] = db.data.call_logs
  check('A_CELL', refused.status === 403 && untouched && c1.actor_source === 'cell_forward' && c2.actor_source === 'browser' && c2.actor_user_id === OTHER, { c1, c2, untouched })

  db = memDb()
  const made = await load(NOTES).POST(req({ org_id: ORG, contact_id: C, body: 'Called, left a message', actor_user_id: OTHER, author_id: 'x' }))
  const n = db.data.contact_notes[0] || {}
  check('A_NOTE', made.status === 200 && n.actor_user_id === ME && n.author_id === TM && n.actor_source === 'hub_ui', n)

  db = memDb()
  await load(MOVE).POST(req({ contact_id: C, stage_id: STAGE, actor: OTHER }))
  const m = db.rpcs.find((r) => r.name === 'hub_pipeline_set_stage')
  check('A_MOVE', m && m.args.p_actor === ME && m.args.p_source === 'manual', m)

  const { actorLabel } = load(LABEL)
  const names = new Map([[ME, 'Test Member']])
  const got = [{ actor_user_id: ME }, { actor_source: 'cell_forward' }, { actor_source: 'system:shared_phone' }, {}].map((r) => actorLabel(r, names))
  check('A_LABEL', JSON.stringify(got) === JSON.stringify(['Test Member', 'Forwarded cell', 'System', null]), got)

  let sql = fs.readFileSync(path.join(H.ROOT, 'supabase/migrations/hub_270_call_note_actor.sql'), 'utf8').replace(/\r\n/g, '\n')
  if (active.includes('forge')) sql = sql.replace('new.actor_user_id := auth.uid();', 'new.actor_user_id := coalesce(new.actor_user_id, auth.uid());')
  const guards = ['call_logs', 'contact_notes'].every((t) => sql.includes(`create trigger hub_stamp_actor before insert or update on public.${t}\n`))
  check('A_GUARD', guards && sql.includes('new.actor_user_id := auth.uid();') && sql.includes('new.actor_user_id := old.actor_user_id;'), { guards })

  H.report(rows, active, RED_OF, () => fs.rmSync(out, { recursive: true, force: true }))
})()
