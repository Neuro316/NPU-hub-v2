-- hub_255_ads_ingest.sql
--
-- STATUS: APPLIED ON NONPROD (cpasntagxhxitavivwlb) Dec 3 2026 8:28 AM CST by the coordinator on Shane's go, read back clean.
-- APPLIED ON PRODUCTION (htfrfaxlcuyawtlztxxm) Dec 3 2026 11:15 AM CST by the coordinator on its own go, read back clean.
-- Proposed 2026-12-01, revision 2 2026-12-02, by the Hub Ingest Code session (branch feat/ads-ingest).
-- Hub band. First proposed as hub_252; renumbered to 255 on 2026-12-02 because main merged
-- hub_252_drafts_hold_until_approve, hub_253 is reserved for Campaigns and hub_254 (Analytics) is applied on nonprod.
-- Ledger name: hub_255_ads_ingest. The ledger row is written by apply_migration; this file inserts none.
-- Rollback: supabase/rollbacks/hub_255_ads_ingest.rollback.sql (kept outside migrations/ so guard G5 does not count
-- 255 twice).
--
-- PURPOSE: Choose Your Year (free live session on Zoom, Tue Dec 15 2026, 12:00 PM ET). The contract is
-- src/lib/ads/contract.ts.
--   1. public.contact_attribution: one row per contact, written once at first touch (first touch, 30 day window).
--   2. public.ad_events: lead, contacted, attended, booked, held, enrolled, not_now; one row per
--      (contact, event, external_id), with sent_to_meta_at for the Conversions API queue.
--   3. The pipeline "Choose Your Year Dec 15" (8 stages) in the Neuro Progeny org, added to org_settings.crm_pipelines
--      and mirrored into public.pipelines / pipeline_stages by public.sync_pipelines_from_settings, as hub_221 did.
--   4. org_settings key hub_cyy, seven keys: meeting_id, start_at, drawing_time, replay_url, giveaway_copy_enabled,
--      time_compression_minutes, call_assignee_email (empty; set after the apply to the address on Shane's
--      team_members row, resolved at run time, never hard-coded).
--
-- NOT SEEDED: tags. Tags are free text on contacts.tags (the lead devices and the Stripe tagger write them directly);
-- nothing has to exist in contact_tag_definitions before a tag is assigned. The Live Show Leads pipeline is not
-- seeded (replaced by this one for December).
--
-- ACCESS: RLS on both tables. Staff of the row's org (team_profiles active, role super_admin, admin or team_member)
-- may SELECT, exactly the hub_contact_resolutions policy. No insert, update or delete policy: only the service role
-- (the intake routes) writes.
--
-- ad_events UNIQUENESS: a unique INDEX on (contact_id, event, coalesce(external_id, '')), with a check that
-- external_id is never the empty string, so a null external_id is one value and cannot duplicate a row. Chosen over
-- UNIQUE NULLS NOT DISTINCT because that needs Postgres 15 and the repo does not state the major version of either
-- project; the expression index works on any version. Writers insert and treat 23505 as "already recorded" (PostgREST
-- upsert cannot name an expression index).
--
-- ORG: Neuro Progeny is 00000000-0000-0000-0000-000000000001, the id the code uses (src/lib/health/run.ts NP_ORG,
-- src/lib/accounting-auth.ts NP_ORG_ID) and the nonprod seed copies ("same id, name and slug as production",
-- supabase/nonprod/seed_2026-11-17_staff.sql). The block checks the row's name before it writes anything.
--
-- PIPELINE SAFETY: since hub_229 every crm_pipelines write runs sync_pipelines_from_settings, which archives any live
-- table pipeline the setting does not name (a CSV import's pipeline can exist in the tables only, see
-- src/lib/pipelines/board-list.ts). It does NOT touch the stages of such a pipeline: its only stage write outside the
-- upsert is hub_211:503-504, "update public.pipeline_stages ps set archived_at = now() where ps.pipeline_id = pid ...",
-- and pid is only ever a pipeline the setting names; for the others it runs hub_211:506-507, "update public.pipelines
-- pl set archived_at = now() where pl.org_id = p_org and pl.archived_at is null and not (pl.legacy_key = any(seen_p))",
-- which changes the pipeline row only. This file notes those pipelines first and un-archives them after the sync.
-- GUARD: before the crm_pipelines write it snapshots every other pipeline of the org (archived_at, name, position,
-- is_default, legacy_key) and every one of their stages (archived_at, name, position, legacy_key, color, closed
-- flags); after the sync and the restore it compares, and raises on any difference, so the transaction cannot commit
-- if anything that existed before it changed. Idempotent: a second run finds the pipeline and the key and adds
-- nothing.
--
-- READ-BACK (after NOTIFY pgrst, 'reload schema'):
--   select name, version from supabase_migrations.schema_migrations where name = 'hub_255_ads_ingest';      -- 1 row
--   select relname, relrowsecurity from pg_class where oid in ('public.contact_attribution'::regclass,
--     'public.ad_events'::regclass);                                                                        -- both true
--   select tablename, policyname, cmd from pg_policies where tablename in ('contact_attribution','ad_events'); -- 2 rows, SELECT
--   select indexname from pg_indexes where tablename in ('contact_attribution','ad_events') order by 1;
--   select p.name, s.position, s.name, s.legacy_key from public.pipelines p join public.pipeline_stages s on s.pipeline_id = p.id
--    where p.org_id = '00000000-0000-0000-0000-000000000001' and p.legacy_key = 'pipeline-cyy-dec15'
--      and s.archived_at is null order by s.position;                                                      -- 8 rows, in order
--   select count(*) from public.pipelines where org_id = '00000000-0000-0000-0000-000000000001' and archived_at is null;
--     -- one more than before the apply
--   select setting_value from public.org_settings
--    where org_id = '00000000-0000-0000-0000-000000000001' and setting_key = 'hub_cyy';                    -- the 7 keys

