-- Rollback stops future syncing only. It does not restore the old card values;
-- those are in Drive Reference hub-contact-consent-backup-20261216.csv.
begin;
drop trigger if exists consent_events_sync_contact on public.consent_events;
drop function if exists public.hub_sync_contact_consent();
delete from supabase_migrations.schema_migrations where name = 'hub_sync_contact_consent_from_events';
commit;
