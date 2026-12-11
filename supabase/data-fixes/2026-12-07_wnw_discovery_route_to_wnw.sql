-- APPLIED on production Dec 7 2026 about 6:30 PM CST (stage Scheduled discovery call); skipped on nonprod (no hub_booking_type_routes key there). Optional SQL (b) below was NOT run. Committed as applied; the text below is the file as proposed.
-- 2026-12-07_wnw_discovery_route_to_wnw.sql  (data fix, not a migration)
--
-- PROPOSED 2026-12-07 (hub-ingest inbox 013 item 2, inbox 014 section 3 item 5). NOT RUN. Runs only on a go, by the
-- coordinator, nonprod first if the key exists there, then production on its own go. One transaction.
--
-- WHAT IT CHANGES: org_settings 'hub_booking_type_routes' of Neuro Progeny (00000000-0000-0000-0000-000000000001), the
-- ONE entry of wnw-discovery-call (eeeb4aac-4991-4785-a505-0c40a930c366):
--   previous  {"kind": "lead", "brand": "wnw", "pipeline": "default", "stage": "Discovery call Scheduled"}
--   new       {"kind": "lead", "brand": "wnw", "pipeline": "pipeline-1790143608575", "stage": <c_wnw_stage>}
-- pipeline-1790143608575 is the legacy key of the Waynesville Neuro Wellness pipeline (befd90ed-f791-4c7d-a065-e2765a065029;
-- the block checks both). The booking sync resolves a route's pipeline by uuid or legacy key (src/lib/bookings/placement.ts
-- routeStage); the key is used because the discovery-call entry uses one ("default").
-- Every other key of the value, discovery-call (e93799e2-...) included, is kept unchanged: the block compares the whole
-- value minus that one key before and after, and raises on any difference. (jsonb has no byte order; equal jsonb is the
-- strongest test Postgres gives.)
--
-- THE STAGE IS ONE VALUE: c_wnw_stage below. Written for "Scheduled discovery call" (the WNW pipeline's booked-call stage).
-- If Cameron means the first stage, change only that line to 'New Lead'. The block checks the stage exists in the WNW
-- pipeline before it writes.
--
-- WHAT IT DOES NOT DO: it moves no card. A WNW booking made after this lands in the WNW pipeline only, forward only
-- (hub_pipeline_place with move_earlier_stages_only true, the sync's existing rule). Nobody already in Sales moves back
-- or out. See the separate optional SQL (b) for contacts already booked.
--
-- RECORDS THE PREVIOUS VALUE FIRST: the block stops unless the wnw entry is exactly the previous value above (the
-- coordinator's read of Dec 7 10:10 AM CST, the value the 2026-11-16 lifecycle setup wrote), and prints the whole
-- previous setting value as a NOTICE before writing. The rollback writes that exact entry back.
--
-- EFFECT DEPENDS ON THE LIFECYCLE MODE: the Hub's routes replace the University's route rows only while hub_lifecycle.mode
-- is 'live' (src/lib/bookings/sync.ts hubRoutes). The block prints the mode. In dry_run or off, nr_booking_pipeline_routes
-- (a platform table, read only from the Hub) still decides, and its wnw row (hub_221) points at the Sales Pipeline.
--
-- ROLLBACK (exactly the previous entry; every other key untouched):
--   begin;
--   update public.org_settings
--      set setting_value = jsonb_set(setting_value, '{eeeb4aac-4991-4785-a505-0c40a930c366}',
--            '{"kind": "lead", "brand": "wnw", "pipeline": "default", "stage": "Discovery call Scheduled"}'::jsonb, false),
--          updated_at = now()
--    where org_id = '00000000-0000-0000-0000-000000000001' and setting_key = 'hub_booking_type_routes';
--   commit;
--
-- READ-BACK:
--   select setting_value -> 'eeeb4aac-4991-4785-a505-0c40a930c366' as wnw, setting_value -> 'e93799e2-4340-494c-881a-94b8792d0ee5' as np
--     from public.org_settings where org_id = '00000000-0000-0000-0000-000000000001' and setting_key = 'hub_booking_type_routes';
--   -- wnw: pipeline-1790143608575 / the stage; np: unchanged (default / Discovery call Scheduled)

begin;

do $fix$
declare
  c_wnw_stage constant text  := 'Scheduled discovery call';   -- THE ONE VALUE TO CHANGE ('New Lead' for the first stage)
  v_org       constant uuid  := '00000000-0000-0000-0000-000000000001';
  c_type      constant text  := 'eeeb4aac-4991-4785-a505-0c40a930c366';
  c_wnw_key   constant text  := 'pipeline-1790143608575';
  c_wnw_id    constant uuid  := 'befd90ed-f791-4c7d-a065-e2765a065029';
  c_previous  constant jsonb := '{"kind": "lead", "brand": "wnw", "pipeline": "default", "stage": "Discovery call Scheduled"}';
  v_old       jsonb;
  v_new       jsonb;
  v_pipe      uuid;
  v_mode      text;
begin
  select setting_value into v_old from public.org_settings where org_id = v_org and setting_key = 'hub_booking_type_routes' for update;
  if v_old is null then raise exception 'wnw route: hub_booking_type_routes not found; stop'; end if;
  raise notice 'wnw route: PREVIOUS hub_booking_type_routes = %', v_old::text;
  if v_old -> c_type is distinct from c_previous then
    raise exception 'wnw route: the wnw entry is not the expected previous value (found %); stop and look', coalesce((v_old -> c_type)::text, 'none');
  end if;

  select id into v_pipe from public.pipelines where org_id = v_org and legacy_key = c_wnw_key and archived_at is null;
  if v_pipe is null or v_pipe <> c_wnw_id then
    raise exception 'wnw route: the WNW pipeline is not % / % (found %); stop', c_wnw_key, c_wnw_id, coalesce(v_pipe::text, 'none');
  end if;
  if (select count(*) from public.pipeline_stages where pipeline_id = v_pipe and name = c_wnw_stage and archived_at is null) <> 1 then
    raise exception 'wnw route: stage "%" is not exactly one live stage of the WNW pipeline; stop', c_wnw_stage;
  end if;

  v_new := jsonb_set(v_old, array[c_type], jsonb_build_object('kind', 'lead', 'brand', 'wnw', 'pipeline', c_wnw_key, 'stage', c_wnw_stage), false);
  if (v_new - c_type) is distinct from (v_old - c_type) then raise exception 'wnw route: another entry would change; stop'; end if;

  update public.org_settings set setting_value = v_new, updated_at = now() where org_id = v_org and setting_key = 'hub_booking_type_routes';

  if (select (setting_value - c_type) = (v_old - c_type) and setting_value -> c_type -> 'pipeline' = to_jsonb(c_wnw_key)
        from public.org_settings where org_id = v_org and setting_key = 'hub_booking_type_routes') is not true then
    raise exception 'wnw route: read-back failed; rolled back';
  end if;

  select setting_value ->> 'mode' into v_mode from public.org_settings where org_id = v_org and setting_key = 'hub_lifecycle';
  raise notice 'wnw route: written. hub_lifecycle.mode = % (the Hub route decides only when live)', coalesce(v_mode, 'unset');
end $fix$;

commit;


-- ════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
-- SEPARATE, NOT PART OF THE FIX (014 section 3 item 5). The coordinator decides.
-- ════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
--
-- (a) READ ONLY: wnw-discovery-call bookings already placed in the Sales Pipeline (one row per contact).
--
--   select count(distinct s.contact_id) as wnw_bookers_in_sales,
--          count(distinct s.contact_id) filter (where w.contact_id is not null) as already_in_wnw_pipeline
--     from public.hub_booking_syncs s
--     join public.contact_pipeline_positions x on x.contact_id = s.contact_id
--     join public.pipelines p on p.id = x.pipeline_id and p.org_id = '00000000-0000-0000-0000-000000000001' and p.legacy_key = 'default'
--     left join public.contact_pipeline_positions w on w.contact_id = s.contact_id and w.pipeline_id = 'befd90ed-f791-4c7d-a065-e2765a065029'
--    where s.appointment_type_id = 'eeeb4aac-4991-4785-a505-0c40a930c366';
--
-- (b) OPTIONAL, only on its own go: adds those contacts to the WNW pipeline at the same WNW stage. It never removes or
--     moves their Sales Pipeline card, and never moves anyone back in WNW (forward only: a contact already at or past the
--     stage is kept). Prints one report row per contact (ids and outcomes only); keep it for the rollback.
--
--   begin;
--   create temporary table wnw_add_report (contact_id uuid, wnw_was text, placed jsonb) on commit drop;
--   do $b$
--   declare
--     c_wnw_stage constant text := 'Scheduled discovery call';   -- the same value as the fix
--     v_org  constant uuid := '00000000-0000-0000-0000-000000000001';
--     v_wnw  constant uuid := 'befd90ed-f791-4c7d-a065-e2765a065029';
--     v_to   uuid;
--     r      record;
--     v_was  text;
--   begin
--     select id into v_to from public.pipeline_stages where pipeline_id = v_wnw and name = c_wnw_stage and archived_at is null;
--     if v_to is null then raise exception 'wnw add: stage missing; stop'; end if;
--     for r in
--       select distinct c.id as contact_id
--         from public.hub_booking_syncs s
--         join public.contacts c on c.id = s.contact_id and c.merged_into_id is null
--         join public.contact_pipeline_positions x on x.contact_id = c.id
--         join public.pipelines p on p.id = x.pipeline_id and p.org_id = v_org and p.legacy_key = 'default'
--        where s.appointment_type_id = 'eeeb4aac-4991-4785-a505-0c40a930c366'
--     loop
--       select st.name into v_was from public.contact_pipeline_positions w join public.pipeline_stages st on st.id = w.stage_id
--        where w.contact_id = r.contact_id and w.pipeline_id = v_wnw;
--       insert into wnw_add_report values (r.contact_id, coalesce(v_was, 'none'),
--         public.hub_pipeline_place(r.contact_id, v_to, true, 'data_fix:wnw_bookings_to_wnw'));
--     end loop;
--   end $b$;
--   select * from wnw_add_report;
--   commit;
--
--   ROLLBACK of (b), per contact in its report with wnw_was = 'none' (the others were kept where they were):
--     select public.hub_pipeline_remove('<contact id>', 'befd90ed-f791-4c7d-a065-e2765a065029', null, 'data_fix:wnw_bookings_to_wnw_rollback');
--   and for a contact whose wnw_was was an earlier stage and placed says moved, put it back:
--     select public.hub_pipeline_place('<contact id>', (select id from public.pipeline_stages
--       where pipeline_id = 'befd90ed-f791-4c7d-a065-e2765a065029' and name = '<wnw_was>' and archived_at is null), false,
--       'data_fix:wnw_bookings_to_wnw_rollback');
