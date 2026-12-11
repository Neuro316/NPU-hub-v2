// src/lib/ads/zoom-match.ts
// Choose Your Year Dec 15, the attendance screen's help for people the participant import could not match (hub-ingest
// inbox 023). Zoom registration stays OFF for the meeting, so most joins carry a display name only.
//
//   SUGGESTIONS  for each unmatched participant, the registrant(s) it may be, by rule, in this order: an email typed in
//                the Zoom chat by that display name ("email from chat"); the exact normalised full name ("exact name");
//                first name plus last initial ("first name + last initial"); a first name held by exactly one registrant
//                who is not already matched ("unique first name"). Up to 3 candidates; when more than one fits, none is
//                preselected. A suggestion is NEVER written by itself: only a staff Confirm writes (zoom-import.ts).
//   CHAT         Zoom's "Save chat" text, read in memory only: each email typed is paired with the display name that
//                typed it. An email that belongs to no registrant is dropped here and never returned or stored. Typing an
//                email is never a condition of the giveaway: the entry is presence at about 12:50 PM ET.
//   CONFIRM      planConfirm turns the import's own plan for that person into the confirm's plan: the same attended row,
//                minutes, stayed to end, giveaway tag and card move, plus one entry in the attended row's
//                metadata.confirms (who, when, the rule, and what it wrote). planUndo removes exactly that.
//   NOTETAKERS   isNotetaker: meeting notetaker bots (Read AI, Otter, Fathom, Fireflies, tl;dv, any "... Notetaker" or
//                "... Bot") are not people: left out of people, unmatched, attended, stayed to end and the eligible list,
//                and shown as their own count (inbox 026).
//   ELIGIBLE     giveawayExclusion: who the eligible list leaves out (staff and test addresses by isStaffTest, and
//                hub_cyy.giveaway_excluded_emails for contractors and family). The list picks nothing: the Hub never
//                draws the winner (Cameron, Dec 4 2026).
//
// PURE. No database, no network, no logging.
import { TAGS, giveawayEligible } from '@/lib/ads/contract'
import { isStaffTest } from '@/lib/ads/registrations'
import { stageRank } from '@/lib/pipelines/live-show'

// ─── Names ──────────────────────────────────────────────────────────────────────────────────────────────────────

