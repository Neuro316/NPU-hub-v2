-- hub_255_ads_ingest.rollback.sql
--
-- ROLLBACK for supabase/migrations/hub_255_ads_ingest.sql (first proposed as hub_252). PROPOSED 2026-12-01, REVISION 2
-- 2026-12-02. NOT APPLIED. Runs only on a go, by the coordinator, on the project hub_255 was applied to. One transaction. Safe on nonprod (cpasntagxhxitavivwlb) and
-- production (htfrfaxlcuyawtlztxxm) unchanged.
--
-- DESTROYS every row of contact_attribution and ad_events. Export both first if any row matters:
--   select * from public.contact_attribution;  select * from public.ad_events;
--
-- What it does:
--   1. The pipeline "Choose Your Year Dec 15" (crm_pipelines id pipeline-cyy-dec15) and its stages are removed ONLY when
--      no card sits in them: no contact_pipeline_positions row, no contact whose legacy pipeline_id is it, and no
--      funnel campaign entering it. Otherwise it is kept and a NOTICE says why; remove it in Edit Stages later.
--      Removal takes it out of org_settings.crm_pipelines (no other pipeline moves: it is the last entry or is cut
--      out in place) and deletes its public.pipelines row (its pipeline_stages go with it, on delete cascade). Live
--      table-only pipelines that the sync would archive are restored, as in the migration.
--   2. The org_settings key hub_cyy is deleted (whatever the dry run set in it).
--   3. Tags: hub_255 seeded none (tags are free text on contacts.tags), so there is nothing to remove.
--   4. Drops ad_events and contact_attribution; their policies and indexes go with them.
--   5. Deletes the ledger row.
-- Nothing that existed before hub_255 is touched. GUARD: before the crm_pipelines write it snapshots every pipeline
-- of the org other than pipeline-cyy-dec15 (archived_at, name, position, is_default, legacy_key) and every one of
-- their stages (archived_at, name, position, legacy_key, color, closed flags); after the sync and the restore it
-- compares and raises on any difference, so the rollback cannot commit if it changed anything else. The sync never
-- touches the stages of a pipeline the setting does not name (hub_211:503-504 only reach pipelines it names).
--
-- READ-BACK:
--   select to_regclass('public.contact_attribution'), to_regclass('public.ad_events');                  -- both null
--   select count(*) from public.pipelines where org_id = '00000000-0000-0000-0000-000000000001'
--     and legacy_key = 'pipeline-cyy-dec15';                                                             -- 0 (or 1 if kept)
--   select count(*) from public.org_settings where setting_key = 'hub_cyy';                               -- 0
--   select count(*) from supabase_migrations.schema_migrations where name = 'hub_255_ads_ingest';         -- 0
--   NOTIFY pgrst, 'reload schema';

begin;

do $rb$
declare
  c_org     constant uuid := '00000000-0000-0000-0000-000000000001';
  c_pipe    constant text := 'pipeline-cyy-dec15';
  v_pid     uuid;
  v_cards   int;
  v_cfg     jsonb;
  v_pipes   jsonb;
  v_orphans uuid[];
  v_p_before jsonb; v_s_before jsonb; v_p_after jsonb; v_s_after jsonb;
