-- 2026-12-17_lapsed_booking_stage.sql  (data changes, not a migration; no schema change)
--
-- PROPOSED, NOT APPLIED. Each part has its own go from Shane or Cameron. The Hub chat applies it, nonprod
-- (cpasntagxhxitavivwlb) first, then production (htfrfaxlcuyawtlztxxm), and runs NOTIFY pgrst, 'reload schema'; after A.
-- Order: merge and deploy PR 155 (and PR 147 before it), then A, B, then C, then D1 and D2.
--
-- Rulings (Shane, Dec 17, 7:40 PM CST), built in:
--   1. With the switch on, the booking sync waits for the email confirmation before placing a guest as booked.
--   2. D1 moves exactly three people back, one time: eeckler@ymail.com, pat@patkirklandleadership.com, janhawk11@gmail.com.
--      Forward-only stays the rule for everything else.
--   3. The Discovery Call (e93799e2) goes to the Sales Pipeline (legacy key default). The WNW Discovery Call (eeeb4aac)
--      goes to the WNW pipeline (legacy key pipeline-1790143608575), matching the Dec 7 routing. Each pipeline gets the
--      same new first stage, "Booking started, not confirmed" (legacy key stage-lapsed-booking).

-- ══ A. The stage: first in both pipelines, before their old first stage ═══════════════════════════════════════════
-- BEFORE (keep the output: it is the exact previous value, and the rollback restores it):
--   select org_id, setting_value from public.org_settings where setting_key = 'crm_pipelines' and org_id in
--     (select org_id from public.nr_appointment_types where id in ('e93799e2-4340-494c-881a-94b8792d0ee5','eeeb4aac-4991-4785-a505-0c40a930c366'));
begin;
update public.org_settings s
   set setting_value = jsonb_set(s.setting_value, '{pipelines}', (
     select jsonb_agg(case when p ->> 'id' in ('default', 'pipeline-1790143608575') and p::text not like '%stage-lapsed-booking%'
            then jsonb_set(p, '{stages}', (
              select jsonb_agg(z.st || jsonb_build_object('position', z.rn - 1) order by z.rn) from (
                select x.st, row_number() over (order by x.k, x.n) as rn from (
                  select jsonb_build_object('id', 'stage-lapsed-booking', 'name', 'Booking started, not confirmed', 'color', '#94a3b8') as st,
                         -1 as k, 0::bigint as n
                  union all
                  select st, coalesce((st ->> 'position')::int, n::int), n
                    from jsonb_array_elements(p -> 'stages') with ordinality e(st, n)
                ) x) z))
            else p end order by i)
       from jsonb_array_elements(s.setting_value -> 'pipelines') with ordinality y(p, i)))
 where s.setting_key = 'crm_pipelines'
   and s.org_id in (select org_id from public.nr_appointment_types where id in ('e93799e2-4340-494c-881a-94b8792d0ee5','eeeb4aac-4991-4785-a505-0c40a930c366'));
commit;
-- READ-BACK: the new stage is at position 0 in BOTH pipelines and every other stage follows in its old order.
--   select p.org_id, p.legacy_key, st.position, st.name, st.legacy_key from public.pipeline_stages st
--     join public.pipelines p on p.id = st.pipeline_id
--    where p.legacy_key in ('default', 'pipeline-1790143608575') and st.archived_at is null order by 1, 2, 3;
--   -- expect st.name 'Booking started, not confirmed' at position 0 for each of the two pipelines
-- If a pipeline key is missing in an org the update leaves that pipeline alone; the read-back then shows one pipeline only.

-- ══ B. Switch on, new bookings only ═══════════════════════════════════════════════════════════════════════════════
begin;
insert into public.org_settings (org_id, setting_key, setting_value)
select t.org_id, 'hub_lapsed_bookings', jsonb_build_object('start_at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
         'types', jsonb_object_agg(t.id, jsonb_build_object(
            'pipeline', case t.id when 'eeeb4aac-4991-4785-a505-0c40a930c366' then 'pipeline-1790143608575' else 'default' end,
            'stage', 'Booking started, not confirmed')))
  from public.nr_appointment_types t
 where t.id in ('e93799e2-4340-494c-881a-94b8792d0ee5','eeeb4aac-4991-4785-a505-0c40a930c366')
 group by t.org_id;
commit;
-- READ-BACK: select org_id, setting_value from public.org_settings where setting_key = 'hub_lapsed_bookings';
--   -- e93799e2 -> default, eeeb4aac -> pipeline-1790143608575, both stage 'Booking started, not confirmed'
-- ROLLBACK B: delete from public.org_settings where setting_key = 'hub_lapsed_bookings';

