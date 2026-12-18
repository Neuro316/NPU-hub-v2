// src/lib/bookings/attendance.ts
// Discovery calls marked held or missed from Zoom (hub-ingest inbox 021; Cameron's ruling relayed Dec 10 2026: "mark calls
// automatically from Zoom ... no manual marking"; Shane's rulings Dec 11 2026, 11:35 AM ET, on outbox 035).
//
// The verdict lives in the Hub's own record, hub_booking_attendance (migration hub_264). nr_bookings is the University's
// table and stays read only to the Hub. The pure rules are here; the Zoom runner is src/lib/ads/call-attendance.ts.
//
//   scope     a confirmed booking of a call type (isCallType, the same filter as collect.ts) held on Zoom
//   when      only after the scheduled end plus ATTENDANCE_BUFFER_MINUTES (Zoom's report can lag)
//   HELD      a non-staff participant present at least PRESENT_MINUTES in total; an email that matches the client is the
//             evidence when there is one, and a non-staff participant with no email still counts
//   MISSED    the report says the meeting was not found after the buffer, or only staff joined, or no non-staff
//             participant reached PRESENT_MINUTES
//   EXCEPTION no meeting id, any other Zoom error, or two or more qualifying participants with different emails and none
//             the client's: nothing is marked; the row is listed on /ads/calls and retried until the fallback
//   missed    a missed verdict posts one line in #np-follow-ups (missed-post.ts) and emits no lifecycle event
//   readers   the booking sync's completed stage, the lifecycle scan and the Choose Your Year derivation wait for the
//             verdict (attendanceGate); with none by end plus buffer plus ATTENDANCE_FALLBACK_DAYS they fall back to the
//             old rule (held once the end has passed). A person's 'arrived' or 'no_show' in the University always wins.
//   touchpoint the post-call touchpoint (touchpoints/detect.ts, Shane's ruling on outbox 036): a Zoom call counts as held
//             only on a held verdict, so missed, exception or no verdict never raises it; while hub_booking_attendance
//             is unreadable (hub_264 not applied) today's rule stands, as in collect.ts (postCallHeld)
import type { SupabaseClient } from '@supabase/supabase-js'
import { bookingComplete } from './placement'

export const ATTENDANCE_TABLE = 'hub_booking_attendance'
/** Shane, Dec 11 2026: 90 minutes after the scheduled end. */
export const ATTENDANCE_BUFFER_MINUTES = 90
/** With no verdict this long after end plus buffer, the readers fall back to held by time. */
export const ATTENDANCE_FALLBACK_DAYS = 7
/** A non-staff participant present this many minutes in total makes the call held. */
export const PRESENT_MINUTES = 5
/** An exception row is retried no sooner than this after its last try. */
export const EXCEPTION_RETRY_MINUTES = 60

export type AttendanceOutcome = 'held' | 'missed' | 'exception'
export type AttendanceReason = 'client_present' | 'no_instance' | 'staff_only' | 'under_5_minutes' | 'zoom_error'
  | 'multiple_instances' | 'ambiguous_client' | 'no_meeting_id'
export type AttendanceEvidence = 'email_match' | 'non_staff_no_email' | 'non_staff_other_email'

const MIN = 60_000
const DAY = 86_400_000
const lower = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '')

export interface CallTypeRow { id: string; name: string | null; is_public: boolean | null; requires_card: boolean | null; paywall_id: string | null; payment_flow: string | null }

/** Pure: a call type as collect.ts counts one (public, no card, no paywall, not balance, never coaching). */
export function isCallType(t: CallTypeRow): boolean {
  return !!t.is_public && !t.requires_card && !t.paywall_id && t.payment_flow !== 'balance' && !/coaching/i.test(String(t.name ?? ''))
}

interface Timed { starts_at: string; ends_at: string | null }
const endOf = (b: Timed) => Date.parse(b.ends_at ?? b.starts_at)

/** Pure: the verdict may be decided (end plus buffer has passed). */
export function verdictDue(b: Timed, now: number): boolean {
  return now >= endOf(b) + ATTENDANCE_BUFFER_MINUTES * MIN
}

/** Pure: no verdict is waited for any longer (end plus buffer plus the fallback days). */
export function fallbackReached(b: Timed, now: number): boolean {
  return now >= endOf(b) + ATTENDANCE_BUFFER_MINUTES * MIN + ATTENDANCE_FALLBACK_DAYS * DAY
}

export interface AttendanceFacts { zoomCall: boolean; outcome: AttendanceOutcome | null }
/** 'held' or 'missed': the verdict. 'waiting': hold every "held" effect. null: the old rule applies. */
export type AttendanceGate = 'held' | 'missed' | 'waiting' | null

/** Pure: what the readers do with a booking. Only a confirmed Zoom call booking is gated; a person's mark is never. */
export function attendanceGate(b: Timed & { status: string }, f: AttendanceFacts | null | undefined, now: number): AttendanceGate {
  if (!f?.zoomCall || b.status !== 'confirmed') return null
  if (f.outcome === 'held') return 'held'
  if (f.outcome === 'missed') return 'missed'
  return fallbackReached(b, now) ? null : 'waiting'
}

