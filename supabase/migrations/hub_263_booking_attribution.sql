-- APPLIED: nonprod (cpasntagxhxitavivwlb) Dec 7 2026, ledger version 20261208002923; production (htfrfaxlcuyawtlztxxm) Thu Dec 10 2026 about 1:53 PM ET on Shane's go, ledger version 20261210185249 (read-back: 13 columns, 4 click-id checks, one policy contact_attribution_staff_select SELECT to authenticated, RLS on and not forced, 84 rows unchanged, 0 rows with a click id). Committed as applied; the text below is the file as proposed.
-- hub_263_booking_attribution.sql
--
-- PROPOSED 2026-12-07 (hub-ingest inbox 013 and 014). NOT APPLIED. Runs only on a go from Shane or Cameron, by the
-- coordinator, nonprod (cpasntagxhxitavivwlb) first, production (htfrfaxlcuyawtlztxxm) on its own go. One transaction.
-- Rollback: supabase/rollbacks/hub_263_booking_attribution.rollback.sql.
--
-- NUMBER: hub_263. The highest Hub number on origin/main and on every remote branch (134 refs read, Dec 7) is hub_262
-- (hub_262_funnel_send_mode); no branch holds a 263 under either prefix.
--
-- WHAT IT DOES: adds the discovery-call ad source to public.contact_attribution (columns only; no row is changed).
--   first touch (written only when the row is first written, never after; utm_term already exists since hub_255):
--     landing_page         text         np_page from the booking link
--     has_click_id         boolean      whether any click id came with the first touch (default false)
--     click_ids            jsonb        { gclid, gbraid, wbraid, fbclid }, each only when present; null when none
--   latest touch (overwritten only by a newer confirmed discovery booking, compared on booked time):
--     latest_source, latest_medium, latest_campaign, latest_content, latest_term, latest_landing_page   text
--     latest_click_ids     jsonb        as click_ids
--     latest_has_click_id  boolean      default false
--     latest_booked_at     timestamptz  when the latest booking was made
--     latest_booking_id    text         the University booking id (nr_bookings.id), bare
--   checks: the jsonb columns are objects holding only the four click id keys; each has_ flag equals "its ids are
--   present", so the UI can read the flag and never the ids.
--
-- WHY latest_has_click_id (not in 014's list): the contact card shows whether the latest touch carried a click id. With
-- the flag the card's route selects no click id value at all (src/app/api/ads/attribution/route.ts).
--
-- ACCESS: unchanged. contact_attribution keeps its one policy, contact_attribution_staff_select (staff of the row's org:
-- team_profiles active, role super_admin, admin or team_member), and no insert, update or delete policy: only the
-- service role writes. New columns sit under that policy. Click ids are staff-only data and are never logged or shown.
--
-- READ-BACK (after NOTIFY pgrst, 'reload schema'):
--   select version, name from supabase_migrations.schema_migrations where name = 'hub_263_booking_attribution';  -- 1 row
--   select column_name, data_type, is_nullable, column_default from information_schema.columns
--    where table_schema = 'public' and table_name = 'contact_attribution'
--      and column_name in ('landing_page','has_click_id','click_ids','latest_source','latest_medium','latest_campaign',
--        'latest_content','latest_term','latest_landing_page','latest_click_ids','latest_has_click_id','latest_booked_at',
--        'latest_booking_id') order by 1;                                                            -- 13 rows
--   -- the policy still holds: RLS on, exactly one policy, SELECT, to authenticated, the staff test unchanged
--   select relrowsecurity, relforcerowsecurity from pg_class where oid = 'public.contact_attribution'::regclass;  -- true, false
--   select policyname, cmd, roles, qual from pg_policies where schemaname = 'public' and tablename = 'contact_attribution';
--     -- 1 row: contact_attribution_staff_select, SELECT, {authenticated}, the team_profiles test of hub_255
--   -- a signed-in non-staff user and the anon role read nothing
--   begin; set local role anon; select count(*) from public.contact_attribution; rollback;   -- 0, or permission denied
--   select count(*) from public.contact_attribution where has_click_id or latest_has_click_id;                -- 0 right after the apply
--   select conname from pg_constraint where conrelid = 'public.contact_attribution'::regclass and conname like 'contact_attribution_%click%' order by 1;  -- 4 rows

begin;

alter table public.contact_attribution
  add column landing_page         text,
  add column has_click_id         boolean not null default false,
  add column click_ids            jsonb,
  add column latest_source        text,
  add column latest_medium        text,
  add column latest_campaign      text,
  add column latest_content       text,
  add column latest_term          text,
  add column latest_landing_page  text,
  add column latest_click_ids     jsonb,
  add column latest_has_click_id  boolean not null default false,
  add column latest_booked_at     timestamptz,
  add column latest_booking_id    text;

alter table public.contact_attribution
  add constraint contact_attribution_click_ids_shape check (
    click_ids is null or (jsonb_typeof(click_ids) = 'object' and click_ids - array['gclid','gbraid','wbraid','fbclid'] = '{}'::jsonb)),
  add constraint contact_attribution_latest_click_ids_shape check (
    latest_click_ids is null or (jsonb_typeof(latest_click_ids) = 'object' and latest_click_ids - array['gclid','gbraid','wbraid','fbclid'] = '{}'::jsonb)),
  add constraint contact_attribution_has_click_id_flag check (has_click_id = (click_ids is not null and click_ids <> '{}'::jsonb)),
  add constraint contact_attribution_latest_has_click_id_flag check (latest_has_click_id = (latest_click_ids is not null and latest_click_ids <> '{}'::jsonb));

comment on column public.contact_attribution.click_ids is 'Staff only. First-touch click ids (gclid, gbraid, wbraid, fbclid). Never logged, never shown; the UI reads has_click_id.';
comment on column public.contact_attribution.latest_click_ids is 'Staff only. Latest-touch click ids. Never logged, never shown; the UI reads latest_has_click_id.';
comment on column public.contact_attribution.latest_booked_at is 'When the latest confirmed discovery booking was made; an older booking never overwrites latest_*.';

-- the policy set must be exactly what hub_255 left: one SELECT policy, nothing else
do $chk$
begin
  if (select count(*) from pg_policies where schemaname = 'public' and tablename = 'contact_attribution') <> 1
     or not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'contact_attribution'
                     and policyname = 'contact_attribution_staff_select' and cmd = 'SELECT') then
    raise exception 'hub_263: contact_attribution policies are not the hub_255 set; stop and look';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.contact_attribution'::regclass) then
    raise exception 'hub_263: RLS is off on contact_attribution; stop and look';
  end if;
end $chk$;

commit;
