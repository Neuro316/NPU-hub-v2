-- hub_253_cyy_broadcasts.rollback.sql
--
-- Rollback for supabase/migrations/hub_253_cyy_broadcasts.sql. Run as one transaction, on the project hub_253 was
-- applied to. STATUS: revision 2, not run. Migration applied on nonprod 2026-12-03 9:31 AM CST; not on production.
--
-- WHAT IT DOES, in this order:
--   1. Stops (changes nothing) unless every one of these holds:
--        - the Choose Your Year campaign hub_253 inserted is found at most once, by name 'Choose Your Year Dec 15'
--          and the description tag [hub_253];
--        - no campaign_enrollments, sequence_enrollments, campaign_routes, message_sends or send_log row references
--          that campaign, its sequence or its steps;
--        - no hub_broadcasts row exists (export first: dropping it would orphan its backing funnel campaign);
--        - no hub_broadcast_sends row exists (each is a record of a gate-passed send; export it first);
--        - hub_send_policy.cap_count is still 2 and org_settings hub_253_rollback holds the value found before;
--        - no other sequence step uses the columns hub_253 added (cap_exempt true, a step_key, a timing other than
--          'delay', an anchor, rules, or is_active false), so dropping them loses nothing.
--   2. Deletes the 16 Choose Your Year steps, its sequence and its campaign row.
--   3. Restores hub_send_policy.cap_count to exactly the value found before (or removes the key if it was absent),
--      then deletes org_settings hub_253_rollback.
--   4. Drops the seven sequence_steps columns, their index and constraint.
--   5. Drops hub_broadcast_sends and hub_broadcasts (both empty, checked in 1); their policies and indexes go with them.
--   6. Deletes the ledger row.
-- It does not touch org_settings hub_cyy, the seven existing campaigns, gate_check or any other object.
--
-- READ-BACK after the rollback:
--   select to_regclass('public.hub_broadcasts'), to_regclass('public.hub_broadcast_sends');                  -- both null
--   select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'sequence_steps'
--      and column_name in ('cap_exempt','step_key','timing','anchor_setting','anchor_offset_minutes','step_rules','is_active');  -- 0
--   select count(*) from public.funnel_campaigns where name = 'Choose Your Year Dec 15';                     -- 0
--   select setting_value -> 'cap_count' from public.org_settings o join public.organizations g on g.id = o.org_id
--    where g.slug = 'neuro-progeny' and o.setting_key = 'hub_send_policy';                                   -- the value found before
--   select count(*) from public.org_settings where setting_key = 'hub_253_rollback';                         -- 0
--   select count(*) from public.org_settings where setting_key = 'hub_cyy';                                  -- unchanged by this file
--   select count(*) from pg_policies where tablename in ('hub_broadcasts', 'hub_broadcast_sends');           -- 0

begin;

do $rb$
declare
  v_org   uuid;
  v_camp  uuid;
  v_seq   uuid;
  v_bk    jsonb;
  n       int;
