// src/app/api/webhooks/klaviyo-cyy/route.ts
// POST /api/webhooks/klaviyo-cyy  (PUBLIC: under /api/webhooks, which src/lib/supabase-middleware.ts already lets
// through; no middleware change). The Klaviyo live feed for Choose Your Year (hub-ingest inbox 015): a Klaviyo flow
// "Added to list Ry8nWX" with one Webhook action posts the new member's profile here, one sign-up per call.
//
// Its own check, first: Authorization: Bearer <HUB_KLAVIYO_WEBHOOK_SECRET> (a header set on the flow's webhook action),
// compared in constant time, before the body is read. Missing or wrong answers 401 and writes nothing; an unset or short
// secret (under 32 characters) refuses every call.
//
// Body: a JSON object of profile fields named like the CSV export's columns (email, first_name, last_name, cyy_q1,
// cyy_q1_slug, cyy_q2, cyy_q2_slug, cyy_mobile_phone, cyy_sms_reminders_opt_in, cyy_utm_source ... cyy_utm_term,
// cyy_referrer, cyy_registered_at, cyy_signup_page, cyy_consent_version, cyy_has_question, cyy_question, profile_id).
// The flow's template sends the profile id as "profile_id": "{{ person.KlaviyoID|default:'' }}" (the 26-character
// 01... id, the export's "Klaviyo ID" column). Never "{{ person.id }}": that is Klaviyo's external Unique ID, which these
// profiles lack, and it renders "None". A profile_id of "None", "null" or empty is dropped (klaviyo-webhook.ts), so the
// record falls back to klaviyo:<lowercased email>, never klaviyo:None.
// It becomes a one-row CSV (webhookCsv) and goes through the staff import's own planImport and writeImport: the same
// contact match, first touch (written once, never overwritten), hook (hookFromUtm with hub_cyy.extra_hook_codes),
// registration record (klaviyo:<profile id or email>), tags, card at Registered and consent. Consent text is never read
// from the body: it comes from the page version only (klaviyo-webhook.ts).
//
// A repeat delivery writes nothing (its registration record is found by external_id). A staff test (THE rule the backfill
// uses, isStaffTest: a staff domain, a +test tag, hub_cyy.test_emails or cyy_utm_source test; Shane's Dec 8 ruling) is
// answered 200 {"skipped":"staff_test"} before planning, and writes nothing: no contact, record, tag, card or consent.
// While an active campaign route listens on a tag or stage this writes, nothing is written and the
// answer is 409 held, so nothing ever enrolls from here; the sign-up is picked up by the CSV import once the route is off.
// Never sends and never opens a call task. It enrolls in one case only (inbox 023): an SMS marketing grant from the
// text box enrolls the contact in the text campaign named by hub_cyy.sms_campaign_id (cyy-sms-enroll.ts). An unknown Supabase project never writes (503).
// Logs carry counts and codes only: never the body, a name, an email, a phone or an answer.
import { NextRequest, NextResponse } from 'next/server'
import { createAdminSupabase } from '@/lib/supabase'
import { intakeAuthorized, bookingOrg } from '@/lib/ads/booking-events'
import { serverProject, planImport, writeImport } from '@/lib/ads/klaviyo-import'
import { webhookCsv, webhookCampaignHint, webhookStaffSkip, WEBHOOK_MAX_CHARS } from '@/lib/ads/klaviyo-webhook'
import { loadCyySettings } from '@/lib/ads/zoom-import'
import { inCampaign } from '@/lib/campaigns/run'
import { readTestEmails } from '@/lib/ads/registrations'

export const dynamic = 'force-dynamic'
export const maxDuration = 60
export const fetchCache = 'force-no-store'

const TAG = '[klaviyo-cyy-webhook]'

export async function POST(req: NextRequest) {
  if (!intakeAuthorized(req.headers.get('authorization'), process.env.HUB_KLAVIYO_WEBHOOK_SECRET)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  const raw = await req.text().catch(() => '')
  if (raw.length > WEBHOOK_MAX_CHARS) return NextResponse.json({ error: 'too_large' }, { status: 413 })
  let body: unknown = null
  try { body = JSON.parse(raw) } catch { body = null }
  const mapped = webhookCsv(body)
  if (!mapped.ok) return NextResponse.json({ error: 'invalid', reason: mapped.reason }, { status: 400 })
  if (serverProject().kind === 'unknown') {
    console.error(`${TAG} refused: unknown project`)
    return NextResponse.json({ error: 'not_available' }, { status: 503 })
  }
  const db = createAdminSupabase()
  try {
    const org = await bookingOrg(db)
    if (!org.orgId) {
      console.error(`${TAG} problem=${org.problem}`)
      return NextResponse.json({ error: org.problem }, { status: 503 })
    }
    // the campaign of this sign-up: its campaign_key, Klaviyo list or utm_campaign; none is Dec 15 (hub_271)
    const hint = webhookCampaignHint(body), orgId = org.orgId
    return await inCampaign(db, orgId, hint, TAG, async (resolved) => {
      const cyy = await loadCyySettings(db, orgId)
      if (webhookStaffSkip(mapped, readTestEmails((cyy as { test_emails?: unknown } | null)?.test_emails))) {
        console.info(`${TAG} skipped reason=staff_test`)
        return NextResponse.json({ skipped: 'staff_test' })
      }
      const plan = await planImport(db, orgId, mapped.csv)
      if (plan.problem) {
        console.error(`${TAG} problem=${plan.problem}`)
        return NextResponse.json({ error: plan.problem }, { status: 503 })
      }
      if (!plan.plans.length) {
        const reason = plan.read.skipped[0]?.reason ?? 'no_row'
        console.info(`${TAG} skipped reason=${reason}`)
        return NextResponse.json({ ok: true, outcome: 'skipped', reason })
      }
      if (plan.blockedBy.length) {
        console.warn(`${TAG} held routes=${plan.blockedBy.length}`)
        return NextResponse.json({ error: 'held', routes: plan.blockedBy }, { status: 409 })
      }
      // a sign-up nobody can place keeps why, for the dashboard's Unassigned row
      if (resolved.why) for (const x of plan.plans) if (x.leadEvent) x.leadEvent.metadata = { ...(x.leadEvent.metadata as Record<string, unknown>), unassigned_reason: resolved.why }
      const r = await writeImport(db, orgId, plan, null)
      const outcome = r.contactsCreated ? 'created' : r.leadEvents ? 'registered' : r.rowsUnchanged ? 'duplicate' : 'updated'
      console.info(`${TAG} outcome=${outcome} enrolled=${r.smsEnrolled} created=${r.contactsCreated} attribution=${r.attributionRows} lead=${r.leadEvents} tags=${r.tagsAdded} consent=${r.consentGrants} card=${r.cardsPlaced} errors=${r.errors.map((e) => `${e.step}:${e.code}`).join(',') || 'none'}`)
      if (r.errors.length) return NextResponse.json({ error: 'partial', outcome }, { status: 500 })
      return NextResponse.json({ ok: true, outcome, enrolled: r.smsEnrolled })
    })
  } catch (e) {
    console.error(`${TAG} failed: ${(e as Error).message}`)
    return NextResponse.json({ error: 'failed' }, { status: 500 })
  }
}
