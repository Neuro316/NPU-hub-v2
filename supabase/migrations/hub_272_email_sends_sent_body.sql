-- hub_272_email_sends_sent_body.sql
--
-- STATUS: APPLIED by the Hub chat on Shane's go ("go hub 272", Dec 29 2026, 11:20 AM ET). Nonprod (cpasntagxhxitavivwlb) ledger
-- version 20261229162055, production (htfrfaxlcuyawtlztxxm) ledger version 20261229162107. NOTIFY pgrst sent. Read-back: the four
-- nullable columns exist and email_sends still has only the email_sends_via_campaign policy. Shipped with PR 161 (main 6d53bd1).
-- (hub-campaigns inbox 033.)
-- Hub band: hub_271 is the highest on main when this was written. Check for a newer number before applying.
--
-- WHY: Compose Email keeps only subject and recipient. Shane (Dec 23) wants what was sent visible in the Hub. The existing
-- tables cannot hold it: crm_messages has msg_type CHECK ('sms','mms') and the contact's text timeline renders every row in
-- the conversation as a text; activity_log drops body and subject on purpose (src/lib/activity-log.ts, any org member can read it).
-- email_sends already holds one row per Compose send and is NOT browser-readable for one-off rows (policy
-- email_sends_via_campaign admits campaign rows only), so a body kept there is read only through GET /api/email/sent.
--
-- WHAT CHANGES (email_sends only, four nullable columns, no row read or written, no constraint, policy or grant change):
--   body_html text       the full message as sent, signature included
--   from_email text      the address it was sent from
--   sent_by uuid         the auth user who pressed Send (no foreign key: a superadmin may have no profile in the org)
--   sent_by_name text    that person's name at the time
-- The code writes these after a successful send only, in a separate update, so shipping the code before this file is safe: the
-- update fails, is logged, and the send and its record are unaffected (the email just cannot be shown yet).
--
-- READ FIRST: the guard below refuses to run unless hub_268's columns exist and none of the new ones do.
--
-- READ-BACK:
--   select column_name, data_type, is_nullable from information_schema.columns where table_schema = 'public'
--    and table_name = 'email_sends' and column_name in ('body_html','from_email','sent_by','sent_by_name') order by 1;  -- 4 rows, all nullable
--   select polname from pg_policy where polrelid = 'public.email_sends'::regclass;       -- still only email_sends_via_campaign
--   select count(*) from supabase_migrations.schema_migrations where name = 'hub_272_email_sends_sent_body';  -- 1
--
-- ROLLBACK: supabase/rollbacks/hub_272_email_sends_sent_body.rollback.sql

begin;

do $$
begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'email_sends' and column_name = 'send_kind') then
    raise exception 'hub_272: email_sends.send_kind is missing (hub_268 not applied)';
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'email_sends'
              and column_name in ('body_html','from_email','sent_by','sent_by_name')) then
    raise exception 'hub_272: email_sends already has one of the new columns';
  end if;
end $$;

alter table public.email_sends add column body_html text;
alter table public.email_sends add column from_email text;
alter table public.email_sends add column sent_by uuid;
alter table public.email_sends add column sent_by_name text;

commit;
