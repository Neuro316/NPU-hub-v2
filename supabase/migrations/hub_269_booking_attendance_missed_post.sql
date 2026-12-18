-- hub_269_booking_attendance_missed_post.sql
--
-- PROPOSED 2026-12-17 (PR 147; Shane's ruling Dec 17: a missed discovery call posts one line in #np-follow-ups). NOT
-- APPLIED. Runs only on a separate go, by the Hub chat, after hub_264, nonprod (cpasntagxhxitavivwlb) first, then
-- production (htfrfaxlcuyawtlztxxm). Rollback: supabase/rollbacks/hub_269_booking_attendance_missed_post.rollback.sql.
--
-- WHAT IT DOES: adds one nullable column that marks a missed call as posted, so it is posted once. No row is changed.
--
-- READ-BACK:
--   select data_type, is_nullable from information_schema.columns
--    where table_schema = 'public' and table_name = 'hub_booking_attendance' and column_name = 'missed_posted_at';
--   -- timestamp with time zone, YES

begin;

alter table public.hub_booking_attendance add column missed_posted_at timestamptz;

commit;
