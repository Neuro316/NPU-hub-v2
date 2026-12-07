// src/lib/touchpoints/run.ts
// One touchpoint monitor run for one org (Running List q35, Part 1). Server only (service role).
//   1. the contacts that may be raised: not merged or archived, not do-not-contact, not test (the shared test filter:
//      a "test" tag, campaign_test_contacts, the exclusion list), and not staff under any known address or phone
//      (staffAddresses). Contacts sharing an email or a phone are one person: at most one card per person per kind,
//      on the contact with the most recent activity (collapseDuplicates)
//   2. detect (detect.ts), then raise new situations: one row in hub_touchpoint_situations (hub_245). NO board card
//      (hub-ops inbox 004, Shane 2026-12-04: "We don't need a board card for any of those."): each one is posted in
//      #np-follow-ups with a link to the conversation and its drafted reply (step 5)
//   3. clear open situations that cleared on their own: the row gets cleared_at and the reason (a card left from before
//      moves to Done with "Cleared on its own: <what happened>")
//   4. once a day, the first run at or after 8 AM ET: the 7-day counts and one automation-first suggestion per
//      situation with 3 or more, as ONE Slack DM to each recipient (the lead-alert Slack path), claimed first so it
//      is never sent twice in a day
//   5. ONE post per run to #np-follow-ups (text-alerts.ts), from 8 AM ET: every thread waiting an hour or more on a
//      reply (its rows are kind text_waiting_1h, left alone by steps 2 and 3), each with its drafted text in the
//      conversation's reply box, and every newly waiting situation (followupItems), each with its link. Drafts are
//      made before the post (followup.ts); nothing is ever sent by the run. A situation a funnel campaign covers
//      (rules.COVERED_BY, hub-ops inbox 005) is neither drafted nor posted. hub-ops inbox 009: org_settings
//      'hub_followup_modes' turns a type 'off' (neither drafted nor posted); a situation is posted only inside
//      rules.POST_WINDOW and never when raised under the old board cards (rules.followupEligible); an email is posted
//      only while the Inbox holds it in Needs review (drafts/review-state.ts), linked to that Inbox message; one line
//      per person.
// Until hub_245 is applied the table is missing and the run does nothing (it reports table_missing).
import type { SupabaseClient } from '@supabase/supabase-js'
import { detect, courseworkCleared, type Contact, type Found } from './detect'
import { textAlerts, type Line, type TextAlertOut } from './text-alerts'
// the drafting step arrives through RunDeps.followups only: a static import of followup.ts would pull Gmail and model
// code into any bundle that reaches this file (q35 Part 2, the PR #106 preview build)
import type { FollowupRunOut, DraftCtx } from './followup'
import { REVIEW_COLUMN, TABLE, columnId } from './board'
import { conversationHref } from '@/lib/comms/conversation-link'
import { isResolvedClear, liveResolutions, resolvedClearText } from '@/lib/resolve/check'
import { altEmails, groupPeople, last10 } from '@/lib/contacts/same-person'
import {
  CLEARED, COVERED_BY, LOOKBACK_DAYS, followupEligible, type FollowupMode, type FollowupType, NO_LONGER, SITUATIONS, campaignKey, digestDue, digestText, followupModes, severity, toRaise, waited, whyLine, type SituationKind,
} from './rules'
import type { PostItem } from './text-alerts'
import { needsReviewOf } from '@/lib/drafts/review-state'
import { heldItems } from '@/lib/marketing/held'
import { rehomeHeldEmails, type RehomeOut } from './held-email'

export { REVIEW_COLUMN, TABLE, columnId }
/** Cameron and Shane (Hub profiles): the daily suggestion goes to both. */
export const DIGEST_RECIPIENTS = ['22456608-5f7d-495e-af02-7037fea125cc', 'ec05f3ea-99b3-455a-aefc-378f2e07d82a']
const DAY = 86_400_000
const iso = (t: number) => new Date(t).toISOString()
const fail = (what: string, e: { code?: string } | null) => new Error(`${what}: ${e?.code ?? 'unknown'}`)
const lower = (s: unknown) => String(s ?? '').trim().toLowerCase()
const MISSING = ['42P01', 'PGRST205']
/** cleared_reason for a situation whose contact is now known to be staff, or a duplicate of another contact. */
export const STAFF_OR_DUPLICATE = 'staff_or_duplicate'
/** cleared_reason when a person sent the drafted follow-up, or skipped it, from the card (q35 Part 2) */
export const FOLLOWUP_SENT = 'followup_sent'
export const FOLLOWUP_SKIPPED = 'followup_skipped'
/** text-state.textAnswered: a text went to them from the Hub (Conversations, or another card's Approve and send) */
export const TEXT_ANSWERED = 'text_answered'
const BY_A_PERSON: Record<string, string> = { [FOLLOWUP_SENT]: 'the follow-up was sent from this card', [FOLLOWUP_SKIPPED]: 'the follow-up was skipped', [TEXT_ANSWERED]: 'we texted back from the Hub' }
/** team_profiles roles that make a person staff (the same list as api-guard's STAFF_TEAM_ROLES). */
const STAFF_TEAM_ROLES = ['super_admin', 'admin', 'team_member']
/** org_members roles that make a platform admin staff of the Hub org the run is for. */
const HUB_ORG_ADMIN_ROLES = ['owner', 'admin']

