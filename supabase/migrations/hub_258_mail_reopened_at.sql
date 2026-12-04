-- hub_258_mail_reopened_at.sql
--
-- STATUS: APPLIED 2026-12-03 by the Hub chat: nonprod (cpasntagxhxitavivwlb) ledger version 20261204035913, then
-- production (htfrfaxlcuyawtlztxxm) ledger version 20261204035948, each followed by NOTIFY pgrst and a read-back.
-- Hub band. hub_257 is applied (2026-12-03); no file or branch uses 258.
--
-- PURPOSE: Running List q49, follow-up to hub_257. One column on hub_mail_messages:
--   reopened_at   set by Reopen. The 5-minute review check counts only replies sent after the later of received_at and
--                 reopened_at, so a message someone reopens is not closed again, five minutes later, by the reply that
--                 was already in its thread.
--   It was added to the hub_257 file after hub_257 had been applied, so it never reached either database.
--   The q49 code still runs without it (it reads and writes the column only when present), so a rollback only brings
--   back one gap: Reopen on a Replied message would hold only until the next check, which marks it Replied again.
--
-- ACCESS: unchanged. hub_mail_messages stays service role only (RLS on, no policies, no anon or authenticated grants).
--
-- READ-BACK:
--   select version, name from supabase_migrations.schema_migrations where name = 'hub_258_mail_reopened_at';     -- 1 row
--   select data_type, is_nullable from information_schema.columns
--    where table_schema = 'public' and table_name = 'hub_mail_messages' and column_name = 'reopened_at';         -- timestamp with time zone, YES
--   select count(*) from public.hub_mail_messages where reopened_at is not null;                                 -- 0
--   select grantee, privilege_type from information_schema.role_table_grants
--    where table_name = 'hub_mail_messages' and grantee in ('anon', 'authenticated');                            -- no rows
--
-- ROLLBACK:
--   begin;
--   alter table public.hub_mail_messages drop column if exists reopened_at;
--   delete from supabase_migrations.schema_migrations where name = 'hub_258_mail_reopened_at';
--   commit;
--   NOTIFY pgrst, 'reload schema';
--   (The code keeps working without the column, with the gap described above. Nothing in Gmail is touched.)

begin;

alter table public.hub_mail_messages
  add column reopened_at timestamptz;

comment on column public.hub_mail_messages.reopened_at is
  'q49: the last Reopen. The 5-minute check counts only replies sent after it (and after received_at).';

commit;
