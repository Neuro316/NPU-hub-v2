-- hub_261_followup_drafts.sql
--
-- STATUS: APPLIED 2026-12-04 by the Hub chat: nonprod (cpasntagxhxitavivwlb) ledger version 20261204172001, then
-- production (htfrfaxlcuyawtlztxxm) ledger version 20261204172221, each followed by NOTIFY pgrst and the read-back
-- below, which matched on both.
-- Hub band. hub_259 and hub_260 are proposed on other branches; no file or branch uses 261. This file touches only
-- public.hub_drafts, which neither of them touches, so the three may be applied in any order.
--
-- PURPOSE: Running List q35 Part 2 (hub-ops inbox 001). Every touchpoint follow-up card arrives with its follow-up
-- already drafted by the shared drafting core (src/lib/drafts/compose.ts), as one hub_drafts row (kind 'followup',
-- source_table 'hub_touchpoint_situations', both already allowed by hub_246). The draft goes out on the channel last
-- used with the person, so a follow-up may be a text. hub_drafts was built for Gmail reply drafts and refuses that:
--   connection_id NOT NULL     a text follow-up has no mailbox
--   gmail_thread_id NOT NULL   a text has no Gmail thread, and neither does an email follow-up that starts a new
--                              thread (booking link, coursework, discovery call)
--   hub_drafts_pointer         'sent' requires a Gmail draft id. A follow-up is sent by the Hub on Approve and send
--                              (Hub SMS, or one email through the mailbox), never through a Gmail draft
--   (no column)                nothing records which channel the draft is for
--
-- WHAT CHANGES (public.hub_drafts only):
--   1. connection_id and gmail_thread_id become nullable. A NEW constraint, hub_drafts_support_shape, keeps them
--      required for every 'support' draft, so the q10 inbox drafts keep exactly the rule they had.
--   2. channel text, nullable: 'email' or 'sms'. Required on a follow-up, always null on a support draft.
--   3. hub_drafts_followup_shape: a follow-up points at a touchpoint situation, has a channel, never has a Gmail
--      draft id, and its status is one of pending (drafted, waiting on a person), sent (Approve and send), skipped
--      (Skip), rejected (the card cleared before anyone acted) or needs_person (no usable draft); a text follow-up
--      has no mailbox and no thread; a sent follow-up has sent_at.
--   4. hub_drafts_pointer is replaced by the same rule limited to support drafts (byte for byte the hub_246 check,
--      with "kind = 'followup' or" in front).
--   5. authenticated gets SELECT on the new channel column, like the other non-text columns (hub_252 moved this table
--      to column grants, so a new column is not readable by authenticated until granted). body, subject, to_header
--      and cc_header stay service role only.
--   Nothing else changes: the unique (source_table, source_id, kind) still allows one follow-up draft per situation,
--   RLS, the staff select policy, the indexes and every existing row are untouched. Every existing row is kind
--   'support' with a mailbox and a thread, so the new constraints validate against the current data.
--
-- READ FIRST (before the apply; the apply stops on its own if any of these is off):
--   select count(*) from public.hub_drafts where kind <> 'support';                                          -- 0
--   select count(*) from public.hub_drafts where connection_id is null or gmail_thread_id is null;           -- 0
--   select pg_get_constraintdef(oid) from pg_constraint where conname = 'hub_drafts_pointer';
--     -- the hub_246 rule: (status in drafted, approved, edited, sent) = (gmail_draft_id is not null), or status rejected
--
-- READ-BACK (after the apply, on each project):
--   select version, name from supabase_migrations.schema_migrations where name = 'hub_261_followup_drafts';   -- 1 row
--   select column_name, is_nullable, data_type from information_schema.columns
--    where table_schema = 'public' and table_name = 'hub_drafts' and column_name in ('connection_id', 'gmail_thread_id', 'channel')
--    order by column_name;                                                    -- channel YES text, connection_id YES uuid, gmail_thread_id YES text
--   select conname from pg_constraint where conrelid = 'public.hub_drafts'::regclass
--    and conname in ('hub_drafts_support_shape', 'hub_drafts_followup_shape', 'hub_drafts_pointer', 'hub_drafts_channel_check')
--    order by conname;                                                        -- 4 rows
--   select count(*) from public.hub_drafts where kind = 'followup';           -- 0
--   select privilege_type from information_schema.column_privileges
--    where table_name = 'hub_drafts' and column_name = 'channel' and grantee = 'authenticated';                   -- SELECT
--   select count(*) from information_schema.column_privileges
--    where table_name = 'hub_drafts' and column_name in ('body', 'subject', 'to_header', 'cc_header') and grantee = 'authenticated';  -- 0
--
-- ROLLBACK (removes the follow-up drafts first: they cannot exist under the old rules. Their board cards and
-- touchpoint situations stay; a lesson learned from a follow-up edit goes with its row):
--   begin;
--   delete from public.hub_drafts where kind = 'followup';
--   revoke select (channel) on public.hub_drafts from authenticated;
--   alter table public.hub_drafts drop constraint if exists hub_drafts_followup_shape;
--   alter table public.hub_drafts drop constraint if exists hub_drafts_support_shape;
--   alter table public.hub_drafts drop constraint hub_drafts_pointer;
--   alter table public.hub_drafts add constraint hub_drafts_pointer
--     check ((status in ('drafted', 'approved', 'edited', 'sent')) = (gmail_draft_id is not null) or status = 'rejected');
--   alter table public.hub_drafts drop column if exists channel;
--   alter table public.hub_drafts alter column connection_id set not null, alter column gmail_thread_id set not null;
--   delete from supabase_migrations.schema_migrations where name = 'hub_261_followup_drafts';
--   commit;
--   NOTIFY pgrst, 'reload schema';

begin;

do $$
begin
  if exists (select 1 from public.hub_drafts where kind <> 'support' or connection_id is null or gmail_thread_id is null) then
    raise exception 'hub_261: hub_drafts already holds a row that is not a Gmail support draft; stop and read it first';
  end if;
end $$;

alter table public.hub_drafts
  alter column connection_id drop not null,
  alter column gmail_thread_id drop not null,
  add column channel text constraint hub_drafts_channel_check check (channel is null or channel in ('email', 'sms'));

-- the q10 inbox drafts keep the rule they had: a mailbox and a thread, and no channel
alter table public.hub_drafts add constraint hub_drafts_support_shape
  check (kind <> 'support' or (connection_id is not null and gmail_thread_id is not null and channel is null));

-- a follow-up: one touchpoint situation, a channel, never a Gmail draft; a text has no mailbox or thread; sent has a time
alter table public.hub_drafts add constraint hub_drafts_followup_shape
  check (kind <> 'followup' or (
    source_table = 'hub_touchpoint_situations'
    and channel is not null
    and gmail_draft_id is null
    and gmail_draft_message_id is null
    and status in ('pending', 'sent', 'skipped', 'rejected', 'needs_person')
    and (channel = 'email' or (connection_id is null and gmail_thread_id is null))
    and (status <> 'sent' or sent_at is not null)
  ));

-- the Gmail draft pointer rule, now for support drafts only
alter table public.hub_drafts drop constraint hub_drafts_pointer;
alter table public.hub_drafts add constraint hub_drafts_pointer
  check (kind = 'followup' or (status in ('drafted', 'approved', 'edited', 'sent')) = (gmail_draft_id is not null) or status = 'rejected');

grant select (channel) on public.hub_drafts to authenticated;

comment on column public.hub_drafts.channel is
  'q35 Part 2: the channel a follow-up draft goes out on (email or sms), from the last channel used with the person. Null on support drafts.';

commit;