export interface RunDeps {
  db: SupabaseClient
  orgId: string
  now: number
  enrolledPipeline: string
  owner: string
  hubUrl: string
  isTest: (c: { id: string; email?: string | null; phone?: string | null; tags?: string[] | null }) => boolean
  slack: (orgId: string, userId: string, text: string) => Promise<{ ok: boolean; code: string | null }>
  /** the unanswered text alert's channel post; without it (and lines) the alert does not run */
  slackChannel?: (orgId: string, channel: string, text: string) => Promise<{ ok: boolean; code: string | null }>
  lines?: (orgId: string) => Promise<Line[]>
  /** q35 Part 2: the drafting step (followup-live.followupDeps, passed by the cron). With it, every open card without a
   *  follow-up draft gets one (followup.ts), right after the cards are raised. Without it nothing is drafted. Nothing is
   *  ever sent here. */
  followups?: { draft: (ctx: DraftCtx) => Promise<FollowupRunOut> }
}
export interface RunOut {
  skipped?: string; raised: number; cleared: number; digest: string | null; counts: Record<string, number>; textAlert?: TextAlertOut; followups?: FollowupRunOut
  /** hub-ops inbox 004 step 7: mode values read but not honoured (every type runs as 'review') */
  modes_ignored?: string[]
  /** hub-ops inbox 005: open situations a funnel campaign covers (not drafted, not posted) */
  covered?: number
  /** hub-ops inbox 009: the follow-up types set 'off' (neither drafted nor posted) */
  modes_off?: string[]
  /** hub-ops 017: held email follow-up drafts moved into the Inbox's Needs review (or found already there) */
  rehomed?: RehomeOut
}

export type Excluded = 'staff' | 'duplicate'
export interface Eligible {
  /** contacts detection looks at: not merged, archived, do-not-contact, test or staff (duplicates are kept, see dupes) */
  contacts: Map<string, Contact>
  names: Map<string, string>
  /** every contact in the org that is staff, or a duplicate that is not its person's primary contact */
  excluded: Map<string, Excluded>
  /** contact id -> the primary contact of its person (only for contacts that have duplicates) */
  primaryOf: Map<string, string>
  /** primary contact id -> the other contact ids of the same person */
  duplicatesOf: Map<string, string[]>
}

const activity = (c: any) => Math.max(...['last_contacted_at', 'last_call_at', 'last_text_at', 'last_email_at', 'updated_at', 'created_at'].map((k) => Date.parse(c[k] ?? '') || 0))

/**
 * Every address and phone that belongs to staff, built once per run. A person is staff when an ACTIVE team_profiles
 * row (any org) names them, and any of these is theirs: the team_profiles email or phone, their profile email or
 * phone, their auth user email (auth.users, through the service client), or a connected mailbox address. A platform
 * profile is staff too when its role is superadmin, or its role is admin AND it is an active owner or admin of THIS Hub
 * org (org_members, organization_id = the run's org). An admin of any other org is not staff: a client who runs their
 * own University org is an admin there (one was cleared as staff on 2026-11-20 until this rule was narrowed).
 */
