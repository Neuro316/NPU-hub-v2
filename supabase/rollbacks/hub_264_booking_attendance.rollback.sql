-- hub_264_booking_attendance.rollback.sql
--
-- ROLLBACK for supabase/migrations/hub_264_booking_attendance.sql. PROPOSED 2026-12-11. NOT APPLIED. Runs only on a go, by
-- the Hub chat, on the project hub_264 was applied to. One transaction.
--
-- DESTROYS every Zoom verdict (held, missed, exception). Export first if any matters:
--   select * from public.hub_booking_attendance;
-- Ship the code revert (or keep the PR unmerged) before this runs: the merged code reads and writes this table. If the
-- code stays, it degrades safely: the cron's attendance step fails and is recorded, the readers treat Zoom calls as
-- waiting until the 7-day fallback, and the show-rate KPI counts University marks only.
--
-- READ-BACK:
--   select to_regclass('public.hub_booking_attendance');                                                        -- null
--   select count(*) from supabase_migrations.schema_migrations where name = 'hub_264_booking_attendance';       -- 0

begin;
drop table if exists public.hub_booking_attendance;
delete from supabase_migrations.schema_migrations where name = 'hub_264_booking_attendance';
commit;