begin;

-- ─── 1. contact_attribution ──────────────────────────────────────────────────────────────────────────────────────
create table public.contact_attribution (
  contact_id          uuid primary key references public.contacts(id) on delete cascade,
  org_id              uuid not null references public.organizations(id) on delete cascade,
  source              text not null check (source ~ '^[a-z][a-z0-9_]{0,39}$'),
  platform            text check (platform in ('fb', 'ig')),
  campaign_id         text,
  campaign_name       text,
  adset_id            text,
  adset_name          text,
  ad_id               text,
  ad_name             text,
  form_id             text,
  lead_id             text,
  utm_source          text,
  utm_medium          text,
  utm_campaign        text,
  utm_content         text,
  utm_term            text,
  q1                  text,
  q2                  text,
  qualifiers          jsonb not null default '{}'::jsonb check (jsonb_typeof(qualifiers) = 'object'),
  booking_answers     jsonb check (booking_answers is null or jsonb_typeof(booking_answers) = 'object'),
  zoom_registrant_id  text,
  zoom_join_url       text,
  first_touch_at      timestamptz not null default now(),
  landed_via          text,
  created_at          timestamptz not null default now(),
  constraint contact_attribution_platform_meta_only check (platform is null or source = 'meta_lead_form')
);

create index contact_attribution_org_first_touch on public.contact_attribution (org_id, first_touch_at desc);
create index contact_attribution_campaign on public.contact_attribution (org_id, campaign_id) where campaign_id is not null;
create unique index contact_attribution_lead_id on public.contact_attribution (org_id, lead_id) where lead_id is not null;

alter table public.contact_attribution enable row level security;
revoke all on public.contact_attribution from public, anon, authenticated;
grant select on public.contact_attribution to authenticated;
grant all on public.contact_attribution to service_role;

create policy contact_attribution_staff_select on public.contact_attribution
  for select to authenticated
  using (exists (
    select 1 from public.team_profiles tp
     where tp.org_id = contact_attribution.org_id
       and tp.user_id = auth.uid()
       and tp.status = 'active'
       and tp.role in ('super_admin', 'admin', 'team_member')
  ));

comment on table public.contact_attribution is
  'First-touch attribution, one row per contact, written once (src/lib/ads/contract.ts). q1, q2 and qualifiers never leave the Hub toward Meta. Staff of the org read; service role writes.';
comment on column public.contact_attribution.source is 'Where the lead came from: meta_lead_form, zoom_direct, live_page, university, participant_import, klaviyo_cyy.';
comment on column public.contact_attribution.platform is 'fb or ig for a Meta lead; null for every other source.';
comment on column public.contact_attribution.lead_id is 'The Meta lead id (leadgen_id).';
comment on column public.contact_attribution.q1 is 'Qualifier answer 1. Never sent to Meta (no custom audience, no Conversions API parameter).';
comment on column public.contact_attribution.q2 is 'Qualifier answer 2. Never sent to Meta (no custom audience, no Conversions API parameter).';
comment on column public.contact_attribution.qualifiers is 'The qualifier answers as an object ({q1, q2}). Never sent to Meta.';
comment on column public.contact_attribution.first_touch_at is 'When the first touch happened. A later duplicate never overwrites this row.';
comment on column public.contact_attribution.landed_via is 'Free text: the page or path the lead landed through, when known.';

-- ─── 2. ad_events ────────────────────────────────────────────────────────────────────────────────────────────────
create table public.ad_events (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references public.organizations(id) on delete cascade,
  contact_id       uuid not null references public.contacts(id) on delete cascade,
  event            text not null check (event in ('lead', 'contacted', 'attended', 'booked', 'held', 'enrolled', 'not_now')),
  at               timestamptz not null default now(),
  value            numeric check (value is null or value >= 0),
  source           text not null check (btrim(source) <> ''),
  external_id      text check (external_id is null or btrim(external_id) <> ''),
  sent_to_meta_at  timestamptz,
  metadata         jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at       timestamptz not null default now()
);