export async function staffAddresses(db: SupabaseClient, orgId: string): Promise<{ emails: Set<string>; phones: Set<string> }> {
  const emails = new Set<string>(), phones = new Set<string>()
  const addE = (e: unknown) => { if (lower(e).includes('@')) emails.add(lower(e)) }
  const addP = (p: unknown) => { if (last10(p)) phones.add(last10(p)) }
  const { data: tps, error } = await db.from('team_profiles').select('user_id, role, email, phone').eq('status', 'active')
  if (error) throw fail('team_profiles', error)
  const staffTps = ((tps ?? []) as any[]).filter((t) => STAFF_TEAM_ROLES.includes(t.role))
  for (const t of staffTps) { addE(t.email); addP(t.phone) }
  const ids = Array.from(new Set(staffTps.map((t) => t.user_id).filter(Boolean)))
  const { data: ps, error: pErr } = ids.length ? await db.from('profiles').select('id, email, phone').in('id', ids) : { data: [], error: null } as any
  if (pErr) throw fail('profiles', pErr)
  for (const p of (ps ?? []) as any[]) { addE(p.email); addP(p.phone) }
  // platform profiles: a superadmin is staff; an admin is staff ONLY as an owner or admin of THIS Hub org (an active
  // org_members row). An admin of another org, such as a client who runs their own University org, is not staff.
  const { data: admins, error: aErr } = await db.from('profiles').select('id, email, phone, role').in('role', ['admin', 'superadmin'])
  if (aErr) throw fail('profiles admins', aErr)
  const adminIds = ((admins ?? []) as any[]).filter((p) => p.role === 'admin').map((p) => p.id)
  const hubAdmins = new Set<string>()
  if (adminIds.length) {
    const { data: om, error: oErr } = await db.from('org_members').select('user_id').eq('organization_id', orgId).eq('status', 'active')
      .in('role', HUB_ORG_ADMIN_ROLES).in('user_id', adminIds)
    if (oErr) throw fail('org_members', oErr)
    for (const m of (om ?? []) as any[]) hubAdmins.add(m.user_id)
  }
  for (const p of (admins ?? []) as any[]) {
    if (p.role !== 'superadmin' && !hubAdmins.has(p.id)) continue
    addE(p.email); addP(p.phone); if (p.id && !ids.includes(p.id)) ids.push(p.id)
  }
  for (const id of ids) {
    const r = await (db as any).auth?.admin?.getUserById?.(id)
    addE(r?.data?.user?.email)
    addP(r?.data?.user?.phone)
  }
  const { data: boxes, error: bErr } = await db.from('hub_mail_connections').select('email_address')
  if (bErr) throw fail('hub_mail_connections', bErr)
  for (const b of (boxes ?? []) as any[]) addE(b.email_address)
  return { emails, phones }
}

/** The contacts that may be raised, the staff and duplicate exclusions, and each duplicate group's primary. */
export async function eligibleContacts(d: RunDeps): Promise<Eligible> {
  const { db, orgId } = d
  const staff = await staffAddresses(db, orgId)
  const out: Eligible = { contacts: new Map(), names: new Map(), excluded: new Map(), primaryOf: new Map(), duplicatesOf: new Map() }
  const kept: any[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error: cErr } = await db.from('contacts')
      .select('id, first_name, last_name, email, phone, tags, do_not_contact, custom_fields, last_contacted_at, last_call_at, last_text_at, last_email_at, updated_at, created_at')
      .eq('org_id', orgId).is('merged_into_id', null).is('archived_at', null).range(from, from + 999)
    if (cErr) throw fail('contacts', cErr)
    for (const c of (data ?? []) as any[]) {
      const mails = [lower(c.email), ...altEmails(c.custom_fields)].filter((e) => e.includes('@'))
      if (mails.some((e) => staff.emails.has(e)) || (last10(c.phone) && staff.phones.has(last10(c.phone)))) { out.excluded.set(c.id, 'staff'); continue }
      if (c.do_not_contact || d.isTest(c)) continue
      kept.push({ ...c, mails })
    }
    if ((data ?? []).length < 1000) break
  }
  // duplicates: one person per group, by THE duplicate rule (src/lib/contacts/same-person.ts, shared with No reply needed)
  for (const list of groupPeople(kept)) {
    // the primary is the contact with the most recent activity (ties: the lowest id, so it is stable)
    const sorted = list.slice().sort((a, b) => activity(b) - activity(a) || String(a.id).localeCompare(String(b.id)))
    const primary = sorted[0]
    for (const c of list) {
      out.contacts.set(c.id, { id: c.id, email: c.email ?? null })
      out.names.set(c.id, [c.first_name, c.last_name].filter(Boolean).join(' ').trim() || 'Unnamed contact')
    }
    if (list.length < 2) continue
    out.duplicatesOf.set(primary.id, sorted.slice(1).map((c) => c.id))
    for (const c of list) {
      out.primaryOf.set(c.id, primary.id)
      if (c.id !== primary.id) out.excluded.set(c.id, 'duplicate')
    }
  }
  return out
}

/**
 * One situation per person per kind: a situation found on a duplicate moves to its person's primary contact, keeping
 * the primary's own situation when it has one, and names the other contacts in detail.duplicate_of.
 */
