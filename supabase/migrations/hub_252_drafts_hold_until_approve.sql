-- hub_252_drafts_hold_until_approve.sql
--
-- STATUS: APPLIED 2026-12-02 by the Hub chat (production ledger confirmed by the Hub coordinator 2026-12-03; this header
-- said PROPOSED until q49 corrected it). Comment only: the SQL below is unchanged.
-- Hub band: hub_251 is the latest applied. hub_252 was once proposed for "Draft anyway" and deleted unapplied (ruling 12),
-- so the number is free.
--
-- PURPOSE: inbox learning ruling 15 (Cameron 2026-12-02), hold drafts in the Hub until Approve.
--   A new reply draft is no longer a Gmail draft. It is a hub_drafts row with status 'pending' that holds the draft's
--   subject, body, To and Cc. Approve in the Inbox review pane is the only path that writes it to Gmail (drafts.create
--   in the thread), after which the row is 'approved' with its Gmail pointer, as today.
--   This REVERSES Cameron's rule of 2026-11-18 written in hub_246 ("there is no subject, body or draft text column, and
--   none may be added"), by his own decision: the text is kept on the row from then on.
--
--   hub_drafts:
--     subject, body, to_header, cc_header   new, nullable, with length checks; the headers have no CR or LF
--     hub_drafts_status_check               replaced to allow 'pending'
--     hub_drafts_pointer                    UNCHANGED. 'pending' is not in its list, so a pending row must have
--                                           gmail_draft_id null: (false) = (gmail_draft_id is not null) holds only when
--                                           the id is null. That is the rule we want: nothing in Gmail until Approve.
--   No backfill. Rows already 'drafted' have Gmail drafts and keep working as they do today.
--
-- ACCESS: the browser never reads hub_drafts (the Hub's routes do, with the service role and the mailbox privacy rule).
--   Today authenticated staff of the org may SELECT every column. Draft text now lives here, and a private mailbox's
--   drafts are for its owner only, so the table-wide SELECT grant is replaced by a column grant on every column EXCEPT
--   the four new ones. The RLS policy is unchanged. Only the service role reads the text.
--
-- READ-BACK:
--   select column_name, data_type, is_nullable from information_schema.columns
--    where table_schema = 'public' and table_name = 'hub_drafts' and column_name in ('subject', 'body', 'to_header', 'cc_header');
--                                                                                  -- 4 rows, text, YES
--   select pg_get_constraintdef(oid) from pg_constraint where conname = 'hub_drafts_status_check';   -- includes 'pending'
--   select pg_get_constraintdef(oid) from pg_constraint where conname = 'hub_drafts_pointer';        -- as before
--   select column_name from information_schema.column_privileges
--    where table_name = 'hub_drafts' and grantee = 'authenticated' and privilege_type = 'SELECT'
--      and column_name in ('subject', 'body', 'to_header', 'cc_header');          -- no rows
--   select count(*) from public.hub_drafts where status = 'pending';               -- 0
--
-- ROLLBACK (only while no row is 'pending'; reject or approve those first):
--   begin;
--   alter table public.hub_drafts drop constraint hub_drafts_status_check;
--   alter table public.hub_drafts add constraint hub_drafts_status_check
--     check (status in ('drafted', 'approved', 'edited', 'rejected', 'sent', 'needs_person', 'skipped'));
--   alter table public.hub_drafts drop column subject, drop column body, drop column to_header, drop column cc_header;
--   revoke select on public.hub_drafts from authenticated;
--   grant select on public.hub_drafts to authenticated;
--   delete from supabase_migrations.schema_migrations where name = 'hub_252_drafts_hold_until_approve';
--   commit;
--   (Gmail drafts already made by Approve stay in Gmail; nothing in Gmail is touched by the rollback.)

begin;

alter table public.hub_drafts
  add column subject   text check (subject   is null or (length(subject)   <= 1000  and subject   !~ '[\r\n]')),
  add column body      text check (body      is null or  length(body)      <= 10000),
  add column to_header text check (to_header is null or (length(to_header) <= 8000  and to_header !~ '[\r\n]')),
  add column cc_header text check (cc_header is null or (length(cc_header) <= 16000 and cc_header !~ '[\r\n]'));

alter table public.hub_drafts drop constraint hub_drafts_status_check;
alter table public.hub_drafts add constraint hub_drafts_status_check
  check (status in ('pending', 'drafted', 'approved', 'edited', 'rejected', 'sent', 'needs_person', 'skipped'));

-- the draft text is for the service role only: authenticated keeps SELECT on every other column
revoke select on public.hub_drafts from authenticated;
grant select (id, org_id, connection_id, gmail_thread_id, gmail_draft_id, gmail_draft_message_id, kind, source_table, source_id,
              contact_id, status, reason, draft_shape, created_at, updated_at, reviewed_at, reviewed_by, sent_at, lesson,
              is_pinned, retired_at)
  on public.hub_drafts to authenticated;

comment on column public.hub_drafts.body is 'Ruling 15: the draft text while it is held in the Hub (pending) and after. Service role only.';
comment on column public.hub_drafts.to_header is 'Ruling 14: the reply-all To line. Service role only.';
comment on column public.hub_drafts.cc_header is 'Ruling 14: the reply-all Cc line (our own mailboxes left out). Service role only.';
comment on table public.hub_drafts is
  'Reply drafts: held in the Hub (pending, with text) until Approve writes a Gmail draft; then a pointer to it, its review status and one lesson sentence. Staff of the org read the non-text columns; service role writes.';

commit;
