-- hub_263 APPLIED on nonprod (version 20261208002923, Dec 7 2026) and production (version 20261210185249, Thu Dec 10 2026 about 1:53 PM ET). This rollback has NOT been run anywhere.
-- hub_263_booking_attribution.rollback.sql
--
-- ROLLBACK for supabase/migrations/hub_263_booking_attribution.sql. PROPOSED 2026-12-07. NOT APPLIED. Runs only on a go,
-- by the coordinator, on the project hub_263 was applied to. One transaction.
--
-- DESTROYS the values in the 13 columns hub_263 added (the booking ad source: landing page, click ids, latest touch).
-- Every other column and every row stays. Export first if any value matters:
--   select contact_id, landing_page, has_click_id, click_ids, latest_source, latest_medium, latest_campaign, latest_content,
--          latest_term, latest_landing_page, latest_click_ids, latest_has_click_id, latest_booked_at, latest_booking_id
--     from public.contact_attribution where landing_page is not null or has_click_id or latest_booked_at is not null;
-- Rows the booking sync created (source university_booking) stay; remove them only on their own go:
--   select count(*) from public.contact_attribution where source = 'university_booking';
-- Ship the code revert (or keep the PR unmerged) before this runs: the merged code writes these columns.
--
-- READ-BACK:
--   select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'contact_attribution'
--     and column_name in ('landing_page','has_click_id','click_ids','latest_source','latest_medium','latest_campaign',
--       'latest_content','latest_term','latest_landing_page','latest_click_ids','latest_has_click_id','latest_booked_at',
--       'latest_booking_id');                                                                                -- 0
--   select count(*) from supabase_migrations.schema_migrations where name = 'hub_263_booking_attribution';  -- 0
--   select policyname, cmd from pg_policies where schemaname = 'public' and tablename = 'contact_attribution'; -- 1 row, SELECT

begin;

alter table public.contact_attribution
  drop constraint if exists contact_attribution_click_ids_shape,
  drop constraint if exists contact_attribution_latest_click_ids_shape,
  drop constraint if exists contact_attribution_has_click_id_flag,
  drop constraint if exists contact_attribution_latest_has_click_id_flag;

alter table public.contact_attribution
  drop column if exists landing_page,
  drop column if exists has_click_id,
  drop column if exists click_ids,
  drop column if exists latest_source,
  drop column if exists latest_medium,
  drop column if exists latest_campaign,
  drop column if exists latest_content,
  drop column if exists latest_term,
  drop column if exists latest_landing_page,
  drop column if exists latest_click_ids,
  drop column if exists latest_has_click_id,
  drop column if exists latest_booked_at,
  drop column if exists latest_booking_id;

delete from supabase_migrations.schema_migrations where name = 'hub_263_booking_attribution';

commit;