export function collapseDuplicates(found: Found[], e: Pick<Eligible, 'primaryOf' | 'duplicatesOf'>): Found[] {
  const out = new Map<string, Found>()
  const primaryOf = (id: string) => e.primaryOf.get(id) ?? id
  const tag = (f: Found): Found => {
    const dups = e.duplicatesOf.get(f.contactId)
    return dups?.length ? { ...f, detail: { ...f.detail, duplicate_of: dups.join(',') } } : f
  }
  // first the primary contacts' own situations, then the duplicates' (moved to the primary) where none was found
  for (const f of found) if (primaryOf(f.contactId) === f.contactId && !out.has(`${f.contactId}:${f.kind}`)) out.set(`${f.contactId}:${f.kind}`, tag(f))
  for (const f of found) {
    const primary = primaryOf(f.contactId)
    if (primary === f.contactId || out.has(`${primary}:${f.kind}`)) continue
    out.set(`${primary}:${f.kind}`, tag({ ...f, contactId: primary, key: `${primary}:${f.kind}:${f.triggerId}`.slice(0, 200) }))
  }
  return Array.from(out.values())
}

/**
 * Raises one situation: a new row, or (reopenId) the same row again when it was cleared only because its contact was
 * taken for staff or a duplicate. The key is unique per org, so a reopen updates that row rather than inserting.
 */
async function raise(d: RunDeps, s: Found, reopenId: string | null = null): Promise<boolean> {
  const { db, orgId, now } = d
  const sev = severity(s.kind, now - Date.parse(s.since))
  const fields = { contact_id: s.contactId, kind: s.kind, waiting_since: s.since, opened_at: iso(now), severity: sev, detail: s.detail }
  const { data: row, error } = reopenId
    ? await db.from(TABLE).update({ ...fields, cleared_at: null, cleared_reason: null, task_id: null, updated_at: iso(now) })
      .eq('id', reopenId).not('cleared_at', 'is', null).select('id').single()
    : await db.from(TABLE).insert({ org_id: orgId, situation_key: s.key, ...fields }).select('id').single()
  if (error?.code === '23505' || (reopenId && error?.code === 'PGRST116')) return false // one is already open, or nothing to reopen
  if (error || !row) throw fail('situation write', error)
  // no board card (hub-ops inbox 004): the situation is posted in #np-follow-ups with its link instead
  return true
}

async function clear(d: RunDeps, row: any, reason: string, doneCol: string | null, trashCol: string | null) {
  return clearSituation(d.db, d.now, row, reason, doneCol, trashCol)
}

/** Clears one open situation: cleared_at and the reason, and its card to Done with "Cleared on its own: <reason>". Also
 *  used by No reply needed (src/lib/resolve/rules.ts). */
export async function clearSituation(db: SupabaseClient, now: number, row: any, reason: string, doneCol: string | null, trashCol: string | null) {
  const { error } = await db.from(TABLE).update({ cleared_at: iso(now), cleared_reason: reason.slice(0, 200), updated_at: iso(now) }).eq('id', row.id).is('cleared_at', null)
  if (error) throw fail('situation clear', error)
  await rejectClearedDrafts(db, now, [row.id])
  if (!row.task_id) return
  const { data: card } = await db.from('kanban_tasks').select('id, column_id, description').eq('id', row.task_id).maybeSingle()
  if (!card || (trashCol && (card as any).column_id === trashCol)) return
  const note = reason === STAFF_OR_DUPLICATE ? 'this contact is staff, or a duplicate of another contact'
    : isResolvedClear(reason) ? `no reply needed (${resolvedClearText(reason)})` : BY_A_PERSON[reason] ?? reason
  const byPerson = isResolvedClear(reason) || !!BY_A_PERSON[reason]
  const patch: Record<string, unknown> = { description: `${(card as any).description ?? ''}\n\n${byPerson ? 'Cleared' : 'Cleared on its own'}: ${note}.`.trim(), completed_at: iso(now), updated_at: iso(now) }
  if (doneCol) patch.column_id = doneCol
  const { error: kErr } = await db.from('kanban_tasks').update(patch).eq('id', row.task_id)
  if (kErr) console.error(`[touchpoints] card move failed: ${kErr.code ?? 'unknown'}`)
}

/** hub-ops inbox 003: a follow-up draft still waiting on a person when its card clears is rejected (hub_261's meaning:
 *  the card cleared before anyone acted). Sent and skipped drafts are never touched. */
export const OPEN_DRAFT = ['pending', 'needs_person']
export async function rejectClearedDrafts(db: SupabaseClient, now: number, situationIds: string[]) {
  if (!situationIds.length) return
  const { error } = await db.from('hub_drafts').update({ status: 'rejected', updated_at: iso(now) })
    .eq('source_table', TABLE).eq('kind', 'followup').in('source_id', situationIds).in('status', OPEN_DRAFT)
  if (error) console.error(`[touchpoints] draft reject failed: ${error.code ?? 'unknown'}`)
}