/** Pure: the lifecycle event a discovery booking emits now (scanDiscoveryBookings). */
export function discoveryEvent(b: Timed & { status: string }, gate: AttendanceGate, now: Date): 'no_show' | 'cancelled' | 'held' | null {
  // only a person's University no_show is an event: a Zoom-missed call writes none and posts to #np-follow-ups
  // instead (missed-post.ts; Shane, Dec 17 2026)
  if (b.status === 'no_show') return 'no_show'
  if (b.status === 'cancelled') return 'cancelled'
  if (gate === 'missed') return null
  if (bookingComplete(b, now, gate)) return 'held'
  return null
}

/** Pure: the status collect.ts counts for a started booking: the University's mark first, then the Zoom verdict. */
export function countedStatus(status: string, outcome: string | null | undefined): 'arrived' | 'no_show' | null {
  if (status === 'arrived' || status === 'no_show') return status
  if (status === 'confirmed' && outcome === 'held') return 'arrived'
  if (status === 'confirmed' && outcome === 'missed') return 'no_show'
  return null
}

export interface ReportRow { name: string | null; user_email: string | null; join_time: string; leave_time: string | null }
/** The participant report: rows, Zoom's "not found" (meeting never ran or no report), or another error by name. */
export type ReportResult = { rows: ReportRow[] } | { notFound: true } | { error: string }

export interface Verdict {
  outcome: AttendanceOutcome
  reason: AttendanceReason
  evidence: AttendanceEvidence | null
  nonStaffMinutes: number | null
  errorCode: string | null
}

const verdict = (outcome: AttendanceOutcome, reason: AttendanceReason, extra: Partial<Verdict> = {}): Verdict =>
  ({ outcome, reason, evidence: null, nonStaffMinutes: null, errorCode: null, ...extra })

export interface AttendancePerson { email: string; minutes: number }

/**
 * The report's rows as people, the grouping decideAttendance uses: one person per email, else per display name, else
 * per row; minutes summed over rejoins; a row with no leave time counts 0 minutes. The check tool
 * (/api/cron/booking-sync/attendance-check) lists these, without the email, so its list is the rule's own.
 */
export function attendancePeople(rows: ReportRow[]): AttendancePerson[] {
  const people = new Map<string, AttendancePerson>()
  rows.forEach((r, i) => {
    const email = lower(r.user_email)
    const key = email ? `e:${email}` : lower(r.name) ? `n:${lower(r.name).replace(/\s+/g, ' ')}` : `r:${i}`
    const join = Date.parse(r.join_time), leave = Date.parse(String(r.leave_time ?? ''))
    const minutes = Number.isFinite(join) && Number.isFinite(leave) && leave > join ? (leave - join) / MIN : 0
    const p = people.get(key) ?? { email, minutes: 0 }
    p.minutes += minutes
    people.set(key, p)
  })
  return Array.from(people.values())
}

/**
 * Pure: held, missed or exception from the report. Rows are grouped per person (email, else the display name), so
 * someone who drops and rejoins is summed. Staff: an email in staffEmails (the org's team and the booking's facilitator).
 */
export function decideAttendance(meetingId: string | null, report: ReportResult | null, clientEmail: string | null, staffEmails: ReadonlySet<string>): Verdict {
  if (!lower(meetingId)) return verdict('exception', 'no_meeting_id', { errorCode: 'NO_MEETING_ID' })
  if (!report) return verdict('exception', 'zoom_error', { errorCode: 'ZOOM_ERROR' })
  if ('error' in report) return verdict('exception', 'zoom_error', { errorCode: report.error || 'ZOOM_ERROR' })
  if ('notFound' in report) return verdict('missed', 'no_instance')
  if (!report.rows.length) return verdict('missed', 'no_instance')

  const nonStaff = attendancePeople(report.rows).filter((p) => !(p.email && staffEmails.has(p.email)))
  if (!nonStaff.length) return verdict('missed', 'staff_only')
  const best = Math.floor(Math.max(...nonStaff.map((p) => p.minutes)))
  const present = nonStaff.filter((p) => p.minutes >= PRESENT_MINUTES)
  if (!present.length) return verdict('missed', 'under_5_minutes', { nonStaffMinutes: best })
  const client = lower(clientEmail)
  if (client && present.some((p) => p.email === client)) return verdict('held', 'client_present', { evidence: 'email_match', nonStaffMinutes: best })
  const emails = Array.from(new Set(present.map((p) => p.email).filter(Boolean)))
  if (emails.length >= 2) return verdict('exception', 'ambiguous_client', { errorCode: 'AMBIGUOUS_CLIENT', nonStaffMinutes: best })
  const evidence: AttendanceEvidence = present.some((p) => !p.email) ? 'non_staff_no_email' : 'non_staff_other_email'
  return verdict('held', 'client_present', { evidence, nonStaffMinutes: best })
}