const PRONOUN_WORD = '(?:she|he|they|them|her|him|his|hers|their|theirs|ze|zir|xe|xem|any|all|pronouns)'
const PRONOUN_TAG = new RegExp(`^${PRONOUN_WORD}(?:\\s*/\\s*${PRONOUN_WORD})*$`, 'i')
/** Device or app words Zoom puts in a display name; "Ann's iPhone" keeps "Ann". */
const DEVICE = /(?:['’]s)?\s*\b(?:iphone|ipad|galaxy|android|zoom\s+user)\b/gi

// built with the constructor: the project's TypeScript target (es5) refuses a /u literal; the runtime supports it
const MARKS = new RegExp('\\p{M}+', 'gu')
const NOT_LETTER_OR_DIGIT = new RegExp('[^\\p{L}\\p{N}]+', 'gu')

/** Pure: letters and digits only, accents stripped, emoji and punctuation removed, case and spaces ignored. */
export function normText(s: string | null | undefined): string {
  return String(s ?? '').normalize('NFKD').replace(MARKS, '').replace(DEVICE, ' ')
    .replace(NOT_LETTER_OR_DIGIT, ' ').toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * Pure: a Zoom display name as comparable forms. Bracketed pronoun tags ("(she/her)", "[he/him]") are dropped; any
 * other bracket (Zoom's "Shown (Original Name)") gives a second form. The first form is the name outside the brackets.
 */
export function nameVariants(display: string | null | undefined): string[] {
  const s = String(display ?? '')
  const inner: string[] = []
  const outside = s.replace(/[([]([^()[\]]*)[)\]]/g, (_m, g: string) => {
    if (!PRONOUN_TAG.test(g.trim())) inner.push(g)
    return ' '
  })
  return Array.from(new Set([normText(outside), ...inner.map(normText)])).filter(Boolean)
}

/** One registrant as the suggestions see it. */
export interface Registrant { id: string; first_name: string | null; last_name: string | null; email: string | null }

export type SuggestRule = 'email from chat' | 'exact name' | 'first name + last initial' | 'unique first name'
/** The rules a Confirm may record: a suggestion's rule, or a person's own pick or search. */
export const CONFIRM_RULES: readonly string[] = ['email from chat', 'exact name', 'first name + last initial', 'unique first name', 'picked by staff']
export type ConfirmRule = SuggestRule | 'picked by staff'

export interface Candidate { id: string; name: string; email: string | null }
export interface Suggestion { rule: SuggestRule; candidates: Candidate[]; preselect: string | null }

export const MAX_CANDIDATES = 3

const fullOf = (r: Registrant) => normText(`${r.first_name ?? ''} ${r.last_name ?? ''}`)
const firstOf = (r: Registrant) => normText(r.first_name).split(' ')[0] ?? ''
const lastOf = (r: Registrant) => normText(r.last_name)
const shown = (r: Registrant) => [r.first_name, r.last_name].map((x) => String(x ?? '').trim()).filter((x) => x && x !== 'Unknown').join(' ')
const candidateOf = (r: Registrant): Candidate => ({ id: r.id, name: shown(r), email: r.email ?? null })

/** Pure: a suggestion from candidates: up to 3, and none preselected when more than one fits. */
export function suggestion(rule: SuggestRule, fits: Registrant[]): Suggestion | null {
  const uniq = Array.from(new Map(fits.map((r) => [r.id, r])).values())
  if (!uniq.length) return null
  return { rule, candidates: uniq.slice(0, MAX_CANDIDATES).map(candidateOf), preselect: uniq.length === 1 ? uniq[0].id : null }
}

/**
 * Pure: the name suggestion for one unmatched display name, among the registrants not already matched. The first rule
 * that fits wins: exact name, then first name + last initial, then a unique first name. Null when none fits.
 */
export function nameSuggestion(display: string | null | undefined, open: Registrant[]): Suggestion | null {
  const vs = nameVariants(display)
  if (!vs.length) return null
  const exact = open.filter((r) => fullOf(r) && vs.includes(fullOf(r)))
  if (exact.length) return suggestion('exact name', exact)
  const initial = open.filter((r) => vs.some((v) => {
    const t = v.split(' ')
    if (t.length < 2) return false
    const l = lastOf(r)
    return !!l && firstOf(r) === t[0] && l[0] === t[t.length - 1][0]
  }))
  if (initial.length) return suggestion('first name + last initial', initial)
  for (const v of vs) {
    const f = v.split(' ')[0]
    const same = open.filter((r) => firstOf(r) === f)
    if (same.length === 1) return suggestion('unique first name', same)
  }
  return null
}

// ─── Chat ───────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Zoom's "Save chat" .txt, both formats:
 *   old: one line per message, "HH:MM:SS From <name> : <text>" or "HH:MM:SS\t From <name> to <whom> : <text>"
 *   new: "HH:MM:SS From <name> to <whom>:" with the text on the following tab-indented line(s)
 * A line that is not a header continues the message above it.
 */
const CHAT_HEAD = /^\s*\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?\s+From\s+(.+?)\s*(?:\bto\b\s+(.+?))?\s*:\s*(.*)$/i
const EMAIL_IN_TEXT = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi

export interface ChatMessage { name: string; text: string }

/** Pure: the chat's messages, display name and text. */
export function parseChat(text: string): ChatMessage[] {
  const out: ChatMessage[] = []
  for (const line of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const m = CHAT_HEAD.exec(line)
    if (m) { out.push({ name: m[2].trim(), text: m[4] ?? '' }); continue }
    if (out.length && line.trim()) out[out.length - 1].text += `\n${line.trim()}`
  }
  return out
}

/** Pure: every (display name, email) typed in the chat, the email lowercased, each pair once. */
export function chatEmails(messages: ChatMessage[]): Array<{ name: string; email: string }> {
  const seen = new Set<string>()
  const out: Array<{ name: string; email: string }> = []
  for (const m of messages) for (const e of m.text.match(EMAIL_IN_TEXT) ?? []) {
    const email = e.toLowerCase().replace(/\.+$/, '')
    const k = `${normText(m.name)}|${email}`
    if (seen.has(k)) continue
    seen.add(k); out.push({ name: m.name, email })
  }
  return out
}

/** One unmatched participant as the suggestions see it (zoom-import.ts Unmatched). */
export interface OpenParticipant { key: string; name: string | null }

/**
 * Pure: "email from chat" suggestions, by participant key. A pair counts only when its email belongs to a registrant AND
 * its chat display name is exactly one unmatched participant's name. An email with no registrant is dropped and
 * appears nowhere in the answer. Two different registrants' emails from one display name: both shown, none preselected.
 */
export function chatSuggestions(pairs: Array<{ name: string; email: string }>, unmatched: OpenParticipant[], registrants: Registrant[]): Map<string, Suggestion> {
  const byEmail = new Map<string, Registrant>()
  for (const r of registrants) { const e = String(r.email ?? '').trim().toLowerCase(); if (e && !byEmail.has(e)) byEmail.set(e, r) }
  const fits = new Map<string, Registrant[]>()
  for (const p of pairs) {
    const reg = byEmail.get(p.email)
    if (!reg) continue
    const n = normText(p.name)
    if (!n) continue
    const hits = unmatched.filter((u) => nameVariants(u.name).includes(n))
    if (hits.length !== 1) continue
    fits.set(hits[0].key, [...(fits.get(hits[0].key) ?? []), reg])
  }
  const out = new Map<string, Suggestion>()
  for (const [k, rs] of Array.from(fits.entries())) { const s = suggestion('email from chat', rs); if (s) out.set(k, s) }
  return out
}

/** Pure: every unmatched participant's suggestions, the chat's first. Registrants already matched take no name rule. */
export function suggestionsFor(unmatched: OpenParticipant[], registrants: Registrant[], matchedIds: ReadonlySet<string>,
  chat: Map<string, Suggestion>): Record<string, Suggestion[]> {
  const open = registrants.filter((r) => !matchedIds.has(r.id))
  const out: Record<string, Suggestion[]> = {}
  for (const u of unmatched) {
    const list = [chat.get(u.key), nameSuggestion(u.name, open)].filter((s): s is Suggestion => !!s)
    if (list.length) out[u.key] = list
  }
  return out
}

// ─── Notetakers ─────────────────────────────────────────────────────────────────────────────────────────────────

/** Notetaker bots by their normalised display name (normText). "fred" counts only with "fireflies" (Fred is a person's name). */
const NOTETAKER = /\b(?:read ai|readai|meeting notes|otter ai|otterpilot|fathom|fireflies|tl dv|tldv|notetaker|note taker)\b|^otter$|\bbot$/

/** Pure: a meeting notetaker bot, by display name. */
export function isNotetaker(display: string | null | undefined): boolean {
  return NOTETAKER.test(normText(display))
}

/** Pure: the report's rows without the notetakers' joins, and the notetakers' display names (once each, as shown). */
export function splitNotetakers<R extends { name: string | null }>(rows: R[]): { people: R[]; notetakers: string[] } {
  const people: R[] = [], names = new Map<string, string>()
  for (const r of rows) {
    if (isNotetaker(r.name)) { const k = normText(r.name); if (!names.has(k)) names.set(k, String(r.name ?? '').trim()) }
    else people.push(r)
  }
  return { people, notetakers: Array.from(names.values()) }
}

// ─── Confirm and undo ───────────────────────────────────────────────────────────────────────────────────────────

/** One confirm, kept in the attended row's metadata.confirms: who, when, the rule, and exactly what it wrote. */
export interface ConfirmEntry {
  key: string
  contact_id: string
  by: string
  at: string
  rule: ConfirmRule
  /** the attended row was inserted by this confirm */
  inserted: boolean
  /** the row's minutes and stayed_to_end before this confirm, when the row already existed */
  prev: { minutes: number | null; stayed_to_end: boolean } | null
  /** tags this confirm added */
  tags: string[]
  /** the card move this confirm made (from the card before, to the last stage moved to) */
  move: { from: string | null; to: string } | null
  /** this confirm placed the person in Sales at New Lead, with the marker tag (inbox 025) */
  sales?: boolean
}

/** The part of the import's AttendeePlan a confirm works from (zoom-import.ts). */
export interface PlanShape {
  contactId: string
  attended: boolean
  insert: Record<string, unknown> | null
  upgrade: { id: string; metadata: Record<string, unknown> } | null
  tagsToAdd: string[]
  moves: string[]
  cardBefore: string | null
  sales?: boolean
}

export const confirmsOf = (md: Record<string, unknown> | null | undefined): ConfirmEntry[] =>
  Array.isArray(md?.confirms) ? (md!.confirms as ConfirmEntry[]).filter((c) => c && typeof c === 'object') : []

/**
 * Pure: the confirm's plan from the import's own plan for the person (with the confirmed participant's joins). The
 * attended row, tags and card move are the import's, unchanged; the only addition is the confirm entry in the attended
 * row's metadata. A pair already confirmed writes nothing; someone under the attendance threshold writes nothing.
 */
export function planConfirm<P extends PlanShape>(p: P, stored: { id: string; metadata: Record<string, unknown> } | null,
  e: { key: string; by: string; at: string; rule: ConfirmRule }): { plan: P | null; outcome: 'confirm' | 'already_confirmed' | 'not_attended' } {
  const sm = stored?.metadata ?? {}
  const have = confirmsOf(sm)
  if (have.some((c) => c.key === e.key)) return { plan: null, outcome: 'already_confirmed' }
  if (!p.attended || (!p.insert && !stored)) return { plan: null, outcome: 'not_attended' }
  const prevMin = Number(sm.minutes)
  const entry: ConfirmEntry = {
    key: e.key, contact_id: p.contactId, by: e.by, at: e.at, rule: e.rule, inserted: !!p.insert,
    prev: stored ? { minutes: Number.isFinite(prevMin) ? prevMin : null, stayed_to_end: sm.stayed_to_end === true } : null,
    tags: [...p.tagsToAdd], move: p.moves.length ? { from: p.cardBefore, to: p.moves[p.moves.length - 1] } : null,
    sales: !!p.sales,
  }
  if (p.insert) {
    const md = (p.insert.metadata ?? {}) as Record<string, unknown>
    return { plan: { ...p, insert: { ...p.insert, metadata: { ...md, confirms: [entry] } } }, outcome: 'confirm' }
  }
  const base = p.upgrade?.metadata ?? sm
  return { plan: { ...p, upgrade: { id: stored!.id, metadata: { ...base, confirms: [...have, entry] } } }, outcome: 'confirm' }
}

export interface UndoPlan {
  outcome: 'undo' | 'not_confirmed' | 'not_last'
  /** the attended row to delete (only when this confirm inserted it) */
  deleteId: string | null
  /** the attended row's metadata as it was before this confirm (minutes, stayed_to_end; the entry removed) */
  restore: { id: string; metadata: Record<string, unknown> } | null
  /** tags this confirm added that are still on the contact and that the remaining evidence does not earn */
  removeTags: string[]
  /** the stage to put the card back to, or null for no move */
  cardTo: string | null
  /** the confirm added the card to the pipeline (it had none): the card is left in place and the screen says so */
  cardLeft: boolean
  /** remove the Sales card: this confirm placed it and it is still at New Lead (the marker tag goes with it) */
  salesRemove: boolean
  /** this confirm placed a Sales card that has since moved on: it is left where it is and the screen says so */
  salesLeft: boolean
}

/** The Sales Pipeline's first stage, where a qualified attendee is placed, and the marker tag written with it (inbox 025). */
export const SALES_NEW_LEAD = 'New Lead'
export const SALES_MARKER = 'Qualified: CYY Dec 15'

/**
 * Pure: what undoing the LAST confirm on an attended row removes: the row if the confirm inserted it, else the row's
 * minutes and stayed_to_end as they were before; the tags the confirm added unless what remains still earns them; the
 * card back to where it was, only when the card is still where the confirm put it and never below what remains earns.
 * An earlier confirm is undone only after the later ones (not_last).
 */
export function planUndo(row: { id: string; metadata: Record<string, unknown> }, key: string, now: { card: string | null; tags: string[]; salesCard?: string | null }): UndoPlan {
  const none: UndoPlan = { outcome: 'not_confirmed', deleteId: null, restore: null, removeTags: [], cardTo: null, cardLeft: false, salesRemove: false, salesLeft: false }
  const list = confirmsOf(row.metadata)
  const at = list.findIndex((c) => c.key === key)
  if (at === -1) return none
  if (at !== list.length - 1) return { ...none, outcome: 'not_last' }
  const entry = list[at]
  const rest = list.slice(0, -1)
  let after: { stayed: boolean } | null = null
  let deleteId: string | null = null, restore: UndoPlan['restore'] = null
  if (entry.inserted && !rest.length) deleteId = row.id
  else {
    const md: Record<string, unknown> = { ...row.metadata }
    if (entry.prev) { md.minutes = entry.prev.minutes; md.stayed_to_end = entry.prev.stayed_to_end }
    if (rest.length) md.confirms = rest; else delete md.confirms
    restore = { id: row.id, metadata: md }
    after = { stayed: md.stayed_to_end === true }
  }
  const stillEligible = !!after && giveawayEligible({ attended: true, stayed_to_end: after.stayed })
  // Sales: only the card this confirm placed, and only while it is still at New Lead; otherwise Sales is left alone
  const salesRemove = entry.sales === true && now.salesCard === SALES_NEW_LEAD
  const salesLeft = entry.sales === true && !salesRemove && now.salesCard != null
  const removeTags = [...entry.tags.filter((t) => now.tags.includes(t) && !(t === TAGS.giveawayEligible && stillEligible)),
    ...(salesRemove && now.tags.includes(SALES_MARKER) ? [SALES_MARKER] : [])]
  let cardTo: string | null = null, cardLeft = false
  if (entry.move && now.card === entry.move.to) {
    const earned = after ? (after.stayed ? 'Stayed to End' : 'Attended') : null
    const back = entry.move.from
    const target = earned && (back === null || stageRank(earned) > stageRank(back)) ? earned : back
    if (target === null) cardLeft = true
    else if (target !== now.card) cardTo = target
  }
  return { outcome: 'undo', deleteId, restore, removeTags, cardTo, cardLeft, salesRemove, salesLeft }
}

// ─── Eligible list ──────────────────────────────────────────────────────────────────────────────────────────────

export type ExclusionRule = 'staff_or_test' | 'giveaway_excluded'

/** Pure: hub_cyy.giveaway_excluded_emails read leniently (absent or malformed is []), lowercased. */
export function readExcludedEmails(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim().toLowerCase()) : []
}

/**
 * Pure: why the eligible list leaves this person out, or null. Staff and test addresses by THE rule (isStaffTest: the
 * staff domains, a +test tag, hub_cyy.test_emails); contractors and family by hub_cyy.giveaway_excluded_emails.
 */
export function giveawayExclusion(email: string | null | undefined, o: { testEmails: readonly string[]; excludedEmails: readonly string[] }): ExclusionRule | null {
  if (isStaffTest(email, { testEmails: o.testEmails })) return 'staff_or_test'
  const e = String(email ?? '').trim().toLowerCase()
  return e && o.excludedEmails.includes(e) ? 'giveaway_excluded' : null
}
