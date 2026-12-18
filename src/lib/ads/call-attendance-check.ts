// src/lib/ads/call-attendance-check.ts
// The check-only attendance tool (hub-ingest inbox 021 follow-up; Shane's go relayed Dec 11 2026). It lets the coordinator
// test the Zoom side of PR 147 against real past calls before any test call: for up to MAX_ITEMS meetings it fetches the
// participant report with the runner's own Zoom client (reportFor) and decides with the runner's own pure rule
// (decideAttendance, attendancePeople, verdictDue in src/lib/bookings/attendance.ts). There is no copy of the rule here.
//
//   reads   nr_bookings (org_id by zoom_meeting_id, to pick the org's staff) and team_profiles (active staff emails)
//   calls   Zoom GET /report/meetings/{id}/participants, only for an item past its scheduled end plus the 90 minute buffer
//   writes  NOTHING: no table, no job_runs row, no lifecycle event, no message, no Slack, no text
//   answers per item: counts, the verdict, and one entry per person with minutes and three flags. Never a name or an email.
// Logs carry counts, meeting ids and error names only.
import type { SupabaseClient } from '@supabase/supabase-js'
import { configured } from './zoom'
import { reportFor } from './call-attendance'
import { attendancePeople, decideAttendance, verdictDue, type ReportResult } from '@/lib/bookings/attendance'

type FetchLike = typeof fetch

export const MAX_ITEMS = 10

export interface CheckItem { zoom_meeting_id: string; ends_at: string; client_email: string | null; facilitator_email: string | null }

export interface CheckPerson { minutes: number; has_email: boolean; is_staff: boolean; is_client: boolean }

export interface CheckResult {
  zoom_meeting_id: string
  /** 'ok', '404', a Zoom error name (ZOOM_HTTP_400:300, ZOOM_TOKEN_401, ...), or why no report was fetched */
  report_status: string
  participant_rows: number | null
  rows_missing_leave_time: number | null
  outcome: string | null
  reason: string | null
  evidence: string | null
  non_staff_minutes: number | null
  error_code: string | null
  /** 'booking_org': the org of the University booking with this meeting id; 'all_orgs': no booking has it */
  staff_scope: 'booking_org' | 'all_orgs'
  people: CheckPerson[]
}

const lower = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '')
const MEETING_ID = /^\d{9,13}$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** The request body: { "items": [ ... ] }, 1 to MAX_ITEMS. An error names the field, never echoes a value. */
export function parseCheckRequest(body: unknown): { items: CheckItem[] } | { error: string } {
  const list = (body as any)?.items
  if (!Array.isArray(list) || !list.length) return { error: 'items: a non-empty array is required' }
  if (list.length > MAX_ITEMS) return { error: `items: at most ${MAX_ITEMS}` }
  const items: CheckItem[] = []
  for (let i = 0; i < list.length; i++) {
    const x = list[i] ?? {}
    const id = String(x.zoom_meeting_id ?? '').replace(/\s+/g, '')
    if (!MEETING_ID.test(id)) return { error: `items[${i}].zoom_meeting_id: 9 to 13 digits` }
    if (typeof x.ends_at !== 'string' || !Number.isFinite(Date.parse(x.ends_at))) return { error: `items[${i}].ends_at: an ISO time` }
    const opt = (k: 'client_email' | 'facilitator_email'): string | null | false => {
      if (x[k] === undefined || x[k] === null || x[k] === '') return null
      return typeof x[k] === 'string' && EMAIL.test(x[k].trim()) ? lower(x[k]) : false
    }
    const client = opt('client_email'), host = opt('facilitator_email')
    if (client === false) return { error: `items[${i}].client_email: an email address or omitted` }
    if (host === false) return { error: `items[${i}].facilitator_email: an email address or omitted` }
    items.push({ zoom_meeting_id: id, ends_at: new Date(Date.parse(x.ends_at)).toISOString(), client_email: client, facilitator_email: host })
  }
  return { items }
}