begin
  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'hub_253 rollback: expected exactly one Neuro Progeny org, found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';

  -- 1. guards
  select count(*) into n from public.funnel_campaigns f
   where f.org_id = v_org and f.name = 'Choose Your Year Dec 15' and f.description like '%[hub_253]%';
  if n > 1 then raise exception 'hub_253 rollback: the Choose Your Year campaign is found % times; stop and look', n; end if;
  select f.id into v_camp from public.funnel_campaigns f
   where f.org_id = v_org and f.name = 'Choose Your Year Dec 15' and f.description like '%[hub_253]%';
  if v_camp is not null then
    select count(*) into n from public.sequences q where q.campaign_id = v_camp;
    if n > 1 then raise exception 'hub_253 rollback: the campaign has % sequences, expected 1; stop and look', n; end if;
    select q.id into v_seq from public.sequences q where q.campaign_id = v_camp;

    if exists (select 1 from public.campaign_enrollments e where e.campaign_id = v_camp) then
      raise exception 'hub_253 rollback: contacts are enrolled in Choose Your Year; nothing changed. Stop and look';
    end if;
    if exists (select 1 from public.sequence_enrollments e where e.sequence_id = v_seq) then
      raise exception 'hub_253 rollback: a sequence enrollment references the Choose Your Year sequence; nothing changed';
    end if;
    if exists (select 1 from public.campaign_routes r where r.campaign_id = v_camp) then
      raise exception 'hub_253 rollback: a route was added to Choose Your Year; nothing changed. Stop and look';
    end if;
    if exists (select 1 from public.funnel_campaigns f where f.sequence_id = v_seq) then
      raise exception 'hub_253 rollback: a campaign was linked to the Choose Your Year sequence; nothing changed';
    end if;
    if exists (select 1 from public.message_sends m
                where m.source_id = v_camp::text
                   or m.source_step_id in (select s.id::text from public.sequence_steps s where s.sequence_id = v_seq)) then
      raise exception 'hub_253 rollback: a send (dry run or live) references Choose Your Year; nothing changed';
    end if;
    if exists (select 1 from public.send_log l where l.campaign_id = v_camp) then
      raise exception 'hub_253 rollback: a gate decision references Choose Your Year; nothing changed';
    end if;
  end if;

  if exists (select 1 from public.hub_broadcasts) then
    raise exception 'hub_253 rollback: hub_broadcasts has rows; export them first (each has a backing funnel campaign). Nothing changed';
  end if;
  if exists (select 1 from public.hub_broadcast_sends) then
    raise exception 'hub_253 rollback: hub_broadcast_sends has rows; export them first. Nothing changed';
  end if;

  select s.setting_value into v_bk from public.org_settings s where s.org_id = v_org and s.setting_key = 'hub_253_rollback';
  if v_bk is null or not (v_bk ? 'cap_count_present') then
    raise exception 'hub_253 rollback: org_settings hub_253_rollback is missing; the prior cap is unknown. Nothing changed';
  end if;
  if (select (s.setting_value ->> 'cap_count')::int from public.org_settings s
       where s.org_id = v_org and s.setting_key = 'hub_send_policy') is distinct from 2 then
    raise exception 'hub_253 rollback: hub_send_policy.cap_count is no longer 2 (changed since hub_253); stop and look';
  end if;

  if exists (select 1 from public.sequence_steps s
              where (v_seq is null or s.sequence_id <> v_seq)
                and (s.cap_exempt or s.step_key is not null or s.timing <> 'delay' or s.anchor_setting is not null
                     or s.anchor_offset_minutes is not null or s.step_rules <> '{}'::jsonb or not s.is_active)) then
    raise exception 'hub_253 rollback: a step outside Choose Your Year uses a hub_253 column; dropping it would lose data. Nothing changed';
  end if;

  -- 2. the campaign rows hub_253 inserted
  if v_camp is not null then
    if v_seq is not null then
      delete from public.sequence_steps s where s.sequence_id = v_seq;
      get diagnostics n = row_count;
      if n > 16 then raise exception 'hub_253 rollback: % steps matched, expected at most 16', n; end if;
      delete from public.sequences q where q.id = v_seq;
    end if;
    delete from public.funnel_campaigns f where f.id = v_camp;
  end if;

  -- 3. the cap, exactly as found
  if (v_bk ->> 'cap_count_present')::boolean then
    update public.org_settings set setting_value = jsonb_set(setting_value, '{cap_count}', v_bk -> 'cap_count_prior'), updated_at = now()
     where org_id = v_org and setting_key = 'hub_send_policy';
  else
    update public.org_settings set setting_value = setting_value - 'cap_count', updated_at = now()
     where org_id = v_org and setting_key = 'hub_send_policy';
  end if;
  delete from public.org_settings where org_id = v_org and setting_key = 'hub_253_rollback';
end
$rb$;

-- 4. the sequence_steps columns
drop index public.sequence_steps_step_key;
alter table public.sequence_steps drop constraint sequence_steps_anchor_check;
alter table public.sequence_steps
  drop column is_active,
  drop column step_rules,
  drop column anchor_offset_minutes,
  drop column anchor_setting,
  drop column timing,
  drop column step_key,
  drop column cap_exempt;

-- 5. the broadcast tables, with their policies and indexes
drop policy hub_broadcast_sends_staff_read on public.hub_broadcast_sends;
drop policy hub_broadcasts_staff_read on public.hub_broadcasts;
drop table public.hub_broadcast_sends;
drop table public.hub_broadcasts;

-- 6. the ledger row
delete from supabase_migrations.schema_migrations where name = 'hub_253_cyy_broadcasts';

commit;
