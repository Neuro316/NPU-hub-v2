-- hub_257_inbox_review_statuses.sql
--
-- STATUS: PROPOSED 2026-12-03. NOT APPLIED. Needs a go. Applied by the Hub chat: nonprod (cpasntagxhxitavivwlb)
-- first, then production (htfrfaxlcuyawtlztxxm), then NOTIFY pgrst and a read-back.
-- Hub band. hub_251 to hub_255 are files on main; hub_256 (hub_256_contact_facts_perf) is a file on
-- feat/ads-campaigns. hub_251 was reserved for this and is taken (priority_feedback_v2), so this is 257.
--
-- PURPOSE: Running List q49, Inbox review pane.
--   hub_mail_messages gains the OUTCOME of a message, kept apart from status (new | seen | done):
--     outcome                   replied | dismissed | no_reply_needed. NULL means no decision yet.
--     outcome_at                when the outcome was recorded
--     outcome_by                the person who clicked No reply needed (auth user); NULL when the 5-minute check set it
--     outcome_reason            No reply needed only: handled_elsewhere | not_needed | spam | fyi
--     outcome_note              Dismissed only: one short fixed line written by the Hub (at most 200 characters, one
--                               line, no @). Never text from an email.
--     replied_from              Replied only: the lowercased From address of the reply, read from the thread's metadata
--     replied_gmail_message_id  Replied only: the Gmail id of that reply (to open it in Gmail)
--     reopened_at               set by Reopen. The 5-minute check counts only replies sent after the later of
--                               received_at and reopened_at, so a reopened message is not closed again by the same reply
--   (reopened_at added 2026-12-03 after report 001, before any go.)
--   An outcome always goes with status 'done', so every existing "not done" filter (Needs review, the review queue,
--   Handled closing a thread) already leaves these messages out. Reopen clears the outcome and the status together.
--   NO SUBJECT, SUMMARY OR BODY COLUMN IS ADDED. Bodies are read through the Gmail API at view time and never stored.
--   hub_drafts is UNCHANGED: a draft gone with a reply stays 'sent', a draft gone with no reply stays 'rejected'
--   (the statuses the learning loop already writes). No Reply Needed never touches the draft or Gmail.
--
-- ACCESS: unchanged. hub_mail_messages stays service role only (RLS on, no policies, nothing granted to anon or
--   authenticated, hub_217). The mailbox owner rule is enforced in the Hub's routes (ownerEquivalent).
--
-- READ-BACK:
--   select version, name from supabase_migrations.schema_migrations where name = 'hub_257_inbox_review_statuses'; -- 1 row
--   select column_name, data_type, is_nullable from information_schema.columns
--    where table_schema = 'public' and table_name = 'hub_mail_messages'
--      and column_name in ('outcome', 'outcome_at', 'outcome_by', 'outcome_reason', 'outcome_note',
--                          'replied_from', 'replied_gmail_message_id', 'reopened_at') order by 1;  -- 8 rows, all nullable
--   select conname from pg_constraint where conrelid = 'public.hub_mail_messages'::regclass
--      and conname like 'hub_mail_messages_outcome%' order by 1;                       -- 4 rows
--   select indexname from pg_indexes where tablename = 'hub_mail_messages' and indexname = 'hub_mail_messages_undecided'; -- 1 row
--   select count(*) from public.hub_mail_messages where outcome is not null;           -- 0
--   select grantee, privilege_type from information_schema.role_table_grants
--    where table_name = 'hub_mail_messages' and grantee in ('anon', 'authenticated');  -- no rows
--   select count(*) from pg_policies where tablename = 'hub_mail_messages';            -- 0
--
-- ROLLBACK:
--   begin;
--   drop index if exists public.hub_mail_messages_undecided;
--   alter table public.hub_mail_messages
--     drop constraint if exists hub_mail_messages_outcome_done,
--     drop constraint if exists hub_mail_messages_outcome_replied,
--     drop constraint if exists hub_mail_messages_outcome_reason,
--     drop constraint if exists hub_mail_messages_outcome_note;
--   alter table public.hub_mail_messages
--     drop column if exists outcome, drop column if exists outcome_at, drop column if exists outcome_by,
--     drop column if exists outcome_reason, drop column if exists outcome_note,
--     drop column if exists replied_from, drop column if exists replied_gmail_message_id, drop column if exists reopened_at;
--   delete from supabase_migrations.schema_migrations where name = 'hub_257_inbox_review_statuses';
--   commit;
--   NOTIFY pgrst, 'reload schema';
--   (Outcomes recorded under hub_257 are lost; those messages keep status 'done', so they stay out of Needs review.
--   Roll the code back first: the q49 code writes these columns. Nothing in Gmail is touched by the rollback.)

begin;

alter table public.hub_mail_messages
  add column outcome                  text check (outcome is null or outcome in ('replied', 'dismissed', 'no_reply_needed')),
  add column outcome_at               timestamptz,
  add column outcome_by               uuid references auth.users(id) on delete set null,
  add column outcome_reason           text check (outcome_reason is null or outcome_reason in ('handled_elsewhere', 'not_needed', 'spam', 'fyi')),
  add column outcome_note             text check (outcome_note is null or (length(outcome_note) between 1 and 200 and outcome_note !~ '[@\r\n]')),
  add column replied_from             text check (replied_from is null or (length(replied_from) <= 320 and replied_from = lower(replied_from))),
  add column replied_gmail_message_id text check (replied_gmail_message_id is null or replied_gmail_message_id ~ '^[0-9a-f]{1,32}$'),
  add column reopened_at              timestamptz;

alter table public.hub_mail_messages
  -- an outcome is a closed message, and every outcome has its time
  add constraint hub_mail_messages_outcome_done
    check (outcome is null or (status = 'done' and outcome_at is not null)),
  -- the reply fields belong to Replied only, and Replied always has the reply's id
  add constraint hub_mail_messages_outcome_replied
    check ((coalesce(outcome, '') = 'replied') = (replied_gmail_message_id is not null)
           and (replied_from is null or coalesce(outcome, '') = 'replied')),
  -- a reason belongs to No reply needed only, and No reply needed always has one
  add constraint hub_mail_messages_outcome_reason
    check ((coalesce(outcome, '') = 'no_reply_needed') = (outcome_reason is not null)),
  -- a note belongs to Dismissed only, and Dismissed always has one
  add constraint hub_mail_messages_outcome_note
    check ((coalesce(outcome, '') = 'dismissed') = (outcome_note is not null));

-- the 5-minute check: open messages per mailbox and thread with no decision yet
create index hub_mail_messages_undecided on public.hub_mail_messages (connection_id, gmail_thread_id)
  where outcome is null and status <> 'done';

comment on column public.hub_mail_messages.outcome is
  'q49: replied | dismissed | no_reply_needed, or null (no decision). Always with status done.';
comment on column public.hub_mail_messages.outcome_by is
  'q49: the person who chose No reply needed; null when the 5-minute check recorded Replied or Dismissed.';
comment on column public.hub_mail_messages.outcome_note is
  'q49: Dismissed only. A fixed Hub line, never email text.';
comment on column public.hub_mail_messages.reopened_at is
  'q49: the last Reopen. The 5-minute check counts only replies sent after it (and after received_at).';
comment on column public.hub_mail_messages.replied_from is
  'q49: Replied only. The reply''s From address (lowercased), from the thread metadata. No body.';

commit;
