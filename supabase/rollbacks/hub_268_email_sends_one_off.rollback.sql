-- hub_268_email_sends_one_off.rollback.sql
--
-- ROLLBACK for supabase/migrations/hub_268_email_sends_one_off.sql. The migration is APPLIED (2026-12-17, nonprod 20261217204353, production 20261217204402); this rollback is NOT applied and runs only on a go.
--
-- DELETES every email_sends row that has no campaign (the Compose Email send records), because campaign_id goes back to
-- NOT NULL and cannot hold them. Campaign rows are untouched. Export first if the records matter:
--   select * from public.email_sends where campaign_id is null;
-- Ship the code revert (or keep the code unmerged) before this runs: the merged code writes send_kind, subject and to_email.
--
-- READ-BACK:
--   select count(*) from public.email_sends where campaign_id is null;                                             -- 0
--   select is_nullable from information_schema.columns where table_schema = 'public' and table_name = 'email_sends'
--     and column_name = 'campaign_id';                                                                              -- NO
--   select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'email_sends'
--     and column_name in ('send_kind','subject','to_email');                                                        -- 0
--   select count(*) from supabase_migrations.schema_migrations where name = 'hub_268_email_sends_one_off';          -- 0

begin;

delete from public.email_sends where campaign_id is null;
alter table public.email_sends drop constraint if exists email_sends_kind_campaign_check;
alter table public.email_sends drop constraint if exists email_sends_send_kind_check;
alter table public.email_sends drop column if exists to_email;
alter table public.email_sends drop column if exists subject;
alter table public.email_sends drop column if exists send_kind;
alter table public.email_sends alter column campaign_id set not null;
delete from supabase_migrations.schema_migrations where name = 'hub_268_email_sends_one_off';

commit;
