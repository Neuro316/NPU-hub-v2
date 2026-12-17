-- hub_266_consent_basis_opt_out_default.rollback.sql
--
-- ROLLBACK for supabase/migrations/hub_266_consent_basis_opt_out_default.sql. The migration is APPLIED (nonprod and production, Dec 16 2026); this rollback has NOT been run anywhere. Runs only on a go.
--
-- DELETES every consent_events row with basis 'opt_out_default' (the default email grants), because the narrower CHECK cannot
-- hold them. consent_events is append-only, so the trigger is disabled for the delete and enabled again in the same
-- transaction. Those contacts go back to "never chose", which Compose Email still allows. Export first if the rows matter:
--   select * from public.consent_events where basis = 'opt_out_default';
-- Ship the code revert (or keep the code unmerged) before this runs: the merged code writes that basis.
--
-- READ-BACK:
--   select count(*) from public.consent_events where basis = 'opt_out_default';                          -- 0
--   select pg_get_constraintdef(oid) from pg_constraint where conname = 'consent_events_basis_check';    -- no opt_out_default
--   select count(*) from supabase_migrations.schema_migrations where name = 'hub_266_consent_basis_opt_out_default';  -- 0

begin;

alter table public.consent_events disable trigger consent_events_append_only;
delete from public.consent_events where basis = 'opt_out_default';
alter table public.consent_events enable trigger consent_events_append_only;

alter table public.consent_events drop constraint consent_events_basis_check;
alter table public.consent_events add constraint consent_events_basis_check
  check (basis in ('express_consent','existing_business_relationship','existing_relationship','transactional',
                   'unsubscribe','stop','bounce','complaint','admin'));

delete from supabase_migrations.schema_migrations where name = 'hub_266_consent_basis_opt_out_default';

commit;
