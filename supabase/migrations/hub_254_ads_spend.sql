-- hub_254_ads_spend.sql
--
-- STATUS: PROPOSED 2026-12-01 by the Hub Analytics Code session (branch feat/ads-analytics). APPLIED on nonprod
-- (cpasntagxhxitavivwlb) Dec 2 2026 12:30 PM CST and on production (htfrfaxlcuyawtlztxxm) Dec 3 2026, each by the
-- coordinator on Shane's go, followed by NOTIFY pgrst and the read-back below, read back clean.
-- PRODUCTION NOTE (hub-analytics-chat-inbox 004): on production the line "drop policy if exists
-- ad_spend_daily_staff_select" was omitted. The policy did not exist there before the apply, so the line was a no-op
-- and the policy created is identical to nonprod's.
-- ADDITIONS: every item marked ADDITION below was accepted by the coordinator on Dec 2 2026.
-- Hub band. hub_252 (Hub Ingest) and hub_253 (Hub Campaigns) are reserved by other sessions; this is 254.
-- Ledger name: hub_254_ads_spend.
-- Rollback: supabase/rollbacks/hub_254_ads_spend.rollback.sql (kept outside migrations/ so guard G5 does not count
-- 254 twice).
--
-- INDEPENDENT: references nothing from hub_252 or hub_253 (no contact_attribution, no ad_events, no hub_cyy), so it
-- applies cleanly whatever the state of those two. Uses nothing that needs Postgres 15 or later.
--
-- PURPOSE: Choose Your Year (free live session on Zoom, Tue Dec 15 2026, 12:00 PM ET), Ads dashboard.
--   1. public.ad_spend_daily: one row per ad per day, imported from the Meta Marketing API by the daily spend import
--      (service role). Unique on (org_id, platform, date, ad_id), which contains the Build Plan rule (date, ad_id):
--      a re-import of a day replaces that day and never doubles it.
--   2. org_settings key hub_ads in the Neuro Progeny org: dataset id, attribution window, delivery costs, cohort size,
--      program prices, the complaint alert threshold and the campaign include list.
--
-- DELIVERY COST RULE (hub_ads): Phase 1 delivery cost is per enrollment (phase1_cost, 550 dollars for each person who
-- enrolls). Phase 2 and Phase 3 are fixed per cohort (phase2_cohort_cost 1250, phase3_cohort_cost 3000) and are
-- divided by cohort_size (5) to get a per-person cost (250 and 600).
--
-- NOT SEEDED: the Build Plan keys pixel_id, ad_account_id, program_price, delivery_cost_per_enrollment and
-- live_show_platform are replaced by the keys below. The ad account comes from the env variable META_AD_ACCOUNT_ID.
-- dataset_id is not a secret; a person fills it in.
--
-- ADDITIONS: every item marked ADDITION below was added by the Hub Analytics chat beyond the routing file. The go can
-- accept or strike each one; striking one is deleting its line (and its comment line).
--
-- ACCESS: RLS on. Staff of the row's org (team_profiles active, role super_admin, admin or team_member) may SELECT,
-- exactly the hub_contact_resolutions (hub_250) policy. No insert, update or delete policy: only the service role (the
-- spend import cron route) writes.
--
-- IDEMPOTENT: create table if not exists, create index if not exists, the policy is dropped if present and created
-- again, comments and grants restate, and hub_ads is inserted with on conflict do nothing, so a second run changes
-- nothing and never overwrites values a person has set.
--
-- ORG: Neuro Progeny is 00000000-0000-0000-0000-000000000001 on both projects (src/lib/health/run.ts NP_ORG,
-- supabase/nonprod/seed_2026-11-17_staff.sql). The block checks the row's name before it writes anything.
--
-- READ-BACK (after NOTIFY pgrst, 'reload schema'):
--   select name, version from supabase_migrations.schema_migrations where name = 'hub_254_ads_spend';         -- 1 row
--   select relrowsecurity from pg_class where oid = 'public.ad_spend_daily'::regclass;                        -- true
--   select policyname, cmd, roles from pg_policies where tablename = 'ad_spend_daily';                        -- 1 row, SELECT, {authenticated}
--   select indexname from pg_indexes where tablename = 'ad_spend_daily' order by 1;
--     -- ad_spend_daily_org_campaign_date, ad_spend_daily_org_date, ad_spend_daily_pkey, ad_spend_daily_once
--   select grantee, string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants
--    where table_name = 'ad_spend_daily' and grantee in ('anon', 'authenticated', 'service_role') group by 1;
--     -- authenticated SELECT only; service_role all; anon none
--   select column_name, data_type, is_nullable, column_default from information_schema.columns
--    where table_schema = 'public' and table_name = 'ad_spend_daily' order by ordinal_position;               -- 19 columns
--   select count(*) from public.ad_spend_daily;                                                               -- 0
--   select setting_value from public.org_settings
--    where org_id = '00000000-0000-0000-0000-000000000001' and setting_key = 'hub_ads';                       -- the 9 keys

begin;