/** Situations that cleared earlier while their draft stayed open (before this fix): rejected on the next run. */
export async function sweepClearedDrafts(db: SupabaseClient, orgId: string, now: number) {
  const { data: open } = await db.from('hub_drafts').select('source_id').eq('org_id', orgId).eq('source_table', TABLE).eq('kind', 'followup').in('status', OPEN_DRAFT)
  const ids = Array.from(new Set(((open ?? []) as any[]).map((x) => x.source_id).filter(Boolean)))
  if (!ids.length) return 0
  const { data: cleared } = await db.from(TABLE).select('id').in('id', ids).not('cleared_at', 'is', null)
  const gone = ((cleared ?? []) as any[]).map((x) => x.id)
  await rejectClearedDrafts(db, now, gone)
  return gone.length
}

/** The reason an open situation cleared, or null while it still holds. */
export function clearReason(row: { contact_id: string; kind: SituationKind; situation_key: string; detail: any }, foundKeys: Set<string>, found: Found[], resolved: Map<string, string>): string | null {
  if (foundKeys.has(row.situation_key)) return null
  if (row.kind === 'coursework_quiet') {
    const anchor = String(row.detail?.last_activity_at ?? '')
    const back = courseworkCleared(resolved, row.contact_id, anchor)
      ?? (found.some((f) => f.kind === 'coursework_quiet' && f.contactId === row.contact_id && Date.parse(f.since) > Date.parse(anchor)) ? CLEARED.coursework_quiet : null)
    return back ?? NO_LONGER
  }
  return resolved.get(row.situation_key) ?? NO_LONGER
}

export async function runTouchpoints(d: RunDeps): Promise<RunOut> {
  const { db, orgId, now } = d
  const out: RunOut = { raised: 0, cleared: 0, digest: null, counts: {} }
  const { data: open, error } = await db.from(TABLE).select('id, contact_id, kind, situation_key, waiting_since, severity, detail, task_id')
    .eq('org_id', orgId).in('kind', SITUATIONS as unknown as string[]).is('cleared_at', null)
  if (error && MISSING.includes(error.code ?? '')) return { ...out, skipped: 'table_missing' }
  if (error) throw fail('situations read', error)
  const openRows = (open ?? []) as any[]

  const elig = await eligibleContacts(d)
  const { contacts, names } = elig
  const oldestOpen = openRows.reduce((m, r) => Math.min(m, Date.parse(r.waiting_since) || m), now)
  const from = Math.min(now - LOOKBACK_DAYS * DAY, oldestOpen - DAY)
  const detected = await detect({ db, orgId, now, from, enrolledPipeline: d.enrolledPipeline, contacts })
  const resolved = detected.resolved
  // one situation per person per kind, on the person's primary contact (duplicates named in detail.duplicate_of)
  const found = collapseDuplicates(detected.found, elig)
  const foundKeys = new Set(found.map((f) => f.key))

  // clear first, so a contact whose old situation cleared can be raised again for a new one
  const [doneCol, trashCol] = await Promise.all([columnId(db, orgId, 'Done'), columnId(db, orgId, 'Trash')])
  const stillOpen = new Set<string>()
  for (const r of openRows) {
    // a contact that is now staff, or a duplicate that is not its person's primary contact, is cleared outright
    const reason = elig.excluded.has(r.contact_id) ? STAFF_OR_DUPLICATE : clearReason(r, foundKeys, found, resolved)
    if (reason === null) {
      stillOpen.add(`${r.contact_id}:${r.kind}`)
      const f = found.find((x) => x.key === r.situation_key)!
      const sev = severity(r.kind, now - Date.parse(f.since))
      if (sev !== r.severity) await db.from(TABLE).update({ severity: sev, updated_at: iso(now) }).eq('id', r.id)
      continue
    }
    await clear(d, r, reason, doneCol, trashCol)
    out.cleared++
  }

  // raise: never a key seen before (open or cleared), one open per contact and situation, new ones inside the lookback
  const candidates = found.filter((f) => Date.parse(f.since) >= now - LOOKBACK_DAYS * DAY && contacts.has(f.contactId) && !elig.excluded.has(f.contactId))
  out.raised += await raiseCandidates(d, candidates, stillOpen, names)

  // hub-ops inbox 004 and 005: modes (only 'review' honoured), campaign coverage, then the drafts. Drafts only.
  const { modes, ignored } = followupModes(await readSetting(db, orgId, 'hub_followup_modes'))
  if (ignored.length) out.modes_ignored = ignored
  const off = (Object.keys(modes) as FollowupType[]).filter((t) => modes[t] === 'off')
  if (off.length) out.modes_off = off
  const covered = await coveredSituations(db, orgId)
  out.covered = covered.size
  await sweepClearedDrafts(db, orgId, now).catch(() => 0)
  // hub-ops 017: a held email follow-up whose person now has an Inbox thread that can take it moves to Needs review
  // (a type switched off is retired instead, never moved, shown or posted)
  out.rehomed = await rehomeHeldEmails(db, orgId, now, modes).catch(() => undefined)
  // the drafting step, once now (new situations) and again inside the alert right before its post (new text threads);
  // only what may be posted is drafted (rules.followupEligible)
  const eligible = (r: { kind: string; task_id?: string | null; waiting_since: string }) => followupEligible(r, now, modes)
  const draftNow = async () => { if (d.followups) out.followups = await d.followups.draft({ db, orgId, now, owner: d.owner, hubUrl: d.hubUrl, skip: covered, eligible }) }
  await draftNow()

  out.digest = await dailyDigest(d, out)
  if (d.slackChannel && d.lines) out.textAlert = await textAlerts({ db, orgId, now, hubUrl: d.hubUrl, slackChannel: d.slackChannel, lines: d.lines,
    textsOff: modes.text === 'off', beforePost: draftNow, items: () => followupItems(db, orgId, now, d.hubUrl, names, covered, modes) }, elig)
  return out
}