-- ══ C. Catch-up dry run (READ ONLY): released, never confirmed, since 2026-12-01, with today's stage ═════════════
--   select b.id as booking_id, l.name, l.email, b.created_at as tried_at, b.starts_at, c.id as contact_id,
--          p.legacy_key as pipeline, st.name as stage, pos.source as placed_by,
--          exists (select 1 from public.nr_bookings o join public.nr_booking_leads ol on ol.id = o.lead_id
--                   where lower(ol.email) = lower(l.email) and o.status in ('confirmed','arrived','no_show')) as has_other_booking
--     from public.nr_bookings b
--     join public.nr_booking_leads l on l.id = b.lead_id and l.verified_at is null
--     left join public.contacts c on c.org_id = b.org_id and lower(c.email) = lower(l.email) and c.merged_into_id is null
--     left join public.pipelines p on p.org_id = b.org_id
--          and p.legacy_key = case b.appointment_type_id when 'eeeb4aac-4991-4785-a505-0c40a930c366' then 'pipeline-1790143608575' else 'default' end
--     left join public.contact_pipeline_positions pos on pos.contact_id = c.id and pos.pipeline_id = p.id
--     left join public.pipeline_stages st on st.id = pos.stage_id
--    where b.status = 'released' and b.created_at >= '2026-12-01'
--      and b.appointment_type_id in ('e93799e2-4340-494c-881a-94b8792d0ee5','eeeb4aac-4991-4785-a505-0c40a930c366')
--    order by b.created_at;
-- Expect the three people below, each at 'Discovery call Scheduled'. After deploy the Hub's own rules give the same list:
--   GET /api/cron/booking-sync?lapsed=dry&since=2026-12-01 (CRON_SECRET; names, no email).

-- ══ D1. The one-time move of three cards BACK (Shane's ruling 2). Exactly these three, exactly this stage ═════════
-- All or nothing: if the three are not all found at 'Discovery call Scheduled' in the Sales Pipeline, nothing moves.
begin;
do $$
declare moved int := 0; r record;
begin
  for r in
    select pos.contact_id, ns.id as new_stage
      from public.contact_pipeline_positions pos
      join public.pipelines p on p.id = pos.pipeline_id and p.legacy_key = 'default'
      join public.pipeline_stages cur on cur.id = pos.stage_id and cur.name = 'Discovery call Scheduled'
      join public.pipeline_stages ns on ns.pipeline_id = p.id and ns.legacy_key = 'stage-lapsed-booking' and ns.archived_at is null
      join public.contacts c on c.id = pos.contact_id and c.merged_into_id is null
     where lower(c.email) in ('eeckler@ymail.com', 'pat@patkirklandleadership.com', 'janhawk11@gmail.com')
  loop
    perform public.hub_pipeline_set_stage(r.contact_id, r.new_stage, null, 'automation:lapsed_booking');
    moved := moved + 1;
  end loop;
  if moved <> 3 then raise exception 'lapsed D1: expected 3 cards, moved %', moved; end if;
end $$;
commit;
-- READ-BACK: all three at the new stage, source automation:lapsed_booking.
--   select c.email, st.name, pos.source, pos.moved_at from public.contact_pipeline_positions pos
--     join public.contacts c on c.id = pos.contact_id join public.pipeline_stages st on st.id = pos.stage_id
--    where lower(c.email) in ('eeckler@ymail.com', 'pat@patkirklandleadership.com', 'janhawk11@gmail.com');
-- ROLLBACK D1 (puts the same three back):
--   select public.hub_pipeline_set_stage(pos.contact_id, cur.id, null, 'rollback:lapsed_booking')
--     from public.contact_pipeline_positions pos
--     join public.pipelines p on p.id = pos.pipeline_id and p.legacy_key = 'default'
--     join public.pipeline_stages cur on cur.pipeline_id = p.id and cur.name = 'Discovery call Scheduled'
--     join public.contacts c on c.id = pos.contact_id
--    where lower(c.email) in ('eeckler@ymail.com', 'pat@patkirklandleadership.com', 'janhawk11@gmail.com')
--      and pos.source = 'automation:lapsed_booking';

-- ══ D2. Catch-up write: the tag, note and timeline entry ══════════════════════════════════════════════════════════
-- Moves start_at back; the next 5 minute run writes them for the people C listed (the same three) and places nobody
-- backward: a card already at the new stage (after D1) is kept, any later stage stays.
begin;
update public.org_settings set setting_value = jsonb_set(setting_value, '{start_at}', '"2026-12-01T00:00:00Z"')
 where setting_key = 'hub_lapsed_bookings';
commit;
-- READ-BACK: select contact_id, metadata, occurred_at from public.contact_timeline where event_type = 'booking_lapsed';
--   and: select c.email, c.tags from public.contacts c where 'Booking started, not confirmed' = any(c.tags);
-- ROLLBACK D2: update public.org_settings set setting_value = jsonb_set(setting_value, '{start_at}', to_jsonb(to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))) where setting_key = 'hub_lapsed_bookings';
--   (stops further catch-up; tags, notes and timeline entries already written stay unless removed by hand:
--    delete from public.contact_timeline where event_type = 'booking_lapsed'; and the notes whose body starts 'Booking started, not confirmed:')

-- ══ ROLLBACK OF THE WHOLE (B, D, A in that order) ═════════════════════════════════════════════════════════════════
--   delete from public.org_settings where setting_key = 'hub_lapsed_bookings';
--   select public.hub_pipeline_remove(pos.contact_id, pos.pipeline_id, null, 'rollback:lapsed_booking')
--     from public.contact_pipeline_positions pos join public.pipeline_stages s on s.id = pos.stage_id where s.legacy_key = 'stage-lapsed-booking';
--     -- (the three go back to Discovery call Scheduled first, per ROLLBACK D1, if they should keep their old card)
--   update public.org_settings set setting_value = '<the BEFORE value of A>'::jsonb where setting_key = 'crm_pipelines' and org_id = '<org id from BEFORE>';
--     -- the stage is then archived by the pipeline sync, never deleted
--   update public.contacts set tags = array_remove(tags, 'Booking started, not confirmed') where 'Booking started, not confirmed' = any(tags);
