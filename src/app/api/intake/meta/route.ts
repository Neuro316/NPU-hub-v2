// src/app/api/intake/meta/route.ts
// GET and POST /api/intake/meta  (PUBLIC, exact path in src/lib/supabase-middleware.ts; coordinator, hub-ingest-chat-inbox
// 002, Dec 2 2026). Meta's lead ads webhook: Page object, leadgen field (hub-ingest inbox 010 section 4).
//
// GET (verification): answers hub.challenge as plain text only when hub.mode is subscribe and hub.verify_token equals
// env META_WEBHOOK_VERIFY_TOKEN (constant time). Otherwise 403. An unset or short token refuses everything.
// POST: the RAW body is read first and X-Hub-Signature-256 is checked as HMAC SHA-256 of it with env META_APP_SECRET
// (constant time) before the body is parsed or anything is read or written. Missing or wrong: 401. Only object page,
// field leadgen and page id = env META_PAGE_ID are handled; anything else is ignored and the log says so.
// Each lead is read from the Graph API with its form, then planned and written by src/lib/ads/meta-leads.ts.
// Idempotent on lead id: a stored lead answers 200 and writes nothing. A Graph or database failure answers non-200 so
// Meta retries; a lead stored whose call-task step or card move was held back still answers 200. An unknown Supabase
// project answers 503 and writes nothing. A malformed hub_cyy.meta_form_ids answers 503 (Meta retries after it is fixed).
// Never logs the body or a lead's fields: lead ids, form ids, counts and codes only.
import { NextRequest, NextResponse } from 'next/server'
import { createAdminSupabase } from '@/lib/supabase'
import { serverProject } from '@/lib/ads/klaviyo-import'
import { bookingOrg } from '@/lib/ads/booking-events'
import { loadCyySettings } from '@/lib/ads/zoom-import'
import { resolveCampaign, type Resolved } from '@/lib/campaigns/campaigns'
import { runInCampaign } from '@/lib/campaigns/active'
import { planCallTasks, writeCallTasks } from '@/lib/ads/call-tasks'
import { metaErrorName } from '@/lib/ads/meta'
import {
  verifyChallenge, signatureValid, leadgenChanges, loadMetaContext, storedLeadIds, fetchLeads, planMetaLeads, writeMetaPlans,
} from '@/lib/ads/meta-leads'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams
  const challenge = verifyChallenge({ mode: q.get('hub.mode'), token: q.get('hub.verify_token'), challenge: q.get('hub.challenge') },
    process.env.META_WEBHOOK_VERIFY_TOKEN)
  if (challenge === null) {
    console.warn('[meta-webhook] verification refused')
    return new NextResponse('forbidden', { status: 403 })
  }
  console.info('[meta-webhook] verification answered')
  return new NextResponse(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } })
}