async function readSetting(db: SupabaseClient, orgId: string, key: string): Promise<unknown> {
  const { data, error } = await db.from('org_settings').select('setting_value').eq('org_id', orgId).eq('setting_key', key).maybeSingle()
  return error ? null : (data as any)?.setting_value ?? null
}

/** hub-ops inbox 005: the open situations a funnel campaign covers (rules.COVERED_BY): the person has an ACTIVE,
 *  unfinished campaign_enrollments row in one of the named funnel campaigns. Today none is live, so this is empty in
 *  practice; when a campaign goes live it takes over its situations. A read failure covers nothing (the follow-up runs). */
export async function coveredSituations(db: SupabaseClient, orgId: string): Promise<Set<string>> {
  const out = new Set<string>()
  const kinds = Object.keys(COVERED_BY) as SituationKind[]
  const { data: open } = await db.from(TABLE).select('id, contact_id, kind').eq('org_id', orgId).in('kind', kinds).is('cleared_at', null)
  const rows = (open ?? []) as any[]
  if (!rows.length) return out
  const { data: camps, error } = await db.from('funnel_campaigns').select('id, name').eq('org_id', orgId)
  if (error) return out
  const byKey = new Map(((camps ?? []) as any[]).map((c) => [campaignKey(c.name), c.id as string]))
  const { data: enr } = await db.from('campaign_enrollments').select('contact_id, campaign_id, status, ended_at').eq('org_id', orgId)
    .in('contact_id', Array.from(new Set(rows.map((r) => r.contact_id)))).eq('status', 'active')
  const active = ((enr ?? []) as any[]).filter((e) => !e.ended_at)
  for (const r of rows) {
    const ids = (COVERED_BY[r.kind as SituationKind] ?? []).map((n) => byKey.get(campaignKey(n))).filter(Boolean)
    if (active.some((e) => e.contact_id === r.contact_id && ids.includes(e.campaign_id))) out.add(r.id)
  }
  return out
}

/** hub-ops inbox 004 step 5 and 6, reshaped by 009: the newly waiting situations for the one post, each with its link.
 *  Only situations followupEligible accepts (type not off, inside rules.POST_WINDOW, not an old board card), not covered,
 *  not posted before. An email (inbound_no_reply) is listed only while the Inbox holds its message in Needs review (the
 *  Inbox's own rule, drafts/review-state.ts), linked to that message: "with the draft" when the Inbox has drafted it,
 *  else "Open it in the Inbox". Any other kind is listed once it has its draft. Ids, names and the why line only. */
