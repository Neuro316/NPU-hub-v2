// src/app/api/intake/meta/subscribe/route.ts
// GET and POST /api/intake/meta/subscribe  (STAFF ONLY: withStaff, and role admin or super_admin of the org.)
// Not public: the middleware opens only the exact path /api/intake/meta, so this path still sends an anonymous caller
// to /login.
//
// GET ?org_id=  reads the Page's subscription for this app (leadgen or not).
// POST { org_id }  subscribes this app to the Page with subscribed_fields=leadgen, then reads the subscription back.
// Answers Meta's success flag and the subscription only: never a token. Meta errors as names and numbers only.
import { NextRequest, NextResponse } from 'next/server'
import { withStaff, requireOrg, isOrgAdmin, forbidden } from '@/lib/api-guard'
import { readSubscription, subscribeLeadgen, configured, metaErrorName } from '@/lib/ads/meta'

export const dynamic = 'force-dynamic'

const NOT_SET = 'Meta is not connected: META_SYSTEM_USER_TOKEN or META_PAGE_ID is not set in this deployment.'

export const GET = withStaff(async (req: NextRequest, ctx) => {
  const orgId = requireOrg(ctx, req.nextUrl.searchParams.get('org_id'))
  if (typeof orgId !== 'string') return orgId
  if (!isOrgAdmin(ctx, orgId)) return forbidden('Only an admin can see the Meta subscription.')
  if (!configured()) return NextResponse.json({ error: NOT_SET }, { status: 409 })
  try {
    return NextResponse.json({ ok: true, subscription: await readSubscription() })
  } catch (e) {
    console.error(`[meta-subscribe] read failed: ${metaErrorName(e)}`)
    return NextResponse.json({ error: `Meta answered ${metaErrorName(e)}.` }, { status: 502 })
  }
})

export const POST = withStaff(async (req: NextRequest, ctx) => {
  const body = await req.json().catch(() => null)
  const orgId = requireOrg(ctx, body?.org_id)
  if (typeof orgId !== 'string') return orgId
  if (!isOrgAdmin(ctx, orgId)) return forbidden('Only an admin can subscribe the Page.')
  if (!configured()) return NextResponse.json({ error: NOT_SET }, { status: 409 })
  try {
    const r = await subscribeLeadgen()
    const subscription = await readSubscription()
    console.info(`[meta-subscribe] subscribe success=${r.success} leadgen=${subscription.leadgen}`)
    return NextResponse.json({ ok: true, success: r.success, subscription })
  } catch (e) {
    console.error(`[meta-subscribe] subscribe failed: ${metaErrorName(e)}`)
    return NextResponse.json({ error: `Meta answered ${metaErrorName(e)}.` }, { status: 502 })
  }
})