export async function POST(req: NextRequest) {
  const raw = Buffer.from(await req.arrayBuffer())
  if (!signatureValid(raw, req.headers.get('x-hub-signature-256'), process.env.META_APP_SECRET)) {
    console.warn('[meta-webhook] signature refused')
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  let body: unknown = null
  try { body = JSON.parse(raw.toString('utf8')) } catch { return NextResponse.json({ error: 'invalid' }, { status: 400 }) }
  const { leads, ignored } = leadgenChanges(body, process.env.META_PAGE_ID)
  if (ignored.length) console.info(`[meta-webhook] ignored ${ignored.join(',')}`)
  if (!leads.length) return NextResponse.json({ ok: true, leads: 0 })
  if (serverProject().kind === 'unknown') {
    console.error(`[meta-webhook] leads=${leads.map((l) => l.leadId).join(',')} refused: unknown project`)
    return NextResponse.json({ error: 'not_available' }, { status: 503 })
  }

  const db = createAdminSupabase()
  let step = 'org'
  try {
    const org = await bookingOrg(db)
    if (!org.orgId) {
      console.error(`[meta-webhook] problem=${org.problem}`)
      return NextResponse.json({ error: org.problem }, { status: 503 })
    }
    const orgId = org.orgId
    step = 'stored'
    const stored = await storedLeadIds(db, orgId, leads.map((l) => l.leadId))
    const fresh = leads.filter((l) => !stored.has(l.leadId))
    if (!fresh.length) {
      console.info(`[meta-webhook] leads=${leads.map((l) => l.leadId).join(',')} outcome=duplicate`)
      return NextResponse.json({ ok: true, outcome: 'duplicate' })
    }
    // each lead belongs to the campaign whose settings list its form (hub_271); a form no campaign lists is Dec 15's
    // "other form" lead, as before. One batch per campaign, each inside its own settings and pipeline.
    const groups = new Map<string, { camp: Resolved['campaign']; leads: typeof fresh }>()
    const byForm = new Map<string, Resolved>()
    for (const l of fresh) {
      const fk = l.formId ?? ''
      if (!byForm.has(fk)) byForm.set(fk, await resolveCampaign(db, orgId, { formId: l.formId }))
      const r = byForm.get(fk)!
      const g = groups.get(r.campaign.key) ?? { camp: r.campaign, leads: [] as typeof fresh }
      g.leads.push(l); groups.set(r.campaign.key, g)
    }
    let outcome = 'written'
    for (const g of Array.from(groups.values())) {
      const res = await runInCampaign(g.camp, async (): Promise<Response | null> => {
        step = 'settings'
        const c = await loadMetaContext(db, orgId)
        if (!c.ctx) {
          console.error(`[meta-webhook] problem=${c.problem} ${c.problemDetail ?? ''}`.trim())
          return NextResponse.json({ error: c.problem }, { status: 503 })
        }
        step = 'graph'
        const items = await fetchLeads(g.leads)
        step = 'plan'
        const plans = await planMetaLeads(db, c.ctx, items)
        step = 'write'
        const r = await writeMetaPlans(db, c.ctx, plans, items, null)
        for (const p of plans) {
          console.info(`[meta-webhook] lead=${p.leadId} form=${p.formId} cyy=${p.cyy} match=${p.match} consent=${p.consent.length} held=${[...p.tagsHeld.length ? ['tags'] : [], ...p.placeHeld ? ['card'] : []].join('+') || 'none'} unknown_questions=${p.unknownQuestions.length}`)
        }
        if (r.errors.length) {
          console.error(`[meta-webhook] errors=${r.errors.map((e) => `${e.lead}:${e.step}:${e.code}`).join(',')}`)
          return NextResponse.json({ error: 'partial' }, { status: 500 })
        }
        // the call-task step: a new Meta lead has not attended, so it gets no task; it runs as everywhere else, and its
        // failure never makes Meta retry a lead that is stored
        if (r.cyyContactIds.length) {
          try {
            const ct = await planCallTasks(db, orgId, await loadCyySettings(db, orgId).catch(() => null), r.cyyContactIds, { pipelines: c.ctx.pipelines })
            const t = await writeCallTasks(db, ct)
            console.info(`[meta-webhook] call tasks created=${t.created} closed=${t.closed} errors=${t.errors.length}`)
          } catch (e) { console.error(`[meta-webhook] call tasks failed: ${(e as Error).message}`) }
        }
        console.info(`[meta-webhook] wrote contacts=${r.contactsCreated} attribution=${r.attributionRows} consent=${r.consentGrants} leads=${r.leadEvents} cards=${r.cardsPlaced} stored=${r.alreadyStored}`)
        return null
      })
      if (res) return res
      step = 'org'
    }
    return NextResponse.json({ ok: true, outcome })
  } catch (e) {
    const name = step === 'graph' ? metaErrorName(e) : (e as Error).message
    console.error(`[meta-webhook] step=${step} failed: ${name}`)
    return NextResponse.json({ error: 'failed' }, { status: step === 'graph' ? 502 : 500 })
  }
}
