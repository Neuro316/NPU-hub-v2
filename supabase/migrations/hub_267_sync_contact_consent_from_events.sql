-- hub_267_sync_contact_consent_from_events.sql
--
-- STATUS: Production: APPLIED Dec 16 2026, about 4:25 PM ET, by the Ads chat on Cameron's approval. Its ledger name there is
-- hub_sync_contact_consent_from_events (version 20261216212522), not this file's name. Never re-run it against production.
-- Nonprod: APPLIED Dec 17 2026, about 9:41 AM CST, by the Hub chat, ledger name hub_sync_contact_consent_from_events
-- (version 20261217154114), NOTIFY pgrst run; the function definition is identical to production's (same md5).
-- Hub band (200+): hub_264, hub_265 and hub_266 are on main; this file records an already-applied trigger.
--
-- PURPOSE: record_consent() never updated contacts.sms_consent or contacts.email_consent, so contact cards showed stale
-- consent (106 sms and 532 email values were wrong). A one-time data fix corrected the cards; the backup of the old values
-- is Drive Reference hub-contact-consent-backup-20261216.csv. This trigger keeps the cards in step with consent_events
-- (marketing kind only, newest event wins) from now on.
--
-- SAFE TO RE-RUN: create or replace, and drop trigger if exists before create.
--
-- ROLLBACK: supabase/rollbacks/hub_267_sync_contact_consent_from_events.rollback.sql

create or replace function public.hub_sync_contact_consent()
returns trigger language plpgsql security definer set search_path to '' as $$
begin
  if new.kind <> 'marketing' then return new; end if;
  if new.channel = 'sms' then
    update public.contacts
       set sms_consent = (new.action = 'granted'), sms_consent_at = new.occurred_at
     where id = new.contact_id
       and (sms_consent_at is null or sms_consent_at <= new.occurred_at);
  elsif new.channel = 'email' then
    update public.contacts
       set email_consent = (new.action = 'granted'), email_consent_at = new.occurred_at
     where id = new.contact_id
       and (email_consent_at is null or email_consent_at <= new.occurred_at);
  end if;
  return new;
end $$;

drop trigger if exists consent_events_sync_contact on public.consent_events;
create trigger consent_events_sync_contact
after insert on public.consent_events
for each row execute function public.hub_sync_contact_consent();