export async function followupItems(db: SupabaseClient, orgId: string, now: number, hubUrl: string, names: Map<string, string>, covered: Set<string>,
  modes: Record<FollowupType, FollowupMode> = followupModes(null).modes): Promise<PostItem[]> {
  const kinds = SITUATIONS.filter((k) => k !== 'text_no_reply')
  const { data: open } = await db.from(TABLE).select('id, contact_id, kind, waiting_since, detail, task_id').eq('org_id', orgId).in('kind', kinds as unknown as string[]).is('cleared_at', null)
  const rows = ((open ?? []) as any[]).filter((r) => !covered.has(r.id) && !r.detail?.alerted_at && followupEligible(r, now, modes))
  const campaign = () => campaignItems(db, orgId, now, hubUrl, names).catch(() => [] as PostItem[])
  if (!rows.length) return campaign()
  const mailIds = rows.filter((r) => r.kind === 'inbound_no_reply' && r.detail?.message_id).map((r) => String(r.detail.message_id))
  const review = mailIds.length ? await needsReviewOf(db, { messageIds: mailIds }).catch(() => new Map<string, string>()) : new Map<string, string>()
  const others = rows.filter((r) => r.kind !== 'inbound_no_reply')
  const { data: drafts } = others.length
    ? await db.from('hub_drafts').select('source_id, channel, status').eq('source_table', TABLE).eq('kind', 'followup').in('source_id', others.map((r) => r.id))
    : { data: [] }
  const draftOf = new Map(((drafts ?? []) as any[]).map((x) => [x.source_id as string, x]))
  const items: PostItem[] = []
  for (const r of rows) {
    const who = names.get(r.contact_id) ?? 'Contact'
    const why = whyLine(r.kind, now - Date.parse(r.waiting_since))
    const base = { situationId: r.id, contactId: r.contact_id, who, why, waited: waited(now - Date.parse(r.waiting_since)), since: r.waiting_since }
    const mail = (id: string, drafted: boolean) => ({ ...base, drafted, href: `${hubUrl}/mail?message=${encodeURIComponent(id)}`, label: drafted ? 'Open it in the Inbox with the draft' : 'Open it in the Inbox' })
    if (r.kind === 'inbound_no_reply') {
      const id = r.detail?.message_id ? String(r.detail.message_id) : null
      const st = id ? review.get(id) : undefined
      if (id && st) items.push(mail(id, st === 'pending' || st === 'drafted'))
      continue
    }
    if (r.detail?.inbox_message_id) { items.push(mail(String(r.detail.inbox_message_id), true)); continue }
    const dr = draftOf.get(r.id)
    if (!dr || (dr.status !== 'pending' && dr.status !== 'needs_person')) continue
    const drafted = dr.status === 'pending'
    if (dr.channel === 'sms') {
      const { data: conv } = await db.from('conversations').select('id').eq('contact_id', r.contact_id).order('last_message_at', { ascending: false }).limit(1)
      const cid = ((conv ?? []) as any[])[0]?.id
      if (cid) { items.push({ ...base, drafted, href: `${hubUrl}${conversationHref(cid)}`, label: drafted ? 'Open the conversation with the draft' : 'Open the conversation' }); continue }
    }
    // an email with no Inbox thread that can take it: the draft is held in the Hub, sent from the contact's page (held-email.ts)
    items.push({ ...base, drafted, href: `${hubUrl}/crm/contacts?id=${encodeURIComponent(r.contact_id)}`, label: 'Open the contact to send it' })
  }
  return [...items, ...(await campaign())]
}

/** hub-ops 005 Part B: each held campaign step (marketing/held.ts) not listed before, with its link: a text opens the
 *  conversation with the step in the reply box (or the campaign page when there is no conversation yet), an email
 *  opens the campaign page, where Send and Not needed are. Ids, names, the campaign name and the step only. */
