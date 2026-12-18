// GET /api/metrics/home-kpis?range=7|30|month (default 30)&campaign=<key> (default: the current campaign)
// "Key numbers to watch" on the Hub home: the eleven card values, statuses and targets only (src/lib/metrics/home-kpis.ts),
// read with the service role (src/lib/metrics/home-kpis-load.ts). For platform superadmins and Neuro Progeny org admins.
// The admin check is strictOrgAdmin (org_members owner or admin, or profiles admin or superadmin with an org_members
// row), not isOrgAdmin: team_profiles cannot vouch for itself (ruled 2026-11-08), and these are company numbers.
// The org is always Neuro Progeny (the only org with these metrics), never one the request names.
// /api/metrics/summary and /api/analytics/ads keep their superadmin-only gate.
import { NextRequest, NextResponse } from 'next/server'
import { withStaff, forbidden, strictOrgAdmin } from '@/lib/api-guard'
import { loadHomeKpis } from '@/lib/metrics/home-kpis-load'
import { parseRange, HOME_KPI_ORG } from '@/lib/metrics/home-kpis'

export const dynamic = 'force-dynamic'
export const maxDuration = 60
const ONLY = 'Key numbers are for superadmins and org admins.'

export const GET = withStaff(async (req: NextRequest, ctx) => {
  if (!ctx.isSuperadmin && !(await strictOrgAdmin(ctx.db, ctx.userId, HOME_KPI_ORG))) return forbidden(ONLY)
  try {
    return NextResponse.json(await loadHomeKpis(ctx.db, parseRange(req.nextUrl.searchParams.get('range')), new Date(), req.nextUrl.searchParams.get('campaign')))
  } catch {
    return NextResponse.json({ error: 'The key numbers could not be loaded.' }, { status: 500 })
  }
})