export interface ExistingAttendance { outcome: AttendanceOutcome; attempts: number; decided_at: string }

/** Pure: a booking is checked now: due, inside the fallback, and with no verdict yet (an exception retried hourly). */
export function dueForCheck(b: Timed, existing: ExistingAttendance | null | undefined, now: number): boolean {
  if (!verdictDue(b, now) || fallbackReached(b, now)) return false
  if (!existing) return true
  if (existing.outcome !== 'exception') return false
  return now - Date.parse(existing.decided_at) >= EXCEPTION_RETRY_MINUTES * MIN
}

export type AttendanceWrite =
  | { kind: 'none' }
  | { kind: 'insert'; row: Record<string, unknown> }
  | { kind: 'update'; row: Record<string, unknown> }

/** Pure: a verdict is written once and never rewritten; only an exception row is updated (attempts counted). */
export function planAttendanceWrite(existing: ExistingAttendance | null | undefined, v: Verdict,
  base: { booking_id: string; org_id: string; zoom_meeting_id: string | null }, nowIso: string): AttendanceWrite {
  if (existing && existing.outcome !== 'exception') return { kind: 'none' }
  const row = { ...base, outcome: v.outcome, reason: v.reason, evidence: v.evidence, non_staff_minutes: v.nonStaffMinutes, error_code: v.errorCode, decided_at: nowIso }
  if (!existing) return { kind: 'insert', row: { ...row, attempts: 1 } }
  return { kind: 'update', row: { ...row, attempts: (Number(existing.attempts) || 1) + 1 } }
}

const chunks = <T,>(xs: T[], n = 200): T[][] => { const out: T[][] = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out }

/**
 * The post-call touchpoint's rule: a Zoom call booking counts as held only when its verdict is held. Missed, exception or
 * no verdict yet is not held. A booking that is not a Zoom call, or a run where hub_booking_attendance is unreadable
 * (hub_264 not applied), keeps today's rule (held once the end has passed), as collect.ts does.
 */
export function postCallHeld(f: AttendanceFacts | null | undefined, readable: boolean): boolean {
  if (!readable || !f?.zoomCall) return true
  return f.outcome === 'held'
}

/**
 * For the readers: whether each booking is a Zoom call booking, and its verdict. A failed University read throws (the
 * caller's run fails, as for its own reads). An unreadable hub_booking_attendance (not applied yet) leaves every verdict
 * unknown, so Zoom call bookings wait: nothing is treated as held early.
 */
export async function loadAttendanceFacts(db: SupabaseClient, bookingIds: string[]): Promise<Map<string, AttendanceFacts>> {
  return (await loadAttendanceState(db, bookingIds)).facts
}

/** loadAttendanceFacts, plus whether hub_booking_attendance could be read at all (false until hub_264 is applied). */
export async function loadAttendanceState(db: SupabaseClient, bookingIds: string[]): Promise<{ readable: boolean; facts: Map<string, AttendanceFacts> }> {
  const out = new Map<string, AttendanceFacts>()
  const ids = Array.from(new Set(bookingIds.filter(Boolean)))
  if (!ids.length) return { readable: true, facts: out }
  const books: Array<{ id: string; appointment_type_id: string; location_kind: string | null }> = []
  for (const ch of chunks(ids)) {
    const { data, error } = await db.from('nr_bookings').select('id, appointment_type_id, location_kind').in('id', ch)
    if (error) throw new Error(`attendance bookings ${error.code ?? 'unknown'}`)
    books.push(...((data ?? []) as any[]))
  }
  const typeIds = Array.from(new Set(books.map((b) => b.appointment_type_id)))
  const callType = new Set<string>()
  for (const ch of chunks(typeIds)) {
    const { data, error } = await db.from('nr_appointment_types').select('id, name, is_public, requires_card, paywall_id, payment_flow').in('id', ch)
    if (error) throw new Error(`attendance types ${error.code ?? 'unknown'}`)
    for (const t of (data ?? []) as CallTypeRow[]) if (isCallType(t)) callType.add(t.id)
  }
  const outcome = new Map<string, AttendanceOutcome>()
  let readable = true
  for (const ch of chunks(ids)) {
    const { data, error } = await db.from(ATTENDANCE_TABLE).select('booking_id, outcome').in('booking_id', ch)
    if (error) { console.warn(`[attendance] ${ATTENDANCE_TABLE} unreadable, Zoom calls wait: ${error.code ?? 'unknown'}`); outcome.clear(); readable = false; break }
    for (const r of (data ?? []) as any[]) outcome.set(String(r.booking_id), r.outcome)
  }
  for (const b of books) out.set(b.id, { zoomCall: b.location_kind === 'zoom' && callType.has(b.appointment_type_id), outcome: outcome.get(b.id) ?? null })
  return { readable, facts: out }
}
