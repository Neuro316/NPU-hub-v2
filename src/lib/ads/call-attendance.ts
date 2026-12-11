// src/lib/ads/call-attendance.ts
// The Zoom runner for discovery calls held or missed (hub-ingest inbox 021; Shane's rulings Dec 11 2026, 11:35 AM ET).
// Runs inside the booking sync cron (every 5 minutes), after the sync, capped at MAX_CHECKS bookings a run. The rules are
// pure, in src/lib/bookings/attendance.ts; this file reads, calls Zoom and writes hub_booking_attendance only.
//
//   reads   nr_appointment_types, nr_bookings (confirmed, on Zoom, a call type, ended at least the buffer ago and no
//           longer ago than the fallback), nr_booking_leads and profiles (the client's and the facilitator's email),
//           team_profiles (the org's staff emails), the shared test filter, hub_booking_attendance
//   calls   Zoom GET /report/meetings/{zoom_meeting_id}/participants (participantReport). No instance listing (Shane,
//           Dec 11 ruling 5): a 404 after the buffer is "meeting never ran"; any other error is an exception
//   writes  hub_booking_attendance only: an insert per booking, or the update of an exception row. A held or missed row is
//           never rewritten (the update is filtered on outcome = 'exception'). Never nr_bookings, never a contact.
//   skips   test bookings (the shared test filter, as collect.ts) and bookings whose client is staff: no row at all
// Logs and job_runs carry ids, counts and error names only, never a name or an email.
import type { SupabaseClient } from '@supabase/supabase-js'
import { configured, participantReport, ZoomError } from './zoom'
type FetchLike = typeof fetch
import { loadTestFilter } from '@/lib/metrics/test-filter'
import {
  ATTENDANCE_BUFFER_MINUTES, ATTENDANCE_FALLBACK_DAYS, ATTENDANCE_TABLE, decideAttendance, dueForCheck, isCallType, planAttendanceWrite,
  type CallTypeRow, type ExistingAttendance, type ReportResult,
} from '@/lib/bookings/attendance'

/** Zoom report calls per run (each is one or a few HTTP requests). */
export const MAX_CHECKS = 20
const MAX_READ = 200
const MIN = 60_000
const DAY = 86_400_000

/** The tables this runner writes (the harness holds it to this list). */
export const ATTENDANCE_WRITE_TABLES = [ATTENDANCE_TABLE] as const

export interface AttendanceCounts { candidates: number; due: number; checked: number; held: number; missed: number; exceptions: number; skipped_test: number; skipped_staff: number; unchanged: number; failed: number; not_configured: number }

const lower = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '')
const chunks = <T,>(xs: T[], n = 200): T[][] => { const out: T[][] = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out }

/** The report for one meeting as a ReportResult: Zoom's 404 is "not found"; any other failure is its error name. */
export async function reportFor(meetingId: string, f: FetchLike = fetch): Promise<ReportResult> {
  try {
    return { rows: await participantReport(meetingId, f) }
  } catch (e) {
    if (e instanceof ZoomError && e.code === 'ZOOM_HTTP_404') return { notFound: true }
    const name = e instanceof ZoomError ? (e.zoomCode !== null ? `${e.code}:${e.zoomCode}` : e.code) : 'ZOOM_ERROR'
    return { error: name }
  }
}

async function readIn(db: SupabaseClient, table: string, cols: string, key: string, ids: string[]): Promise<any[]> {
  const out: any[] = []
  for (const ch of chunks(Array.from(new Set(ids.filter(Boolean))))) {
    const { data, error } = await db.from(table).select(cols).in(key, ch)
    if (error) throw new Error(`${table} ${error.code ?? 'unknown'}`)
    out.push(...((data ?? []) as any[]))
  }
  return out
}