export async function campaignItems(db: SupabaseClient, orgId: string, now: number, hubUrl: string, names: Map<string, string>): Promise<PostItem[]> {
  const held = (await heldItems(db, orgId)).filter((h) => !h.listed)
  if (!held.length) return []
  const { data: camps } = await db.from('funnel_campaigns').select('id, name').in('id', Array.from(new Set(held.map((h) => h.campaignId))))
  const campName = new Map(((camps ?? []) as any[]).map((c) => [c.id as string, String(c.name ?? 'Campaign')]))
  const unnamed = Array.from(new Set(held.map((h) => h.contactId).filter((id) => !names.has(id))))
  const { data: people } = unnamed.length ? await db.from('contacts').select('id, first_name, last_name').in('id', unnamed) : { data: [] }
  const who = new Map(names)
  for (const p of (people ?? []) as any[]) who.set(p.id, `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim() || 'Contact')
  const items: PostItem[] = []
  for (const h of held) {
    const page = `${hubUrl}/campaigns?tab=funnels&campaign=${encodeURIComponent(h.campaignId)}`
    const base = { situationId: '', draftId: h.id, contactId: h.contactId, who: who.get(h.contactId) ?? 'Contact', drafted: true,
      why: `${campName.get(h.campaignId) ?? 'Campaign'} step ${h.stepOrder} (${h.channel === 'sms' ? 'text' : 'email'}) is ready to send`,
      waited: waited(now - Date.parse(h.createdAt)), since: h.createdAt }
    if (h.channel === 'sms') {
      const { data: conv } = await db.from('conversations').select('id').eq('contact_id', h.contactId).order('last_message_at', { ascending: false }).limit(1)
      const cid = ((conv ?? []) as any[])[0]?.id
      if (cid) { items.push({ ...base, href: `${hubUrl}${conversationHref(cid)}`, label: 'Open the conversation with the campaign text' }); continue }
    }
    items.push({ ...base, href: page, label: 'Open the campaign to send it' })
  }
  return items
}

/** The unanswered text alert on its own, for the cron's dry run (dry: the message only, no post and no writes). */
export async function runTextAlerts(d: RunDeps & { slackChannel: NonNullable<RunDeps['slackChannel']>; lines: NonNullable<RunDeps['lines']> }, dry: boolean): Promise<TextAlertOut> {
  const elig = await eligibleContacts(d)
  return textAlerts({ db: d.db, orgId: d.orgId, now: d.now, hubUrl: d.hubUrl, slackChannel: d.slackChannel, lines: d.lines, dry }, elig)
}

/** The contacts marked No reply needed for the touchpoint monitor (the one check, src/lib/resolve/check.ts). */
async function resolvedForTouchpoints(d: RunDeps, contactIds: string[]): Promise<Set<string>> {
  return liveResolutions(d.db, contactIds, 'touchpoint', d.now)
}

/**
 * Raises the candidates: never a key raised before (open or cleared), except one cleared only as staff_or_duplicate,
 * which reopens; one open per contact and situation; never for a contact marked No reply needed.
 */
export async function raiseCandidates(d: RunDeps, candidates: Found[], stillOpen: Set<string>, _names?: Map<string, string>): Promise<number> {
  const { db, orgId } = d
  const resolved = await resolvedForTouchpoints(d, candidates.map((c) => c.contactId))
  candidates = candidates.filter((c) => !resolved.has(c.contactId))
  if (!candidates.length) return 0
  let raised = 0
  const { data: seen, error: sErr } = await db.from(TABLE).select('id, situation_key, cleared_reason').eq('org_id', orgId).in('situation_key', candidates.map((c) => c.key))
  if (sErr) throw fail('situations keys', sErr)
  // a key cleared only as staff_or_duplicate is not "raised before": its contact was wrongly taken for staff or a
  // duplicate, so it may reopen (the same row) once the contact is eligible again
  // so may a key cleared by No reply needed: its contact is no longer resolved (resolved candidates were filtered above)
  const reopenable = new Map(((seen ?? []) as any[]).filter((r) => r.cleared_reason === STAFF_OR_DUPLICATE || isResolvedClear(r.cleared_reason)).map((r) => [r.situation_key as string, r.id as string]))
  const known = new Set(((seen ?? []) as any[]).map((r) => r.situation_key as string).filter((k) => !reopenable.has(k)))
  const list = toRaise(candidates, known, stillOpen)
  for (const s of list) if (await raise(d, s, reopenable.get(s.key) ?? null)) raised++
  return raised
}

/** Once a day, first run at or after 8 AM ET: claim the day, count the last 7 days, and DM each recipient. */
export async function dailyDigest(d: RunDeps, out: RunOut): Promise<string | null> {
  const { db, orgId, now } = d
  const { data: claims, error } = await db.from('job_runs').select('detail').eq('job', 'touchpoints-digest').gte('started_at', iso(now - 2 * DAY))
  if (error) throw fail('digest claims', error)
  const day = digestDue(now, ((claims ?? []) as any[]).filter((c) => c.detail?.org_id === orgId).map((c) => String(c.detail?.day ?? '')))
  if (!day) return null
  const { data: rows, error: rErr } = await db.from(TABLE).select('kind, contact_id').eq('org_id', orgId).in('kind', SITUATIONS as unknown as string[]).gte('opened_at', iso(now - 7 * DAY))
  if (rErr) throw fail('digest counts', rErr)
  // a contact marked No reply needed is left out of the counts
  const resolved = await resolvedForTouchpoints(d, ((rows ?? []) as any[]).map((r) => r.contact_id))
  for (const k of SITUATIONS) out.counts[k] = 0
  for (const r of ((rows ?? []) as any[]).filter((x) => !resolved.has(x.contact_id))) out.counts[r.kind] = (out.counts[r.kind] ?? 0) + 1
  const text = digestText(out.counts as Record<SituationKind, number>)
  // the claim comes BEFORE the send, so a second run the same day never sends again
  const { data: claim, error: cErr } = await db.from('job_runs').insert({ job: 'touchpoints-digest', started_at: iso(now), detail: { org_id: orgId, day, sent: !!text } }).select('id').single()
  if (cErr || !claim) throw fail('digest claim', cErr)
  const results: Record<string, string> = {}
  if (text) for (const u of DIGEST_RECIPIENTS) { const r = await d.slack(orgId, u, text); results[u.slice(0, 8)] = r.ok ? 'sent' : r.code ?? 'failed' }
  await db.from('job_runs').update({ finished_at: iso(now), ok: true, rows_touched: text ? DIGEST_RECIPIENTS.length : 0, detail: { org_id: orgId, day, sent: !!text, results } }).eq('id', (claim as any).id)
  return text ? `sent ${day}` : `nothing to send ${day}`
}
