import { NextRequest, NextResponse } from 'next/server'
import { createAdminSupabase, createServerSupabase } from '@/lib/supabase'
import { userInOrg, HUB_ACCESS_TEAM_ROLES } from '@/lib/api-guard'
import { trailOn } from '@/lib/team-activity'

// POST /api/usage/batch — receives batched usage events from sendBeacon.
// Inbox 018: the row's user is the signed-in caller (session cookie), never the body, and the org must be one the
// caller belongs to. Nothing is written when the team activity kill switch is off. Telemetry never errors out.
export async function POST(request: NextRequest) {
  try {
    const { data: { user } } = await createServerSupabase().auth.getUser()
    if (!user) return NextResponse.json({ ok: true, count: 0 })
    const body = await request.json()
    const events = body.events

    if (!Array.isArray(events) || events.length === 0) {
      return NextResponse.json({ ok: true })
    }

    // Cap batch size to prevent abuse
    const supabase = createAdminSupabase()
    const memberOf = new Map<string, boolean>()
    const rows: any[] = []
    for (const e of events.slice(0, 50)) {
      const orgId = e?.org_id
      if (typeof orgId !== 'string') continue
      if (!memberOf.has(orgId)) memberOf.set(orgId, (await userInOrg(supabase, user.id, orgId, HUB_ACCESS_TEAM_ROLES)) && (await trailOn(supabase, orgId)))
      if (memberOf.get(orgId)) rows.push({ ...e, user_id: user.id })
    }
    if (rows.length) await supabase.from('usage_events').insert(rows)

    return NextResponse.json({ ok: true, count: rows.length })
  } catch {
    // Never fail — telemetry endpoint must be silent
    return NextResponse.json({ ok: true })
  }
}
