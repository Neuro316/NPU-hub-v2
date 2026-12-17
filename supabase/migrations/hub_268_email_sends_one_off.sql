-- hub_268_email_sends_one_off.sql
--
-- STATUS: APPLIED 2026-12-17 (hub-campaigns inbox 029), on Shane's go: nonprod (cpasntagxhxitavivwlb) version 20261217204353,
-- then production (htfrfaxlcuyawtlztxxm) version 20261217204402, each followed by NOTIFY pgrst and a read-back (campaign_id
-- nullable; send_kind not null default 'campaign'; subject and to_email nullable; email_sends_send_kind_check and
-- email_sends_kind_campaign_check present; only policy email_sends_via_campaign; 0 rows). Originally proposed in inbox 028.
-- Hub band (200+): hub_267 is PR 151's (docs only); hub_268 was free on every branch when this was written.
--
-- WHY: Compose Email sends but leaves no record. email_sends.campaign_id is NOT NULL with no default, and the route inserts a
-- row with no campaign, so the insert fails and the send has no subject, sent_at, message id or failed status. The table holds
-- 0 rows on production. Pipeline stage emails (src/app/api/crm/stage-emails/route.ts) have the same failing insert; see below.
--
-- WHAT CHANGES (email_sends only; no row is read or written):
--   1. campaign_id becomes nullable.
--   2. send_kind text not null default 'campaign', one of campaign | compose | stage. A row without a campaign must be a
--      one-off: check email_sends_kind_campaign_check says (send_kind <> 'campaign') or campaign_id is not null.
--   3. subject text and to_email text, both nullable: what was sent and to which address at the time (the contact's email can change).
-- UNCHANGED: the RLS policy email_sends_via_campaign (the browser still sees campaign rows only, so a one-off row is never
-- browser-visible; the service role writes it), grants, indexes, every existing column and constraint. Existing rows (none on
-- production) read send_kind 'campaign' and keep their campaign.
-- STAGE EMAILS: the stage-emails route inserts a row with no campaign and no send_kind, so after this file it still fails the
-- check (as it fails today on NOT NULL). That is deliberate: it stays unchanged, and giving it send_kind 'stage' is a follow-up
-- that touches a file two parity harnesses pin.
--
-- READ FIRST (select), both databases:
--   select column_name, is_nullable, column_default from information_schema.columns
--    where table_schema = 'public' and table_name = 'email_sends' order by ordinal_position;   -- campaign_id is_nullable NO
--   select count(*) from public.email_sends;                                                    -- 0 on production
--   select polname, polcmd from pg_policy where polrelid = 'public.email_sends'::regclass;      -- email_sends_via_campaign
-- The guard below refuses to run unless campaign_id is NOT NULL and none of the new columns exist.
--
-- READ-BACK after the apply:
--   select column_name, is_nullable, column_default from information_schema.columns
--    where table_schema = 'public' and table_name = 'email_sends' and column_name in ('campaign_id','send_kind','subject','to_email');
--        -- campaign_id YES; send_kind NO, default 'campaign'::text; subject YES; to_email YES
--   select conname from pg_constraint where conrelid = 'public.email_sends'::regclass and conname in
--     ('email_sends_send_kind_check','email_sends_kind_campaign_check');                         -- 2 rows
--   select polname from pg_policy where polrelid = 'public.email_sends'::regclass;               -- still email_sends_via_campaign
--   select count(*) from supabase_migrations.schema_migrations where name = 'hub_268_email_sends_one_off';  -- 1
--
-- ROLLBACK: supabase/rollbacks/hub_268_email_sends_one_off.rollback.sql

begin;

do $$
begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'email_sends'
                  and column_name = 'campaign_id' and is_nullable = 'NO') then
    raise exception 'hub_268: email_sends.campaign_id is not NOT NULL as expected';
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'email_sends'
              and column_name in ('send_kind','subject','to_email')) then
    raise exception 'hub_268: email_sends already has send_kind, subject or to_email';
  end if;
end $$;

alter table public.email_sends alter column campaign_id drop not null;
alter table public.email_sends add column send_kind text not null default 'campaign';
alter table public.email_sends add column subject text;
alter table public.email_sends add column to_email text;
alter table public.email_sends add constraint email_sends_send_kind_check
  check (send_kind in ('campaign','compose','stage'));
alter table public.email_sends add constraint email_sends_kind_campaign_check
  check (send_kind <> 'campaign' or campaign_id is not null);

commit;
