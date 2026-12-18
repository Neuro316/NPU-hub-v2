-- 2026-12-17_lapsed_booking_stage.sql  (data changes, not a migration; no schema change)
--
-- PROPOSED, NOT APPLIED. Each part has its own go from Shane or Cameron. The Hub chat applies it, nonprod
-- (cpasntagxhxitavivwlb) first, then production (htfrfaxlcuyawtlztxxm). Order: merge and deploy the code, then A, B, C, D.
-- Org: whichever org owns the two discovery appointment types (e93799e2 NP, eeeb4aac WNW).

-- ══ A. The stage: first in the Sales Pipeline (legacy key default), before New Lead ═══════════════════════════════
-- BEFORE (keep the output, it is the exact previous value):
--   select org_id, setting_value from public.org_settings where setting_key = 'crm_pipelines' and org_id in
--     (select org_id from public.nr_appointment_types where id in ('e93799e2-4340-494c-881a-94b8792d0ee5','eeeb4aac-4991-4785-a505-0c40a930c366'));
begin;
update public.org_settings s
   set setting_value = jsonb_set(s.setting_value, '{pipelines}', (
     select jsonb_agg(case when p ->> 'id' = 'default' then jsonb_set(p, '{stages}', (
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
   and s.org_id in (select org_id from public.nr_appointment_types where id in ('e93799e2-4340-494c-881a-94b8792d0ee5','eeeb4aac-4991-4785-a505-0c40a930c366'))
   and s.setting_value::text not like '%stage-lapsed-booking%';
commit;
-- READ-BACK: the new stage is at position 0 and every other stage follows in its old order.
--   select p.org_id, st.position, st.name, st.legacy_key from public.pipeline_stages st join public.pipelines p on p.id = st.pipeline_id
--    where p.legacy_key = 'default' and st.archived_at is null order by 1, 2;

-- ══ B. Switch on, new bookings only ═══════════════════════════════════════════════════════════════════════════════
begin;
insert into public.org_settings (org_id, setting_key, setting_value)
select t.org_id, 'hub_lapsed_bookings', jsonb_build_object('start_at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
         'types', jsonb_object_agg(t.id, jsonb_build_object('pipeline', 'default', 'stage', 'Booking started, not confirmed')))
  from public.nr_appointment_types t
 where t.id in ('e93799e2-4340-494c-881a-94b8792d0ee5','eeeb4aac-4991-4785-a505-0c40a930c366')
 group by t.org_id;
commit;
-- READ-BACK: select org_id, setting_value from public.org_settings where setting_key = 'hub_lapsed_bookings';
-- ROLLBACK B: delete from public.org_settings where setting_key = 'hub_lapsed_bookings';

-- ══ C. Catch-up dry run (READ ONLY): released, never confirmed, since 2026-12-01, with today's Sales stage ═════════
--   select b.id as booking_id, l.name, l.email, b.created_at as tried_at, b.starts_at, c.id as contact_id,
--          st.name as sales_stage, pos.source as placed_by,
--          exists (select 1 from public.nr_bookings o join public.nr_booking_leads ol on ol.id = o.lead_id
--                   where lower(ol.email) = lower(l.email) and o.status in ('confirmed','arrived','no_show')) as has_other_booking
--     from public.nr_bookings b
--     join public.nr_booking_leads l on l.id = b.lead_id and l.verified_at is null
--     left join public.contacts c on c.org_id = b.org_id and lower(c.email) = lower(l.email) and c.merged_into_id is null
--     left join public.pipelines p on p.org_id = b.org_id and p.legacy_key = 'default'
--     left join public.contact_pipeline_positions pos on pos.contact_id = c.id and pos.pipeline_id = p.id
--     left join public.pipeline_stages st on st.id = pos.stage_id
--    where b.status = 'released' and b.created_at >= '2026-12-01'
--      and b.appointment_type_id in ('e93799e2-4340-494c-881a-94b8792d0ee5','eeeb4aac-4991-4785-a505-0c40a930c366')
--    order by b.created_at;
-- After deploy the Hub's own rules give the same list: GET /api/cron/booking-sync?lapsed=dry&since=2026-12-01 (CRON_SECRET).

-- ══ D. Catch-up write ═════════════════════════════════════════════════════════════════════════════════════════════
-- D1 (needs its own ruling: it moves a card BACK). The booking sync placed these people at the booked stage during the
-- unconfirmed hold. Only cards it placed, still at that stage, of people with no real discovery booking:
begin;
select public.hub_pipeline_set_stage(pos.contact_id, ns.id, null, 'automation:lapsed_booking')
  from public.contact_pipeline_positions pos
  join public.pipelines p on p.id = pos.pipeline_id and p.legacy_key = 'default'
  join public.pipeline_stages cur on cur.id = pos.stage_id and cur.name = 'Discovery call Scheduled'
  join public.pipeline_stages ns on ns.pipeline_id = p.id and ns.legacy_key = 'stage-lapsed-booking'
  join public.contacts c on c.id = pos.contact_id
 where pos.source like 'booking_route:%'
   and exists (select 1 from public.nr_bookings b join public.nr_booking_leads l on l.id = b.lead_id
                where lower(l.email) = lower(c.email) and l.verified_at is null and b.status = 'released' and b.created_at >= '2026-12-01'
                  and b.appointment_type_id in ('e93799e2-4340-494c-881a-94b8792d0ee5','eeeb4aac-4991-4785-a505-0c40a930c366'))
   and not exists (select 1 from public.nr_bookings o join public.nr_booking_leads ol on ol.id = o.lead_id
                    where lower(ol.email) = lower(c.email) and (o.status in ('confirmed','arrived','no_show') or ol.verified_at is not null));
commit;
-- D2: the tag, note and timeline entry come from the Hub itself: move start_at back, the next run (5 minutes) writes them.
begin;
update public.org_settings set setting_value = jsonb_set(setting_value, '{start_at}', '"2026-12-01T00:00:00Z"')
 where setting_key = 'hub_lapsed_bookings';
commit;
-- READ-BACK: select contact_id, metadata, occurred_at from public.contact_timeline where event_type = 'booking_lapsed';

-- ══ ROLLBACK (A and D) ════════════════════════════════════════════════════════════════════════════════════════════
--   delete from public.org_settings where setting_key = 'hub_lapsed_bookings';
--   -- cards: those D1 moved go back with hub_pipeline_set_stage to 'Discovery call Scheduled'; any other card at the stage is removed
--   select public.hub_pipeline_remove(pos.contact_id, pos.pipeline_id, null, 'rollback:lapsed_booking')
--     from public.contact_pipeline_positions pos join public.pipeline_stages s on s.id = pos.stage_id where s.legacy_key = 'stage-lapsed-booking';
--   -- then restore crm_pipelines from the BEFORE output of A (the stage is archived by the sync, never deleted)
--   update public.contacts set tags = array_remove(tags, 'Booking started, not confirmed') where 'Booking started, not confirmed' = any(tags);