begin
  select pl.id into v_pid from public.pipelines pl where pl.org_id = c_org and pl.legacy_key = c_pipe;

  -- GUARD, before: every other pipeline of the org and every one of their stages
  select coalesce(jsonb_agg(jsonb_build_object('id', pl.id, 'legacy_key', pl.legacy_key, 'name', pl.name,
           'position', pl.position, 'is_default', pl.is_default, 'archived_at', pl.archived_at) order by pl.id), '[]'::jsonb)
    into v_p_before from public.pipelines pl where pl.org_id = c_org and pl.legacy_key <> c_pipe;
  select coalesce(jsonb_agg(jsonb_build_object('id', st.id, 'pipeline_id', st.pipeline_id, 'legacy_key', st.legacy_key,
           'name', st.name, 'position', st.position, 'color', st.color, 'is_closed_won', st.is_closed_won,
           'is_closed_lost', st.is_closed_lost, 'archived_at', st.archived_at) order by st.id), '[]'::jsonb)
    into v_s_before from public.pipeline_stages st join public.pipelines pl on pl.id = st.pipeline_id
   where pl.org_id = c_org and pl.legacy_key <> c_pipe;

  select
      (select count(*) from public.contact_pipeline_positions cpp where v_pid is not null and cpp.pipeline_id = v_pid)
    + (select count(*) from public.contacts c where c.org_id = c_org and c.pipeline_id = c_pipe)
    + (select count(*) from public.funnel_campaigns f where v_pid is not null and f.entry_pipeline_id = v_pid)
    into v_cards;

  if v_cards > 0 then
    raise notice 'hub_255 rollback: pipeline % kept, % card(s) or campaign(s) still use it', c_pipe, v_cards;
  else
    select s.setting_value into v_cfg from public.org_settings s
     where s.org_id = c_org and s.setting_key = 'crm_pipelines' for update;
    if v_cfg is not null and jsonb_typeof(v_cfg -> 'pipelines') = 'array'
       and exists (select 1 from jsonb_array_elements(v_cfg -> 'pipelines') p where p ->> 'id' = c_pipe) then
      select coalesce(array_agg(pl.id), '{}') into v_orphans from public.pipelines pl
       where pl.org_id = c_org and pl.archived_at is null and pl.legacy_key <> c_pipe
         and not exists (select 1 from jsonb_array_elements(v_cfg -> 'pipelines') p where p ->> 'id' = pl.legacy_key);
      select coalesce(jsonb_agg(t.p order by t.o), '[]'::jsonb) into v_pipes
        from jsonb_array_elements(v_cfg -> 'pipelines') with ordinality t(p, o) where t.p ->> 'id' is distinct from c_pipe;
      -- fires hub_org_settings_pipeline_sync, which archives the removed pipeline before it is deleted below
      update public.org_settings set setting_value = jsonb_set(v_cfg, '{pipelines}', v_pipes)
       where org_id = c_org and setting_key = 'crm_pipelines';
      update public.pipelines set archived_at = null where id = any(v_orphans) and archived_at is not null;
    end if;
    if v_pid is not null then
      delete from public.pipelines where id = v_pid;   -- its pipeline_stages go with it (on delete cascade)
    end if;
  end if;

  -- GUARD, after: nothing else may differ
  select coalesce(jsonb_agg(jsonb_build_object('id', pl.id, 'legacy_key', pl.legacy_key, 'name', pl.name,
           'position', pl.position, 'is_default', pl.is_default, 'archived_at', pl.archived_at) order by pl.id), '[]'::jsonb)
    into v_p_after from public.pipelines pl where pl.org_id = c_org and pl.legacy_key <> c_pipe;
  select coalesce(jsonb_agg(jsonb_build_object('id', st.id, 'pipeline_id', st.pipeline_id, 'legacy_key', st.legacy_key,
           'name', st.name, 'position', st.position, 'color', st.color, 'is_closed_won', st.is_closed_won,
           'is_closed_lost', st.is_closed_lost, 'archived_at', st.archived_at) order by st.id), '[]'::jsonb)
    into v_s_after from public.pipeline_stages st join public.pipelines pl on pl.id = st.pipeline_id
   where pl.org_id = c_org and pl.legacy_key <> c_pipe;
  if v_p_after is distinct from v_p_before then
    raise exception 'hub_255 rollback: an existing pipeline changed; nothing was committed';
  end if;
  if v_s_after is distinct from v_s_before then
    raise exception 'hub_255 rollback: an existing pipeline stage changed; nothing was committed';
  end if;

  delete from public.org_settings where org_id = c_org and setting_key = 'hub_cyy';
end
$rb$;

drop table if exists public.ad_events;
drop table if exists public.contact_attribution;

delete from supabase_migrations.schema_migrations where name = 'hub_255_ads_ingest';

commit;
