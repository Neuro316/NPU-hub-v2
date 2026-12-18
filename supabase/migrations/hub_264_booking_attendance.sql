-- hub_264_booking_attendance.sql
--
-- PROPOSED 2026-12-11 (hub-ingest inbox 021; outbox 035 section 2.2, accepted by Shane Dec 11 2026, 11:35 AM ET). NOT APPLIED.
-- Runs only on Shane's separate go after he has seen this SQL, by the Hub chat, nonprod (cpasntagxhxitavivwlb) first, then
-- production (htfrfaxlcuyawtlztxxm). One transaction. Rollback: supabase/rollbacks/hub_264_booking_attendance.rollback.sql.
--
-- NUMBER: hub_264. The highest Hub number on origin/main (620077b) and on every remote branch (read Dec 11) is hub_263
-- (hub_263_booking_attribution); no branch holds a 264 under either prefix.
--
-- WHAT IT DOES: creates the Hub's own record of whether a University discovery call was held or missed, decided from the
-- Zoom participant report (src/lib/ads/call-attendance.ts, rules in src/lib/bookings/attendance.ts). nr_bookings stays
-- read only to the Hub; no existing table or row is changed.
--   booking_id        nr_bookings.id. No FK: platform table, read only to the Hub
--   zoom_meeting_id   the meeting the verdict came from; null only for a no_meeting_id exception
--   outcome           held | missed | exception (exception rows are not counted and are retried hourly for 7 days)
--   reason            client_present | no_instance | staff_only | under_5_minutes | zoom_error | multiple_instances
--                     | ambiguous_client | no_meeting_id
--   evidence          email_match | non_staff_no_email | non_staff_other_email (held rows only)
--   non_staff_minutes the largest non-staff total, whole minutes
--   error_code        exception rows: our error name (ZOOM_HTTP_400:300, NO_MEETING_ID, AMBIGUOUS_CLIENT); never a message
--
-- THREE DIFFERENCES FROM 035 section 2.2, all from the Dec 9 production booking with no meeting id (ruling: an exception):
--   zoom_meeting_id is nullable (it was not null); reason allows 'no_meeting_id'; and the new check
--   hub_booking_attendance_meeting allows a null meeting id only on that reason. 'multiple_instances' stays allowed but is
--   unused, since instance listing is skipped (ruling 5).
--
-- ACCESS: RLS on, no policy; all revoked from public, anon and authenticated; the service role (cron, staff routes) only.
--
-- READ-BACK:
--   select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'hub_booking_attendance';  -- 12
--   select relrowsecurity from pg_class where oid = 'public.hub_booking_attendance'::regclass;                               -- true
--   select count(*) from pg_policies where schemaname = 'public' and tablename = 'hub_booking_attendance';                   -- 0
--   select count(*) from pg_constraint where conrelid = 'public.hub_booking_attendance'::regclass;                         -- 9
--     (pkey; outcome, reason, evidence, non_staff_minutes and attempts checks; _evidence, _error and _meeting)
--   select count(*) from public.hub_booking_attendance;                                                                     -- 0

begin;

create table public.hub_booking_attendance (
  booking_id          uuid primary key,
  org_id              uuid not null,
  zoom_meeting_id     text,
  outcome             text not null check (outcome in ('held', 'missed', 'exception')),
  reason              text not null check (reason in ('client_present', 'no_instance', 'staff_only', 'under_5_minutes',
                                                      'zoom_error', 'multiple_instances', 'ambiguous_client', 'no_meeting_id')),
  evidence            text check (evidence in ('email_match', 'non_staff_no_email', 'non_staff_other_email')),
  non_staff_minutes   int check (non_staff_minutes >= 0),
  error_code          text,
  attempts            int not null default 1 check (attempts >= 1),
  decided_at          timestamptz not null default now(),
  decided_by          text not null default 'zoom_auto',
  constraint hub_booking_attendance_evidence check ((outcome = 'held') = (evidence is not null)),
  constraint hub_booking_attendance_error check ((outcome = 'exception') = (error_code is not null)),
  constraint hub_booking_attendance_meeting check (zoom_meeting_id is not null or reason = 'no_meeting_id')
);

create index hub_booking_attendance_open on public.hub_booking_attendance (org_id, decided_at) where outcome = 'exception';

alter table public.hub_booking_attendance enable row level security;
revoke all on public.hub_booking_attendance from public, anon, authenticated;
grant all on public.hub_booking_attendance to service_role;

commit;