-- 1. ad_spend_daily ---------------------------------------------------------------------------------------------------
create table if not exists public.ad_spend_daily (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references public.organizations(id) on delete cascade,
  date            date not null,
  platform        text not null default 'meta' check (btrim(platform) <> ''),
  campaign_id     text,
  campaign_name   text,
  adset_id        text,
  adset_name      text,
  ad_id           text not null check (btrim(ad_id) <> ''),
  ad_name         text,
  spend           numeric not null default 0 check (spend >= 0),
  impressions     bigint not null default 0 check (impressions >= 0),
  clicks          bigint not null default 0 check (clicks >= 0),
  leads_reported  bigint not null default 0 check (leads_reported >= 0),
  -- ADDITION: link clicks, so the scorecard CTR is comparable with the Meta Ads Review baseline (link CTR)
  link_clicks     bigint check (link_clicks is null or link_clicks >= 0),
  -- ADDITION: daily reach, for frequency in the fatigue flag (does not add up across days)
  reach           bigint check (reach is null or reach >= 0),
  -- ADDITION: 3 second video plays, for hold rate in the early read
  video_3s_plays  bigint check (video_3s_plays is null or video_3s_plays >= 0),
  -- ADDITION: the insights row as Meta returned it
  raw             jsonb not null default '{}'::jsonb check (jsonb_typeof(raw) = 'object'),
  -- ADDITION: when the import last wrote this row
  imported_at     timestamptz not null default now(),
  constraint ad_spend_daily_once unique (org_id, platform, date, ad_id)
);

create index if not exists ad_spend_daily_org_date on public.ad_spend_daily (org_id, date);
create index if not exists ad_spend_daily_org_campaign_date on public.ad_spend_daily (org_id, campaign_id, date);

alter table public.ad_spend_daily enable row level security;
revoke all on public.ad_spend_daily from public, anon, authenticated;
grant select on public.ad_spend_daily to authenticated;
grant all on public.ad_spend_daily to service_role;

drop policy if exists ad_spend_daily_staff_select on public.ad_spend_daily;
create policy ad_spend_daily_staff_select on public.ad_spend_daily
  for select to authenticated
  using (exists (
    select 1 from public.team_profiles tp
     where tp.org_id = ad_spend_daily.org_id
       and tp.user_id = auth.uid()
       and tp.status = 'active'
       and tp.role in ('super_admin', 'admin', 'team_member')
  ));

comment on table public.ad_spend_daily is
  'Ad spend and delivery, one row per ad per day, imported from the Meta Marketing API (service role). A re-import of a day replaces that day (unique on org_id, platform, date, ad_id). Staff of the org read; service role writes.';
comment on column public.ad_spend_daily.date is
  'The day in the ad account''s reporting time zone, as Meta reports it (date_start of a daily insights row), not a UTC day.';
comment on column public.ad_spend_daily.platform is 'The ad platform. meta for every row today.';
comment on column public.ad_spend_daily.spend is 'Amount spent that day on this ad, in dollars (the ad account currency).';
comment on column public.ad_spend_daily.clicks is 'All clicks as Meta counts them (clicks). Link clicks are in link_clicks.';
comment on column public.ad_spend_daily.leads_reported is
  'Meta''s own lead count for the ad that day. Shown beside the Hub''s ad_events lead count for comparison; never used as the lead count.';
comment on column public.ad_spend_daily.link_clicks is
  'Link clicks (inline_link_clicks), so CTR matches the link CTR of the Meta Ads Review baseline. Null when Meta did not return it.';
comment on column public.ad_spend_daily.reach is
  'People reached that day. Daily reach does NOT add up across days (one person on two days counts in both); frequency over a range needs reach for that range from Meta, so the sum of this column is only an upper bound.';
comment on column public.ad_spend_daily.video_3s_plays is
  '3 second video plays (video_play_actions or the 3 second action), for hold rate. Null for a non-video ad or when Meta did not return it.';
comment on column public.ad_spend_daily.raw is 'The insights row as Meta returned it, so a metric needed later needs no migration.';
comment on column public.ad_spend_daily.imported_at is 'When the import last wrote this row.';

-- 2. hub_ads, in the Neuro Progeny org --------------------------------------------------------------------------------
do $seed$
declare
  c_org constant uuid := '00000000-0000-0000-0000-000000000001';
begin
  if not exists (select 1 from public.organizations o where o.id = c_org and o.name = 'Neuro Progeny') then
    raise exception 'hub_254: org % is not Neuro Progeny on this project', c_org;
  end if;

  insert into public.org_settings (org_id, setting_key, setting_value) values (c_org, 'hub_ads', jsonb_build_object(
    'dataset_id', '',
    'attribution_window_days', 30,
    'phase1_cost', 550,
    'phase2_cohort_cost', 1250,
    'phase3_cohort_cost', 3000,
    'cohort_size', 5,
    'program_prices', jsonb_build_object('phase1', 3297, 'series', 5747),
    -- ADDITION: complaint rate above which email health alerts (0.1 percent)
    'complaint_alert_rate', 0.001,
    -- ADDITION: campaign names to include; empty means every campaign in the ad account
    'campaign_name_include', '[]'::jsonb))
  on conflict (org_id, setting_key) do nothing;
end
$seed$;

commit;
