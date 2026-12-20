-- hub_271: campaigns as records (hub-analytics inbox 016, Cameron's request, Dec 18 2026).
-- APPLIED 2026-12-19 by the Hub chat: nonprod cpasntagxhxitavivwlb ledger 20261219161800, production
-- htfrfaxlcuyawtlztxxm ledger 20261219161825 (hub_271_campaign_records), notify pgrst on both. Cameron's go (voice,
-- Dec 19 about 11:17 AM ET): "Yes, and all going forward, we are going to need to do that as well for any new
-- workshop. That we are doing."
--
-- WHAT IT DOES
--   1. Creates public.hub_campaigns: one row per campaign (a webinar today). Each row names the campaign's own
--      org_settings key (settings_key), so hub_cyy stays Dec 15's and Dec 29 gets its own key. Routing facts
--      (Zoom meeting id, Meta form ids, Klaviyo list or source, start_at) stay in that settings key, read by the
--      intake paths through one resolver; the table holds what the dashboards need: label, kind, pipeline, ad
--      window, event time, status, show-rate target, and the frozen scorecard.
--   2. Seeds ONE row for the Neuro Progeny org: cyy_dec15, the same values as the WEBINARS entry in
--      src/lib/ads/roi.ts today (label 'Choose Your Year, Dec 15', pipeline 'pipeline-cyy-dec15', settings 'hub_cyy',
--      show-rate target 0.4). Nothing else is written. hub_cyy is read, never changed.
--
-- WHAT IT DOES NOT DO
--   - It does not mark Dec 15 completed, freeze a snapshot or create Dec 29. Those are separate data steps
--     (the new campaign form after merge, or SQL the Hub chat applies on its own go).
--   - It changes no existing table, row or setting. Additive.
--
-- DEC 15 SPEND PARITY: ad_start is NULL for cyy_dec15, meaning no start boundary, exactly today's rule
--   (all Meta spend up to the event's New York date). ad_end is NULL, meaning the event's New York date.
--   So Dec 15's spend figure does not move. A campaign set up through the form must carry an ad_start, or it would
--   count every earlier campaign's spend.
--
-- EVENT TIME: copied from hub_cyy.start_at when that setting exists in this database (production holds
--   2026-12-15T12:00:00-05:00), else the production value. The setting stays the source the intake paths read;
--   the form writes both for a new campaign. If they ever differ, the Ads page reads the setting (as today).
--
-- STATUS: planned, active or completed. Completing a campaign freezes snapshot (jsonb, the scorecard entry as the
--   Ads page builds it) and frozen_at in the same write; a completed row with no snapshot is shown live and
--   flagged "not frozen". The database keeps snapshot and frozen_at together (both set or both null) but does not
--   require a snapshot for status completed, so a hand-written SQL step can still mark a status.
--
-- ACCESS: RLS on. Staff of the row's org (team_profiles active, role super_admin, admin or team_member) may
--   SELECT, exactly the ad_spend_daily policy. No insert, update or delete policy: only the service role (the
--   routes) writes. The Ads page is superadmin only; the campaign form route checks that itself.
--
-- FALLBACK (code, not SQL): while this table is missing, or has no row for a sign-up, every intake path behaves as
--   today (hub_cyy, the cyy_dec15 entry). A merge before the apply drops no sign-up.
begin;

create table if not exists public.hub_campaigns (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references public.organizations(id) on delete cascade,
  key              text not null check (key ~ '^[a-z0-9][a-z0-9_]{1,62}$'),
  label            text not null check (btrim(label) <> ''),
  kind             text not null default 'webinar' check (kind in ('webinar')),
  pipeline_key     text not null check (btrim(pipeline_key) <> ''),
  settings_key     text not null check (settings_key ~ '^hub_[a-z0-9_]{1,60}$'),
  ad_start         date,
  ad_end           date,
  event_at         timestamptz,
  status           text not null default 'planned' check (status in ('planned', 'active', 'completed')),
  show_rate_target numeric not null default 0.4 check (show_rate_target >= 0 and show_rate_target <= 1),
  snapshot         jsonb check (snapshot is null or jsonb_typeof(snapshot) = 'object'),
  frozen_at        timestamptz,
  completed_at     timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint hub_campaigns_key_once unique (org_id, key),
  constraint hub_campaigns_settings_once unique (org_id, settings_key),
  constraint hub_campaigns_window_order check (ad_start is null or ad_end is null or ad_start <= ad_end),
  constraint hub_campaigns_freeze_pair check ((snapshot is null) = (frozen_at is null))
);

create index if not exists hub_campaigns_org_status_event on public.hub_campaigns (org_id, status, event_at);

alter table public.hub_campaigns enable row level security;
revoke all on public.hub_campaigns from public, anon, authenticated;
grant select on public.hub_campaigns to authenticated;
grant all on public.hub_campaigns to service_role;

drop policy if exists hub_campaigns_staff_select on public.hub_campaigns;
create policy hub_campaigns_staff_select on public.hub_campaigns
  for select to authenticated
  using (exists (
    select 1 from public.team_profiles tp
     where tp.org_id = hub_campaigns.org_id
       and tp.user_id = auth.uid()
       and tp.status = 'active'
       and tp.role in ('super_admin', 'admin', 'team_member')
  ));

comment on table public.hub_campaigns is
  'One row per campaign (a webinar today). Settings key, pipeline, ad window, event time, status, show-rate target and the frozen scorecard. Staff of the org read; service role writes. Routing facts stay in the campaign''s own org_settings key.';
comment on column public.hub_campaigns.ad_start is 'First day of the campaign''s ad spend window (New York date). NULL: no start boundary (cyy_dec15, today''s rule).';
comment on column public.hub_campaigns.ad_end is 'Last day of the ad spend window. NULL: the event''s New York date.';
comment on column public.hub_campaigns.snapshot is 'The scorecard entry frozen when the campaign was marked completed. Later data changes do not move it.';

-- Seed: the one campaign that exists today. Runs only when the Neuro Progeny org row exists.
insert into public.hub_campaigns (org_id, key, label, kind, pipeline_key, settings_key, event_at, status, show_rate_target)
select o.id, 'cyy_dec15', 'Choose Your Year, Dec 15', 'webinar', 'pipeline-cyy-dec15', 'hub_cyy',
       coalesce(
         (select nullif(s.setting_value->>'start_at', '')::timestamptz from public.org_settings s
           where s.org_id = o.id and s.setting_key = 'hub_cyy'),
         timestamptz '2026-12-15 12:00:00-05'),
       'active', 0.4
  from public.organizations o
 where o.id = '00000000-0000-0000-0000-000000000001'
on conflict (org_id, key) do nothing;

commit;

notify pgrst, 'reload schema';

-- Read-back after each apply (nonprod, then production). Expect: 1 table with RLS on, 1 policy, 1 row.
-- select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
--  where n.nspname = 'public' and c.relname = 'hub_campaigns';                                        -- relrowsecurity = true
-- select policyname, cmd, roles from pg_policies where schemaname = 'public' and tablename = 'hub_campaigns';  -- 1 row, select
-- select column_name, data_type, is_nullable from information_schema.columns
--  where table_schema = 'public' and table_name = 'hub_campaigns' order by ordinal_position;          -- 17 columns
-- select key, label, kind, pipeline_key, settings_key, ad_start, ad_end, event_at, status, show_rate_target, frozen_at
--   from public.hub_campaigns;                -- one row: cyy_dec15 ... event_at 2026-12-15 12:00-05 on production
-- select version, name from supabase_migrations.schema_migrations where name like '%campaign_records%';     -- the ledger row
-- select setting_value->>'start_at' as hub_cyy_start_at from public.org_settings
--  where org_id = '00000000-0000-0000-0000-000000000001' and setting_key = 'hub_cyy';                 -- must equal event_at; unchanged by this migration