export async function runCallAttendance(db: SupabaseClient, deadline: number, f: FetchLike = fetch, nowMs: number = Date.now()): Promise<AttendanceCounts> {
  const counts: AttendanceCounts = { candidates: 0, due: 0, checked: 0, held: 0, missed: 0, exceptions: 0, skipped_test: 0, skipped_staff: 0, unchanged: 0, failed: 0, not_configured: 0 }

  const { data: types, error: tErr } = await db.from('nr_appointment_types').select('id, name, is_public, requires_card, paywall_id, payment_flow')
  if (tErr) throw new Error(`types ${tErr.code ?? 'unknown'}`)
  const callTypeIds = ((types ?? []) as CallTypeRow[]).filter(isCallType).map((t) => t.id)
  if (!callTypeIds.length) return counts

  const until = new Date(nowMs - ATTENDANCE_BUFFER_MINUTES * MIN).toISOString()
  const since = new Date(nowMs - ATTENDANCE_BUFFER_MINUTES * MIN - ATTENDANCE_FALLBACK_DAYS * DAY).toISOString()
  const { data: rows, error: bErr } = await db.from('nr_bookings')
    .select('id, org_id, appointment_type_id, participant_id, lead_id, facilitator_id, status, starts_at, ends_at, location_kind, zoom_meeting_id')
    .eq('status', 'confirmed').eq('location_kind', 'zoom').in('appointment_type_id', callTypeIds)
    .lte('ends_at', until).gte('ends_at', since).order('ends_at', { ascending: true }).limit(MAX_READ)
  if (bErr) throw new Error(`bookings ${bErr.code ?? 'unknown'}`)
  const bookings = (rows ?? []) as any[]
  counts.candidates = bookings.length
  if (!bookings.length) return counts

  // the record: unreadable (hub_264 not applied yet) fails the run, which job_runs records; nothing is written
  const existing = new Map<string, ExistingAttendance>()
  for (const r of await readIn(db, ATTENDANCE_TABLE, 'booking_id, outcome, attempts, decided_at', 'booking_id', bookings.map((b) => b.id))) {
    existing.set(String(r.booking_id), { outcome: r.outcome, attempts: r.attempts, decided_at: r.decided_at })
  }
  const due = bookings.filter((b) => dueForCheck(b, existing.get(b.id), nowMs)).slice(0, MAX_CHECKS)
  counts.due = due.length
  if (!due.length) return counts
  if (!configured()) { counts.not_configured = 1; console.warn('[call-attendance] Zoom not configured: ZOOM_NOT_CONFIGURED'); return counts }

  const filter = await loadTestFilter(db)
  const leads = new Map((await readIn(db, 'nr_booking_leads', 'id, email', 'id', due.map((b) => b.lead_id))).map((l) => [l.id, lower(l.email)]))
  const profs = new Map((await readIn(db, 'profiles', 'id, email', 'id', due.flatMap((b) => [b.participant_id, b.facilitator_id]))).map((p) => [p.id, lower(p.email)]))
  const staffByOrg = new Map<string, Set<string>>()
  for (const r of await readIn(db, 'team_profiles', 'org_id, email, status', 'org_id', due.map((b) => b.org_id))) {
    if (r.status !== 'active' || !lower(r.email)) continue
    if (!staffByOrg.has(r.org_id)) staffByOrg.set(r.org_id, new Set())
    staffByOrg.get(r.org_id)!.add(lower(r.email))
  }

  for (const b of due) {
    if (Date.now() > deadline) break
    const client = (b.lead_id ? leads.get(b.lead_id) : null) || (b.participant_id ? profs.get(b.participant_id) : null) || null
    if (filter.isTestProfile(b.participant_id, client) || filter.isTestEmail(client)) { counts.skipped_test++; continue }
    const staff = new Set(staffByOrg.get(b.org_id) ?? [])
    const host = b.facilitator_id ? profs.get(b.facilitator_id) : null
    if (host) staff.add(host)
    if (client && staff.has(client)) { counts.skipped_staff++; continue }

    const meetingId = lower(b.zoom_meeting_id) ? String(b.zoom_meeting_id).trim() : null
    const report = meetingId ? await reportFor(meetingId, f) : null
    if (meetingId) counts.checked++
    const v = decideAttendance(meetingId, report, client, staff)
    const w = planAttendanceWrite(existing.get(b.id), v, { booking_id: b.id, org_id: b.org_id, zoom_meeting_id: meetingId }, new Date(nowMs).toISOString())
    if (w.kind === 'none') { counts.unchanged++; continue }
    const { error } = w.kind === 'insert'
      ? await db.from(ATTENDANCE_TABLE).insert(w.row)
      : await db.from(ATTENDANCE_TABLE).update(w.row).eq('booking_id', b.id).eq('outcome', 'exception')
    // a second run that raced this one already inserted: its row stands (23505 is not a failure)
    if (error && error.code !== '23505') { counts.failed++; console.error(`[call-attendance] booking=${b.id} write failed: ${error.code ?? 'unknown'}`); continue }
    if (error) { counts.unchanged++; continue }
    if (v.outcome === 'held') counts.held++
    else if (v.outcome === 'missed') counts.missed++
    else { counts.exceptions++; console.warn(`[call-attendance] booking=${b.id} exception ${v.reason} ${v.errorCode ?? ''}`.trim()) }
  }
  return counts
}

export interface AttendanceException { bookingId: string; startsAt: string; type: string; client: string; reason: string; errorCode: string | null; attempts: number; decidedAt: string }

/** For /ads/calls (staff only): the bookings Zoom could not decide, newest first. Names are shown to staff, never logged. */
export async function loadAttendanceExceptions(db: SupabaseClient, orgId: string): Promise<AttendanceException[] | null> {
  const { data, error } = await db.from(ATTENDANCE_TABLE).select('booking_id, reason, error_code, attempts, decided_at')
    .eq('org_id', orgId).eq('outcome', 'exception').order('decided_at', { ascending: false }).limit(50)
  if (error) return null
  const rows = (data ?? []) as any[]
  if (!rows.length) return []
  const books = new Map((await readIn(db, 'nr_bookings', 'id, appointment_type_id, lead_id, participant_id, starts_at', 'id', rows.map((r) => r.booking_id))).map((b) => [b.id, b]))
  const bs = Array.from(books.values())
  const types = new Map((await readIn(db, 'nr_appointment_types', 'id, name', 'id', bs.map((b) => b.appointment_type_id))).map((t) => [t.id, t.name]))
  const leads = new Map((await readIn(db, 'nr_booking_leads', 'id, name, email', 'id', bs.map((b) => b.lead_id))).map((l) => [l.id, l.name || l.email]))
  const profs = new Map((await readIn(db, 'profiles', 'id, full_name, email', 'id', bs.map((b) => b.participant_id))).map((p) => [p.id, p.full_name || p.email]))
  return rows.map((r) => {
    const b = books.get(r.booking_id)
    return { bookingId: r.booking_id, startsAt: b?.starts_at ?? '', type: (b && types.get(b.appointment_type_id)) || 'Call',
      client: (b && ((b.lead_id && leads.get(b.lead_id)) || (b.participant_id && profs.get(b.participant_id)))) || 'Guest',
      reason: r.reason, errorCode: r.error_code ?? null, attempts: r.attempts, decidedAt: r.decided_at }
  })
}