-- one row per (contact, event, external_id); a null external_id is one value (see the header)
create unique index ad_events_once on public.ad_events (contact_id, event, coalesce(external_id, ''));
create index ad_events_org_event_at on public.ad_events (org_id, event, at desc);
create index ad_events_contact on public.ad_events (contact_id, at desc);
create index ad_events_meta_queue on public.ad_events (org_id, at) where sent_to_meta_at is null;

alter table public.ad_events enable row level security;
revoke all on public.ad_events from public, anon, authenticated;
grant select on public.ad_events to authenticated;
grant all on public.ad_events to service_role;

create policy ad_events_staff_select on public.ad_events
  for select to authenticated
  using (exists (
    select 1 from public.team_profiles tp
     where tp.org_id = ad_events.org_id
       and tp.user_id = auth.uid()
       and tp.status = 'active'
       and tp.role in ('super_admin', 'admin', 'team_member')
  ));

comment on table public.ad_events is
  'Campaign funnel events per contact (src/lib/ads/contract.ts). One row per (contact, event, external_id). Staff of the org read; service role writes.';
comment on column public.ad_events.event is 'lead, contacted, attended, booked, held, enrolled or not_now.';
comment on column public.ad_events.value is 'Money value in dollars, set on enrolled.';
comment on column public.ad_events.external_id is 'The source''s id (Meta lead id, University booking id, Zoom registrant id). Never the empty string.';
comment on column public.ad_events.sent_to_meta_at is 'When the event went to the Conversions API; null while queued or never to be sent.';
comment on column public.ad_events.metadata is 'attended: {minutes, stayed_to_end}. booked: {scheduled_for, rescheduled_to, reschedules, no_show}. Never q1, q2 or qualifiers.';

-- ─── 3 and 4. Pipeline and hub_cyy, in the Neuro Progeny org ──────────────────────────────────────────────────────
do $seed$
declare
  c_org     constant uuid := '00000000-0000-0000-0000-000000000001';
  c_pipe    constant text := 'pipeline-cyy-dec15';
  c_name    constant text := 'Choose Your Year Dec 15';
  v_cfg     jsonb;
  v_pipes   jsonb;
  v_orphans uuid[];
  v_stages  int;
  v_p_before jsonb; v_s_before jsonb; v_p_after jsonb; v_s_after jsonb;
