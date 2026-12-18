// src/app/api/intake/meta/pull/route.ts
// POST /api/intake/meta/pull  (STAFF ONLY: withStaff, roles super_admin, admin or team_member of the org.)
// Not public: the middleware opens only the exact path /api/intake/meta, so this path still sends an anonymous caller
// to /login. The Meta leads tab on /ads/import (hub-ingest inbox 010 section 6).
//
// Body: { org_id, action, form_ids?, since?, preview_hash?, confirm? }
//   env      the Supabase project this server writes to (the screen's banner)
//   test     the Meta connection test: token accepted or the error, the Page's name, this app's leadgen subscription,
//            the Page's forms with ids and names. No personal data, no token.
//   preview  reads the chosen forms' leads since the date from the Graph API and plans each with the same functions as
//            the webhook; writes nothing; answers counts and a hash of the plans
//   write    reads and plans again on the server, refuses when the plans differ from the preview (preview_hash), then
//            writes. writeGate: nonprod writes; production only with confirm === 'PRODUCTION'; an unknown project never.
// The catch-up for leads the webhook missed, made before the subscription, or not delivered in Development mode.
// Never sends, never enrolls. Logs carry counts, form ids and codes only.
import { NextRequest, NextResponse } from 'next/server'
import { withStaff, type StaffContext, requireOrg, bad } from '@/lib/api-guard'
import { withRequestCampaign } from '@/lib/campaigns/run'
import { writeGate, gateText } from '@/lib/ads/contract'
import { serverProject } from '@/lib/ads/klaviyo-import'
import { loadCyySettings } from '@/lib/ads/zoom-import'
import { planCallTasks, writeCallTasks } from '@/lib/ads/call-tasks'
import { connectionTest, configured, metaErrorName } from '@/lib/ads/meta'
import { loadMetaContext, pullLeads, planMetaLeads, writeMetaPlans, summariseMeta, planHash, type MetaPlan } from '@/lib/ads/meta-leads'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

const ACTIONS = ['env', 'test', 'preview', 'write'] as const
type Action = (typeof ACTIONS)[number]
const FORM_ID = /^\d{1,30}$/
const DAY = /^\d{4}-\d{2}-\d{2}$/

const PROBLEMS: Record<string, string> = {
  pipeline_missing: 'The Choose Your Year Dec 15 pipeline is not set up in this workspace yet (migration hub_255).',
  settings_malformed: 'The Choose Your Year settings (hub_cyy) are malformed, so no Meta lead can be written until they are fixed:',
}

function view(plans: MetaPlan[], hash: string, ctxSettings: { formIds: string[]; smsKinds: Record<string, string> }) {
  return {
    environment: serverProject(), hash, summary: summariseMeta(plans),
    settings: { meta_form_ids: ctxSettings.formIds, meta_form_sms_kinds: ctxSettings.smsKinds },
    // per lead: ids, counts and codes only; no names, emails, phones or answers
    leads: plans.map((p) => ({ lead_id: p.leadId, form_id: p.formId, cyy: p.cyy, match: p.match, hook: p.hook, create: !!p.create,
      attribution: !!p.attribution, tags: p.tagsWritten.length, tags_held: p.tagsHeld.length, consent: p.consent.map((g) => `${g.channel}:${g.kind}`),
      consent_skipped: p.consentSkipped, lead_event: !!p.leadEvent, place: p.place, place_held: p.placeHeld, unknown_questions: p.unknownQuestions })),
  }
}

