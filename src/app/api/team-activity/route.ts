// GET /api/team-activity?org_id=&user_id=&from=&to=   (ISO times; the view sends ET day bounds)
// Cameron and superadmins only (platform superadmin or team super_admin of the org). The kill switch
// (org_settings team_activity_trail { enabled: false }) answers { enabled: false } and reads nothing.
import { NextRequest, NextResponse } from 'next/server'
import { withStaff, requireOrg, forbidden, bad } from '@/lib/api-guard'
import { loadTeamActivity, trailOn } from '@/lib/team-activity'

export const dynamic = 'force-dynamic'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_DAYS = 62

export const GET = withStaff(async (req: NextRequest, ctx) => {
  const sp = req.nextUrl.searchParams
  const orgId = requireOrg(ctx, sp.get('org_id'))
  if (typeof orgId !== 'string') return orgId
  if (!(ctx.isSuperadmin || ctx.orgRoles[orgId] === 'super_admin')) return forbidden('The team activity trail is for Cameron and superadmins.')

  const enabled = await trailOn(ctx.db, orgId)
  const { data: tps, error: tErr } = await ctx.db.from('team_profiles').select('user_id, display_name').eq('org_id', orgId).eq('status', 'active').not('user_id', 'is', null)
  if (tErr) return NextResponse.json({ error: 'The team list could not be read.' }, { status: 500 })
  const members = (tps ?? []).map((t: any) => ({ user_id: t.user_id, name: t.display_name || 'Team member' }))
    .sort((a: any, b: any) => a.name.localeCompare(b.name))
  if (!enabled) return NextResponse.json({ enabled: false, members: [], entries: [] })

  const userId = sp.get('user_id')
  if (!userId) return NextResponse.json({ enabled: true, members, entries: [], truncated: false })
  if (!UUID.test(userId) || !members.some((m: any) => m.user_id === userId)) return bad('That person is not on this team.')
  const from = new Date(sp.get('from') ?? ''), to = new Date(sp.get('to') ?? '')
  if (isNaN(+from) || isNaN(+to) || to <= from || (+to - +from) / 864e5 > MAX_DAYS) return bad(`Pick a date range of up to ${MAX_DAYS} days.`)

  try {
    const { entries, truncated } = await loadTeamActivity(ctx.db, { orgId, userId, from: from.toISOString(), to: to.toISOString() })
    return NextResponse.json({ enabled: true, members, entries, truncated })
  } catch (e: any) {
    console.error(`[team-activity] org=${orgId} failed: ${String(e?.message ?? 'error').slice(0, 80)}`)
    return NextResponse.json({ error: 'The activity could not be read. Try again.' }, { status: 500 })
  }
})
