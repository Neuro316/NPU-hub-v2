-- hub_271_campaign_records.rollback.sql
-- ROLLBACK for supabase/migrations/hub_271_campaign_records.sql. PROPOSED 2026-12-18. NOT APPLIED. Runs only on a go,
-- by the Hub chat, on the project hub_271 was applied to (nonprod cpasntagxhxitavivwlb, production htfrfaxlcuyawtlztxxm).
--
-- DESTROYS every hub_campaigns row, including any campaign created through the form and any frozen snapshot. Export first if
-- any row beyond the seeded cyy_dec15 matters:
--   select * from public.hub_campaigns;
-- Nothing else is touched: hub_cyy, pipelines and every contact row stay as they are. The code falls back to hub_cyy and
-- the cyy_dec15 entry when the table is missing, so rolling back with the code still deployed drops no sign-up.
begin;
drop table if exists public.hub_campaigns;   -- its policy, index and constraints go with it
commit;

-- the ledger row (version is the timestamp the apply recorded; read it first)
--   select version, name from supabase_migrations.schema_migrations where name like '%campaign_records%';
--   delete from supabase_migrations.schema_migrations where name like '%campaign_records%';
notify pgrst, 'reload schema';
-- Read-back: select to_regclass('public.hub_campaigns');   -- null
