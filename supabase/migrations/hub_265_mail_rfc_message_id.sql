-- hub_265_mail_rfc_message_id.sql
--
-- STATUS: APPLIED 2026-12-16 (about 1:15 PM CST) by the Hub chat on Shane's go: nonprod (cpasntagxhxitavivwlb), then
-- production (htfrfaxlcuyawtlztxxm), then NOTIFY pgrst. Read back on both: rfc_message_id text, nullable; index
-- hub_mail_messages_rfc_id present; one ledger row named hub_265_mail_rfc_message_id; 0 rows filled; no anon or
-- authenticated grants.
-- Hub band. hub_264 is a file on an unmerged branch, so this is 265.
--
-- PURPOSE: hub-ops inbox 015, one review item per email. hub_mail_messages has one row per mailbox copy and Gmail's ids
-- are per mailbox. The RFC 822 Message-ID header is the same on every copy.
--   rfc_message_id   written by the mail sync at triage. NULL on every existing row (no backfill): those are matched by
--                    sender, subject and received time to the second (src/lib/mail/email-group.ts).
-- The code runs without this column (it reads and writes it only when present).
--
-- ACCESS: unchanged. hub_mail_messages stays service role only (RLS on, no policies, no anon or authenticated grants).
--
-- READ-BACK:
--   select version, name from supabase_migrations.schema_migrations where name = 'hub_265_mail_rfc_message_id';  -- 1 row
--   select data_type, is_nullable from information_schema.columns
--    where table_schema = 'public' and table_name = 'hub_mail_messages' and column_name = 'rfc_message_id';       -- text, YES
--   select indexname from pg_indexes where tablename = 'hub_mail_messages' and indexname = 'hub_mail_messages_rfc_id'; -- 1 row
--   select count(*) from public.hub_mail_messages where rfc_message_id is not null;                              -- 0 right after apply
--   select grantee, privilege_type from information_schema.role_table_grants
--    where table_name = 'hub_mail_messages' and grantee in ('anon', 'authenticated');                           -- no rows
--
-- ROLLBACK:
--   begin;
--   drop index if exists public.hub_mail_messages_rfc_id;
--   alter table public.hub_mail_messages drop column if exists rfc_message_id;
--   delete from supabase_migrations.schema_migrations where name = 'hub_265_mail_rfc_message_id';
--   commit;
--   NOTIFY pgrst, 'reload schema';

begin;

alter table public.hub_mail_messages
  add column rfc_message_id text check (rfc_message_id is null or length(rfc_message_id) <= 500);

create index hub_mail_messages_rfc_id on public.hub_mail_messages (rfc_message_id) where rfc_message_id is not null;

comment on column public.hub_mail_messages.rfc_message_id is
  'inbox 015: the RFC 822 Message-ID header, the same on every mailbox copy of one email. An id, never content.';

commit;
