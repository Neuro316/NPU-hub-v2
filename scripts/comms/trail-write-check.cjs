#!/usr/bin/env node
// scripts/comms/trail-write-check.cjs   (inbox 018: the one place the team activity trail writes data)
// Runs the real /api/usage/batch route against an in-memory database. Checks, from intent:
//   T_USER   a page view is stored under the signed-in caller, even when the beacon body names someone else
//   T_OFF    with the kill switch off, nothing is stored
//   bodyuser  the body's user wins over the session's   {T_USER}
//   ignoreoff the kill switch is not consulted          {T_OFF}
// TAMPER=1 reddens the sum (2).
const H = require('../agent/lib/harness.cjs')
const ROUTE = 'app/api/usage/batch/route.ts'
const TAMPERS = {
  bodyuser: [[ROUTE, '{ ...e, user_id: user.id }', '{ user_id: user.id, ...e }']],
  ignoreoff: [[ROUTE, ' && (await trailOn(supabase, orgId))', '']],
}
const RED_OF = { bodyuser: ['T_USER'], ignoreoff: ['T_OFF'] }
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-trail', [ROUTE])

const ORG = '00000000-0000-0000-0000-0000000000a1', ME = '00000000-0000-4000-8000-0000000000b2', OTHER = '00000000-0000-4000-8000-0000000000c3'
let stored = [], on = true
const db = { auth: { getUser: async () => ({ data: { user: { id: ME } } }) }, from: () => ({ insert: async (r) => { stored.push(...r); return { error: null } } }) }
function NextResponse() {}
NextResponse.json = (body) => ({ body })
const load = H.install(out, {
  'next/server': { NextResponse },
  '@/lib/supabase': { createServerSupabase: () => db, createAdminSupabase: () => db },
  '@/lib/api-guard': { userInOrg: async (_d, _u, org) => org === ORG, HUB_ACCESS_TEAM_ROLES: [] },
  '@/lib/team-activity': { trailOn: async () => on },
})
const req = (events) => ({ json: async () => ({ events }) })
const ev = (o) => ({ org_id: ORG, event_type: 'page_view', event_target: '/crm', ...o })
const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })
;(async () => {
  const { POST } = load(ROUTE)
  await POST(req([ev({ user_id: OTHER })]))
  check('T_USER', stored.length === 1 && stored[0].user_id === ME, stored)
  stored = []; on = false
  await POST(req([ev({})]))
  check('T_OFF', stored.length === 0, stored)
  H.report(rows, active, RED_OF, () => require('fs').rmSync(out, { recursive: true, force: true }))
})()
