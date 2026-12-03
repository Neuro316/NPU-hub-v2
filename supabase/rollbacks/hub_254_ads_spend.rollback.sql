-- hub_254_ads_spend.rollback.sql
--
-- ROLLBACK for supabase/migrations/hub_254_ads_spend.sql. PROPOSED 2026-12-01. NOT APPLIED (hub_254 itself is applied on
-- nonprod Dec 2 2026 and on production Dec 3 2026). Runs only on a go, by the
-- coordinator, on the project hub_254 was applied to. One transaction. Safe on nonprod (cpasntagxhxitavivwlb) and
-- production (htfrfaxlcuyawtlztxxm) unchanged, and safe to run twice.
--
-- DESTROYS every row of ad_spend_daily (all imported spend). It can be imported again from Meta by the spend import.
-- Export it first if any row matters:
--   select * from public.ad_spend_daily;
--
-- What it does:
--   1. Drops public.ad_spend_daily; its policy, indexes, constraints and grants go with it. No cascade: if anything
--      created later depends on the table, the drop fails and the whole rollback stops with nothing changed.
--   2. Deletes the org_settings key hub_ads in the Neuro Progeny org (whatever a person set in it).
--   3. Deletes the ledger row.
-- Nothing that existed before hub_254 is touched.
--
-- READ-BACK:
--   select to_regclass('public.ad_spend_daily');                                                              -- null
--   select count(*) from public.org_settings
--    where org_id = '00000000-0000-0000-0000-000000000001' and setting_key = 'hub_ads';                       -- 0
--   select count(*) from supabase_migrations.schema_migrations where name = 'hub_254_ads_spend';               -- 0
--   NOTIFY pgrst, 'reload schema';

begin;

drop table if exists public.ad_spend_daily;

delete from public.org_settings
 where org_id = '00000000-0000-0000-0000-000000000001' and setting_key = 'hub_ads';

delete from supabase_migrations.schema_migrations where name = 'hub_254_ads_spend';

commit;