/** Pure: one item's answer from its report, with the rule's own verdict and grouping. No name or email leaves here. */
export function checkAnswer(item: CheckItem, report: ReportResult, staff: ReadonlySet<string>, scope: CheckResult['staff_scope']): CheckResult {
  const v = decideAttendance(item.zoom_meeting_id, report, item.client_email, staff)
  const rows = 'rows' in report ? report.rows : null
  const client = lower(item.client_email)
  return {
    zoom_meeting_id: item.zoom_meeting_id,
    report_status: 'rows' in report ? 'ok' : 'notFound' in report ? '404' : report.error || 'ZOOM_ERROR',
    participant_rows: rows ? rows.length : null,
    rows_missing_leave_time: rows ? rows.filter((r) => !r.leave_time).length : null,
    outcome: v.outcome, reason: v.reason, evidence: v.evidence, non_staff_minutes: v.nonStaffMinutes, error_code: v.errorCode,
    staff_scope: scope,
    people: (rows ? attendancePeople(rows) : [])
      .map((p) => ({ minutes: Math.round(p.minutes * 10) / 10, has_email: !!p.email, is_staff: !!p.email && staff.has(p.email), is_client: !!client && p.email === client }))
      .sort((a, b) => b.minutes - a.minutes),
  }
}

const skipped = (item: CheckItem, status: string, scope: CheckResult['staff_scope']): CheckResult => ({
  zoom_meeting_id: item.zoom_meeting_id, report_status: status, participant_rows: null, rows_missing_leave_time: null,
  outcome: null, reason: null, evidence: null, non_staff_minutes: null, error_code: null, staff_scope: scope, people: [],
})

/** Reads only, calls Zoom, writes nothing. */
export async function runAttendanceCheck(db: SupabaseClient, items: CheckItem[], f: FetchLike = fetch, nowMs: number = Date.now()): Promise<CheckResult[]> {
  const ids = items.map((i) => i.zoom_meeting_id)
  const { data: books, error: bErr } = await db.from('nr_bookings').select('org_id, zoom_meeting_id').in('zoom_meeting_id', ids)
  if (bErr) throw new Error(`bookings ${bErr.code ?? 'unknown'}`)
  const orgOf = new Map<string, string>()
  for (const b of (books ?? []) as any[]) if (b.zoom_meeting_id && b.org_id) orgOf.set(String(b.zoom_meeting_id).trim(), b.org_id)
  const { data: team, error: tErr } = await db.from('team_profiles').select('org_id, email, status').eq('status', 'active')
  if (tErr) throw new Error(`team_profiles ${tErr.code ?? 'unknown'}`)
  const staffOf = (org: string | null) => new Set(((team ?? []) as any[]).filter((r) => (org === null || r.org_id === org) && lower(r.email)).map((r) => lower(r.email)))

  const out: CheckResult[] = []
  for (const item of items) {
    const org = orgOf.get(item.zoom_meeting_id) ?? null
    const scope: CheckResult['staff_scope'] = org ? 'booking_org' : 'all_orgs'
    const staff = staffOf(org)
    if (item.facilitator_email) staff.add(item.facilitator_email)
    if (!verdictDue({ starts_at: item.ends_at, ends_at: item.ends_at }, nowMs)) { out.push(skipped(item, 'not_due', scope)); continue }
    if (item.client_email && staff.has(item.client_email)) { out.push(skipped(item, 'client_is_staff', scope)); continue }
    if (!configured()) { out.push(skipped(item, 'ZOOM_NOT_CONFIGURED', scope)); continue }
    out.push(checkAnswer(item, await reportFor(item.zoom_meeting_id, f), staff, scope))
  }
  const by = (s: (r: CheckResult) => boolean) => out.filter(s).length
  console.log(`[attendance-check] items=${out.length} held=${by((r) => r.outcome === 'held')} missed=${by((r) => r.outcome === 'missed')} exception=${by((r) => r.outcome === 'exception')} skipped=${by((r) => r.outcome === null)}`)
  for (const r of out) if (r.report_status !== 'ok') console.log(`[attendance-check] meeting=${r.zoom_meeting_id} status=${r.report_status}`)
  return out
}