async function handlePost(req: NextRequest, ctx: StaffContext): Promise<Response> {
  const body = await req.json().catch(() => null)
  const orgId = requireOrg(ctx, body?.org_id)
  if (typeof orgId !== 'string') return orgId
  const action = body?.action as Action
  if (!ACTIONS.includes(action)) return bad('Unknown action.')
  const environment = serverProject()
  if (action === 'env') return NextResponse.json({ ok: true, environment })
  if (!configured()) return NextResponse.json({ error: 'Meta is not connected: META_SYSTEM_USER_TOKEN or META_PAGE_ID is not set in this deployment.', environment }, { status: 409 })
  if (action === 'test') {
    const t = await connectionTest()
    let settings: { problem: string | null } = { problem: null }
    try { const c = await loadMetaContext(ctx.db, orgId); settings = { problem: c.problem ? [PROBLEMS[c.problem] ?? c.problem, c.problemDetail].filter(Boolean).join(' ') : null } }
    catch { settings = { problem: 'The settings could not be read. Try again.' } }
    console.info(`[meta-pull] test org=${orgId} token=${t.token === 'accepted' ? 'accepted' : 'refused'}`)
    return NextResponse.json({ ok: true, environment, test: t, settings_problem: settings.problem })
  }

  const formIds: string[] = Array.isArray(body?.form_ids) ? body.form_ids.map((x: unknown) => String(x ?? '').trim()) : []
  if (!formIds.length || formIds.some((x) => !FORM_ID.test(x))) return bad('Choose at least one form.')
  const since = String(body?.since ?? '')
  if (!DAY.test(since) || !Number.isFinite(Date.parse(`${since}T00:00:00Z`))) return bad('Choose a since date.')
  if (action === 'write') {
    const gate = writeGate(environment, body?.confirm)
    if (!gate.ok) return NextResponse.json({ error: gateText(gate.reason, environment), environment }, { status: 403 })
  }

  let step = 'settings'
  try {
    const c = await loadMetaContext(ctx.db, orgId)
    if (!c.ctx) {
      const text = [PROBLEMS[c.problem!] ?? c.problem, c.problemDetail].filter(Boolean).join(' ')
      return NextResponse.json({ error: text, problem: c.problem, environment }, { status: 409 })
    }
    step = 'graph'
    const items = await pullLeads(formIds, new Date(`${since}T00:00:00Z`))
    step = 'plan'
    const plans = await planMetaLeads(ctx.db, c.ctx, items)
    const hash = planHash(plans)
    const v = view(plans, hash, c.ctx.settings)
    const s = v.summary
    console.info(`[meta-pull] ${action} org=${orgId} forms=${formIds.join(',')} leads=${s.leadsRead} new=${s.newContacts} matched=${s.matched} stored=${s.alreadyStored} cyy=${s.cyyForms} other=${s.otherForms}`)
    if (action === 'preview') return NextResponse.json({ ok: true, ...v })
    if (body?.preview_hash !== hash) return bad('The leads or the contacts changed since the preview. Preview again, then write.', v)
    step = 'write'
    const r = await writeMetaPlans(ctx.db, c.ctx, plans, items, ctx.userId)
    console.info(`[meta-pull] wrote org=${orgId} contacts=${r.contactsCreated} attribution=${r.attributionRows} consent=${r.consentGrants} leads=${r.leadEvents} cards=${r.cardsPlaced} stored=${r.alreadyStored} errors=${r.errors.length}`)
    let call_tasks: Record<string, unknown> | null = null
    if (r.cyyContactIds.length) {
      try {
        const ct = await planCallTasks(ctx.db, orgId, await loadCyySettings(ctx.db, orgId).catch(() => null), r.cyyContactIds, { pipelines: c.ctx.pipelines })
        const t = await writeCallTasks(ctx.db, ct)
        call_tasks = { off: ct.off, created: t.created, closed: t.closed, errors: t.errors }
      } catch (e) { console.error(`[meta-pull] call tasks org=${orgId} failed: ${(e as Error).message}`) }
    }
    if (r.errors.length) return NextResponse.json({ error: 'Part of the write did not land. Run it again: leads already stored are skipped.', ...v, result: r, call_tasks }, { status: 500 })
    return NextResponse.json({ ok: true, ...v, result: r, call_tasks })
  } catch (e) {
    const name = step === 'graph' ? metaErrorName(e) : (e as Error).message
    console.error(`[meta-pull] ${action} org=${orgId} step=${step} failed: ${name}`)
    return NextResponse.json({ error: step === 'graph' ? `Meta answered ${name}.` : 'Something went wrong. Try again.', environment }, { status: step === 'graph' ? 502 : 500 })
  }
}

// a request may name its campaign (`campaign`, a key); none is Dec 15, as before (hub_271)
export const POST = withStaff(async (req: NextRequest, ctx) => withRequestCampaign(ctx.db, req, () => handlePost(req, ctx)))