begin
  if not exists (select 1 from public.organizations o where o.id = c_org and o.name = 'Neuro Progeny') then
    raise exception 'hub_255: org % is not Neuro Progeny on this project', c_org;
  end if;

  select s.setting_value into v_cfg from public.org_settings s
   where s.org_id = c_org and s.setting_key = 'crm_pipelines' for update;
  if v_cfg is null or jsonb_typeof(v_cfg -> 'pipelines') is distinct from 'array' then
    raise exception 'hub_255: Neuro Progeny has no crm_pipelines setting';
  end if;
  v_pipes := v_cfg -> 'pipelines';

  -- GUARD, before: every other pipeline of the org and every one of their stages
  select coalesce(jsonb_agg(jsonb_build_object('id', pl.id, 'legacy_key', pl.legacy_key, 'name', pl.name,
           'position', pl.position, 'is_default', pl.is_default, 'archived_at', pl.archived_at) order by pl.id), '[]'::jsonb)
    into v_p_before from public.pipelines pl where pl.org_id = c_org and pl.legacy_key <> c_pipe;
  select coalesce(jsonb_agg(jsonb_build_object('id', st.id, 'pipeline_id', st.pipeline_id, 'legacy_key', st.legacy_key,
           'name', st.name, 'position', st.position, 'color', st.color, 'is_closed_won', st.is_closed_won,
           'is_closed_lost', st.is_closed_lost, 'archived_at', st.archived_at) order by st.id), '[]'::jsonb)
    into v_s_before from public.pipeline_stages st join public.pipelines pl on pl.id = st.pipeline_id
   where pl.org_id = c_org and pl.legacy_key <> c_pipe;

  if exists (select 1 from jsonb_array_elements(v_pipes) p where p ->> 'id' = c_pipe) then
    raise notice 'hub_255: pipeline % already in crm_pipelines, not added again', c_pipe;
  else
    if exists (select 1 from jsonb_array_elements(v_pipes) p where lower(btrim(p ->> 'name')) = lower(c_name)) then
      raise exception 'hub_255: a pipeline named "%" already exists under another id', c_name;
    end if;

    -- live table pipelines the setting does not name: the sync would archive them, so they are restored below
    select coalesce(array_agg(pl.id), '{}') into v_orphans from public.pipelines pl
     where pl.org_id = c_org and pl.archived_at is null
       and not exists (select 1 from jsonb_array_elements(v_pipes) p where p ->> 'id' = pl.legacy_key);

    v_pipes := v_pipes || jsonb_build_array(jsonb_build_object(
      'id', c_pipe, 'name', c_name, 'is_default', false,
      'stages', jsonb_build_array(
        jsonb_build_object('id', 'stage-cyy-registered',       'name', 'Registered',       'position', 0, 'color', '#94a3b8', 'is_closed_won', false, 'is_closed_lost', false),
        jsonb_build_object('id', 'stage-cyy-contacted',        'name', 'Contacted',        'position', 1, 'color', '#60a5fa', 'is_closed_won', false, 'is_closed_lost', false),
        jsonb_build_object('id', 'stage-cyy-attended',         'name', 'Attended',         'position', 2, 'color', '#228DC4', 'is_closed_won', false, 'is_closed_lost', false),
        jsonb_build_object('id', 'stage-cyy-stayed-to-end',    'name', 'Stayed to End',    'position', 3, 'color', '#0ea5e9', 'is_closed_won', false, 'is_closed_lost', false),
        jsonb_build_object('id', 'stage-cyy-discovery-booked', 'name', 'Discovery Booked', 'position', 4, 'color', '#a78bfa', 'is_closed_won', false, 'is_closed_lost', false),
        jsonb_build_object('id', 'stage-cyy-discovery-held',   'name', 'Discovery Held',   'position', 5, 'color', '#8b5cf6', 'is_closed_won', false, 'is_closed_lost', false),
        jsonb_build_object('id', 'stage-cyy-enrolled',         'name', 'Enrolled',         'position', 6, 'color', '#22c55e', 'is_closed_won', true,  'is_closed_lost', false),
        jsonb_build_object('id', 'stage-cyy-not-now',          'name', 'Not Now',          'position', 7, 'color', '#F87171', 'is_closed_won', false, 'is_closed_lost', true)
      )));

    -- fires hub_org_settings_pipeline_sync (which swallows errors into a warning)
    update public.org_settings set setting_value = jsonb_set(v_cfg, '{pipelines}', v_pipes)
     where org_id = c_org and setting_key = 'crm_pipelines';
    -- the same sync, called directly so that an error stops the migration
    perform public.sync_pipelines_from_settings(c_org);

    update public.pipelines set archived_at = null where id = any(v_orphans) and archived_at is not null;
  end if;

  -- GUARD, after: nothing that existed before may differ
  select coalesce(jsonb_agg(jsonb_build_object('id', pl.id, 'legacy_key', pl.legacy_key, 'name', pl.name,
           'position', pl.position, 'is_default', pl.is_default, 'archived_at', pl.archived_at) order by pl.id), '[]'::jsonb)
    into v_p_after from public.pipelines pl where pl.org_id = c_org and pl.legacy_key <> c_pipe;
  select coalesce(jsonb_agg(jsonb_build_object('id', st.id, 'pipeline_id', st.pipeline_id, 'legacy_key', st.legacy_key,
           'name', st.name, 'position', st.position, 'color', st.color, 'is_closed_won', st.is_closed_won,
           'is_closed_lost', st.is_closed_lost, 'archived_at', st.archived_at) order by st.id), '[]'::jsonb)
    into v_s_after from public.pipeline_stages st join public.pipelines pl on pl.id = st.pipeline_id
   where pl.org_id = c_org and pl.legacy_key <> c_pipe;
  if v_p_after is distinct from v_p_before then
    raise exception 'hub_255: an existing pipeline changed; nothing was committed';
  end if;
  if v_s_after is distinct from v_s_before then
    raise exception 'hub_255: an existing pipeline stage changed; nothing was committed';
  end if;

  select count(*) into v_stages from public.pipeline_stages s join public.pipelines p on p.id = s.pipeline_id
   where p.org_id = c_org and p.legacy_key = c_pipe and p.archived_at is null and s.archived_at is null;
  if v_stages <> 8 then
    raise exception 'hub_255: expected 8 live stages for %, found %', c_pipe, v_stages;
  end if;

  insert into public.org_settings (org_id, setting_key, setting_value) values (c_org, 'hub_cyy', jsonb_build_object(
    'meeting_id', '82760910631',
    'start_at', '2026-12-15T12:00:00-05:00',
    'drawing_time', '2026-12-15T12:50:00-05:00',
    'replay_url', '',
    'giveaway_copy_enabled', false,
    'time_compression_minutes', 'null'::jsonb,
    'call_assignee_email', ''))
  on conflict (org_id, setting_key) do nothing;
end
$seed$;

commit;
