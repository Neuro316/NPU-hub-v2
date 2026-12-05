-- hub_262_funnel_send_mode.sql
--
-- STATUS: PROPOSED 2026-12-05, NOT APPLIED. Shane gives the go after reading this file in full. The Hub chat applies
-- it: nonprod (cpasntagxhxitavivwlb) first, then production (htfrfaxlcuyawtlztxxm), each followed by
-- NOTIFY pgrst, 'reload schema'; and the read-back below.
-- Hub band. hub_261 is the last Hub number on main; no file or branch uses 262.
--
-- PURPOSE: hub-ops inbox 005 Part B (plan in hub-ops outbox 013): the approval step for the funnel campaigns.
--   funnel_campaigns.send_mode   'review' (the default) or 'auto'. live_enabled stays the on/off switch for real sends;
--                                send_mode says whether a live step waits for a person. With 'review' the engine
--                                (src/lib/marketing/engine.ts) does not send a live step: it holds the step's rendered
--                                copy as ONE hub_drafts row (kind 'campaign_step') and the enrollment waits on that step
--                                until a person sends it (Conversations for a text, the campaign page for either) or
--                                marks it not needed. 'auto' sends as the engine does today. Every existing campaign
--                                becomes 'review'.
--   hub_drafts kind 'campaign_step'   the held step. Its source is the step's own message_sends row (the claim the
--                                engine already makes for every step), so the existing unique (source_table, source_id,
--                                kind) gives one draft per person and step. The copy is in body (and subject for an
--                                email), service role only, as for the follow-up drafts.
--
-- WHAT CHANGES:
--   1. funnel_campaigns: add send_mode text not null default 'review', check in ('review', 'auto').
--   2. hub_drafts_kind_check (hub_246's inline check, named by Postgres; values ('support', 'followup')) gains
--      'campaign_step'.
--   3. hub_drafts_source_table_check (hub_246's inline check; values ('hub_mail_messages', 'hub_touchpoint_situations'))
--      gains 'message_sends'.
--   4. NEW hub_drafts_campaign_step_shape: a held step points at a message_sends row, has a channel, no mailbox, no
--      Gmail thread or draft, its status is pending (waiting on a person), sent, skipped (not needed) or rejected (the
--      person left the campaign before anyone acted), and a sent one has sent_at.
--   5. hub_drafts_pointer (hub_261's form) is replaced by the same rule with campaign_step next to followup: neither is
--      ever a Gmail draft.
--   Nothing else: no grant changes (hub_drafts column grants already give authenticated the non-text columns, and
--   body and subject stay service role only), no RLS change, no index, no new table, no data change. Every existing
--   hub_drafts row is support or followup, so the new and replaced checks validate against the current data.
--
-- READ FIRST (before the apply; the apply stops on its own if either is off):
--   select pg_get_constraintdef(oid) from pg_constraint where conname = 'hub_drafts_kind_check';
--     -- CHECK ((kind = ANY (ARRAY['support'::text, 'followup'::text])))
--   select pg_get_constraintdef(oid) from pg_constraint where conname = 'hub_drafts_source_table_check';
--     -- CHECK ((source_table = ANY (ARRAY['hub_mail_messages'::text, 'hub_touchpoint_situations'::text])))
--   select count(*) from public.hub_drafts where kind not in ('support', 'followup');               -- 0
--   select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'funnel_campaigns'
--    and column_name = 'send_mode';                                                                    -- 0
--   select id, name, live_enabled from public.funnel_campaigns where live_enabled;   -- the campaigns that will start waiting on a person
--
-- READ-BACK (after the apply, on each project):
--   select version, name from supabase_migrations.schema_migrations where name = 'hub_262_funnel_send_mode';   -- 1 row
--   select column_name, is_nullable, data_type, column_default from information_schema.columns
--    where table_schema = 'public' and table_name = 'funnel_campaigns' and column_name = 'send_mode';
--     -- send_mode NO text 'review'::text
--   select send_mode, count(*) from public.funnel_campaigns group by 1;                    -- every row 'review'
--   select conname, pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.hub_drafts'::regclass
--    and conname in ('hub_drafts_kind_check', 'hub_drafts_source_table_check', 'hub_drafts_campaign_step_shape', 'hub_drafts_pointer')
--    order by conname;                                                                    -- 4 rows, as written below
--   select count(*) from public.hub_drafts where kind = 'campaign_step';                  -- 0
--
-- ROLLBACK (revert the code first, so nothing writes a campaign_step draft; then this. A step still held stays held:
-- its enrollment keeps next_step_at null and nothing sends it. The commented release line hands such steps back to the
-- engine, which under the old code SENDS them with no review; run it only on a go):
--   begin;
--   -- see what is held first:
--   --   select d.id, d.channel, d.draft_shape->>'sequence_enrollment_id' from public.hub_drafts d
--   --    where d.kind = 'campaign_step' and d.status = 'pending';
--   -- optional, only on a go (the old engine sends these without review):
--   --   update public.sequence_enrollments e set next_step_at = now()
--   --     from public.hub_drafts d
--   --    where d.kind = 'campaign_step' and d.status = 'pending' and e.status = 'active' and e.next_step_at is null
--   --      and e.id::text = d.draft_shape->>'sequence_enrollment_id';
--   delete from public.hub_drafts where kind = 'campaign_step';
--   alter table public.hub_drafts drop constraint hub_drafts_pointer;
--   alter table public.hub_drafts add constraint hub_drafts_pointer
--     check (kind = 'followup' or (status in ('drafted', 'approved', 'edited', 'sent')) = (gmail_draft_id is not null) or status = 'rejected');
--   alter table public.hub_drafts drop constraint if exists hub_drafts_campaign_step_shape;
--   alter table public.hub_drafts drop constraint hub_drafts_source_table_check;
--   alter table public.hub_drafts add constraint hub_drafts_source_table_check
--     check (source_table in ('hub_mail_messages', 'hub_touchpoint_situations'));
--   alter table public.hub_drafts drop constraint hub_drafts_kind_check;
--   alter table public.hub_drafts add constraint hub_drafts_kind_check check (kind in ('support', 'followup'));
--   alter table public.funnel_campaigns drop column if exists send_mode;
--   delete from supabase_migrations.schema_migrations where name = 'hub_262_funnel_send_mode';
--   commit;
--   NOTIFY pgrst, 'reload schema';
--   (A held step's message_sends row stays as it is: status skipped, skip_reason held_for_review. Nothing was sent.)

begin;

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.hub_drafts'::regclass and conname = 'hub_drafts_kind_check') then
    raise exception 'hub_262: hub_drafts_kind_check is not there; stop and read the hub_drafts checks first';
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.hub_drafts'::regclass and conname = 'hub_drafts_source_table_check') then
    raise exception 'hub_262: hub_drafts_source_table_check is not there; stop and read the hub_drafts checks first';
  end if;
  if exists (select 1 from public.hub_drafts where kind not in ('support', 'followup')) then
    raise exception 'hub_262: hub_drafts already holds a kind other than support or followup; stop and read it first';
  end if;
end $$;

-- 1. the per-campaign mode
alter table public.funnel_campaigns
  add column send_mode text not null default 'review' constraint funnel_campaigns_send_mode_check check (send_mode in ('review', 'auto'));

comment on column public.funnel_campaigns.send_mode is
  'hub-ops 005 Part B: review (default) holds each live step as a hub_drafts campaign_step row until a person sends it or marks it not needed; auto sends. live_enabled stays the on/off switch.';

-- 2. and 3. the held step is a hub_drafts kind, sourced from its message_sends row
alter table public.hub_drafts drop constraint hub_drafts_kind_check;
alter table public.hub_drafts add constraint hub_drafts_kind_check check (kind in ('support', 'followup', 'campaign_step'));

alter table public.hub_drafts drop constraint hub_drafts_source_table_check;
alter table public.hub_drafts add constraint hub_drafts_source_table_check
  check (source_table in ('hub_mail_messages', 'hub_touchpoint_situations', 'message_sends'));

-- 4. a held step: one message_sends row, a channel, never a mailbox or a Gmail draft; sent has a time
alter table public.hub_drafts add constraint hub_drafts_campaign_step_shape
  check (kind <> 'campaign_step' or (
    source_table = 'message_sends'
    and channel is not null
    and connection_id is null
    and gmail_thread_id is null
    and gmail_draft_id is null
    and gmail_draft_message_id is null
    and status in ('pending', 'sent', 'skipped', 'rejected')
    and (status <> 'sent' or sent_at is not null)
  ));

-- 5. the Gmail draft pointer rule, for support drafts only (campaign_step joins followup)
alter table public.hub_drafts drop constraint hub_drafts_pointer;
alter table public.hub_drafts add constraint hub_drafts_pointer
  check (kind in ('followup', 'campaign_step') or (status in ('drafted', 'approved', 'edited', 'sent')) = (gmail_draft_id is not null) or status = 'rejected');

commit;
