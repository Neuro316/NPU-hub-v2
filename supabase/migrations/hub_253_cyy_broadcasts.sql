-- hub_253_cyy_broadcasts.sql
--
-- STATUS: revision 2, APPLIED on nonprod (cpasntagxhxitavivwlb) 2026-12-03 9:31 AM CST on Shane's go, read back clean.
-- NOT APPLIED on production. Revision 1 (2026-12-01) was never applied.
-- Applied by the Hub chat (coordinator): nonprod (cpasntagxhxitavivwlb) first, then production (htfrfaxlcuyawtlztxxm)
-- on its own go, each followed by NOTIFY pgrst, 'reload schema'; and the read-back below.
-- Rollback: supabase/rollbacks/hub_253_cyy_broadcasts.rollback.sql (run as one transaction).
--
-- Hub band (200+). On feat/ads-campaigns the files stop at hub_251; hub_252 is taken by Hub Ingest (feat/ads-ingest).
--
-- WHAT IT DOES
--   1. public.hub_broadcasts and public.hub_broadcast_sends, RLS on, policies mirroring public.funnel_campaigns
--      (hub_211: staff SELECT in their own orgs through public.hub_team_org_ids(); no browser writes; service role
--      writes). The mirror source policy is checked before anything is created.
--      A broadcast is backed by a one-step funnel_campaigns row (campaign_id), so gate_check, claim_send, send_log
--      and the per-campaign live switch (live_enabled) serve it unchanged. Its audience is snapshotted into
--      hub_broadcast_sends once, then released in batches (batch_number; 0 is the dry run) and paused on complaints.
--   2. Seven additive columns on public.sequence_steps, all defaulted or nullable, so every existing step keeps
--      exactly its current meaning:
--        cap_exempt             boolean, default false (ruling 11 exemption; read by the gate only after the gate
--                               change named in the report, which is outside this migration)
--        step_key               a stable key per step (C1, R5, ...), unique within a sequence when set
--        timing                 'delay' (default, today's behaviour: delay_minutes after the previous step),
--                               'at_registration', 'anchor_offset' or 'repeat_after'
--        anchor_setting         the org_settings key whose start_at is the anchor (here 'hub_cyy'); read at run time
--        anchor_offset_minutes  minutes from that start_at, negative before it
--        step_rules             jsonb: audience and branch rules for the step, read by the round 2 runner
--        is_active              boolean, default true
--      src/lib/marketing/engine.ts reads none of these. It also never reaches the campaign below (point 3).
--   3. The Choose Your Year campaign, SEEDED INACTIVE: one funnel_campaigns row (draft, live_enabled false), one
--      sequences row (is_active false) and 16 sequence_steps rows, every one is_active false, keyed by name
--      'Choose Your Year Dec 15' and the description tag [hub_253]. Dec 15 2026 is sent by Klaviyo (Cameron, Dec 2:
--      "Klaviyo for everything"); the Hub sends nothing for this event. The rows are kept for the next event, and
--      goal.live_show carries hub_sends false and sent_by 'klaviyo'.
--      funnel_campaigns.sequence_id is deliberately left NULL: enroll() then creates no sequence enrollment, so the
--      generic engine (which times steps by delay_minutes) can never run these steps. The round 2 runner links them.
--      No date and no clock time is stored: every timed step is an offset from org_settings hub_cyy.start_at.
--   4. The marketing cap for the Neuro Progeny org: org_settings hub_send_policy cap_count 3 -> 2 (cap_days stays 7).
--      Ruling 11, Cameron, Nov 30 2026: "yes, if that's going to be best practice." The value found is saved in
--      org_settings 'hub_253_rollback' so the rollback restores it exactly.
--
-- WHAT IT DOES NOT DO
--   - It does not create, alter, seed or read org_settings hub_cyy (hub_252 owns it).
--   - It does not change public.gate_check, public.hub_send_policy(), public.claim_send or any engine file. The cap
--     exemption takes effect only after the gate change in the report is made and applied separately.
--   - It does not touch the seven existing campaigns: every one of their steps keeps cap_exempt false.
--   - It sends nothing, enrolls nobody, creates no route and switches nothing live. No Choose Your Year step is active.
--
-- COPY: section 6 of coordinator-inbox/002-20261130-1603-choose-your-year-dec15-hub-spec-and-dry-run.md, word for
-- word. One mechanical change only: the merge fields are written in the engine's syntax, {{first_name}} for
-- {first_name} (src/lib/crm-server.ts resolveMergeTags). [GIVEAWAY] markers are kept. P1b carries a key only and X is
-- an inactive step with no body (section 6 has no copy for either).
--
-- READ-BACK after the apply:
--   select to_regclass('public.hub_broadcasts'), to_regclass('public.hub_broadcast_sends');                  -- both set
--   select tablename, policyname, cmd, roles, qual from pg_policies
--    where tablename in ('hub_broadcasts', 'hub_broadcast_sends', 'funnel_campaigns') order by 1, 2;         -- 3 rows, SELECT
--   select column_name, data_type, column_default from information_schema.columns
--    where table_schema = 'public' and table_name = 'sequence_steps'
--      and column_name in ('cap_exempt','step_key','timing','anchor_setting','anchor_offset_minutes','step_rules','is_active');  -- 7
--   select f.name, f.status, f.live_enabled, f.sequence_id, s.step_order, s.step_key, s.channel, s.timing,
--          s.anchor_offset_minutes, s.cap_exempt, s.is_active, s.subject
--     from public.funnel_campaigns f join public.sequences q on q.campaign_id = f.id
--     join public.sequence_steps s on s.sequence_id = q.id
--    where f.name = 'Choose Your Year Dec 15' and f.description like '%[hub_253]%' order by s.step_order;     -- 16 rows, all is_active false
--   select f.goal -> 'live_show' ->> 'hub_sends', f.goal -> 'live_show' ->> 'sent_by' from public.funnel_campaigns f
--    where f.name = 'Choose Your Year Dec 15' and f.description like '%[hub_253]%';                            -- false, klaviyo
--   select column_name from information_schema.columns where table_schema = 'public' and table_name = 'hub_broadcasts'
--      and column_name in ('paused_at','pause_reason','complained','campaign_id','exclude_smart_list_id','resume_log','dry_run_result');  -- 7
--   select column_name from information_schema.columns where table_schema = 'public' and table_name = 'hub_broadcast_sends'
--      and column_name in ('batch_number','retry_at');                                                         -- 2
--   select count(*) from public.sequence_steps where cap_exempt;                                               -- 7
--   select setting_value ->> 'cap_count', setting_value ->> 'cap_days' from public.org_settings o
--     join public.organizations g on g.id = o.org_id
--    where g.slug = 'neuro-progeny' and o.setting_key = 'hub_send_policy';                                     -- 2, 7
--   select setting_value from public.org_settings o join public.organizations g on g.id = o.org_id
--    where g.slug = 'neuro-progeny' and o.setting_key = 'hub_253_rollback';                                    -- the prior cap

begin;

-- ---------------------------------------------------------------------------------------------------------------
-- 0. Guards. Any one aborts the whole file and nothing changes.
-- ---------------------------------------------------------------------------------------------------------------
do $guard$
declare
  v_org uuid;
  n int;
  v_pol jsonb;
begin
  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'hub_253: expected exactly one Neuro Progeny org (slug neuro-progeny), found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';

  if to_regclass('public.hub_broadcasts') is not null or to_regclass('public.hub_broadcast_sends') is not null then
    raise exception 'hub_253: hub_broadcasts or hub_broadcast_sends already exists; stop and look';
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'sequence_steps'
              and column_name in ('cap_exempt','step_key','timing','anchor_setting','anchor_offset_minutes','step_rules','is_active')) then
    raise exception 'hub_253: a sequence_steps column this file adds already exists; stop and look';
  end if;
  if to_regclass('public.smart_lists') is null or to_regclass('public.message_sends') is null
     or to_regclass('public.funnel_campaigns') is null then
    raise exception 'hub_253: smart_lists, message_sends or funnel_campaigns is missing on this project';
  end if;

  -- the policy being mirrored must be the one hub_211 created
  select count(*) into n from pg_policies p
   where p.schemaname = 'public' and p.tablename = 'funnel_campaigns';
  if n <> 1 then raise exception 'hub_253: funnel_campaigns has % policies, expected exactly 1 (funnel_campaigns_staff_read); stop and look', n; end if;
  if not exists (select 1 from pg_policies p
                  where p.schemaname = 'public' and p.tablename = 'funnel_campaigns' and p.policyname = 'funnel_campaigns_staff_read'
                    and p.cmd = 'SELECT' and p.roles = array['authenticated']::name[] and p.qual like '%hub_team_org_ids()%') then
    raise exception 'hub_253: funnel_campaigns_staff_read is not the hub_211 staff read policy; stop and look';
  end if;

  if exists (select 1 from public.funnel_campaigns f where f.org_id = v_org and f.name = 'Choose Your Year Dec 15') then
    raise exception 'hub_253: a campaign named Choose Your Year Dec 15 already exists; stop and look';
  end if;
  if exists (select 1 from public.org_settings s where s.org_id = v_org and s.setting_key = 'hub_253_rollback') then
    raise exception 'hub_253: org_settings hub_253_rollback already exists; stop and look';
  end if;

  -- the cap being moved must be the value the brief states: 3 per 7 days
  select s.setting_value into v_pol from public.org_settings s where s.org_id = v_org and s.setting_key = 'hub_send_policy';
  if v_pol is null then raise exception 'hub_253: Neuro Progeny has no hub_send_policy row; stop and look'; end if;
  if (public.hub_send_policy(v_org) ->> 'cap_count')::int is distinct from 3
     or (public.hub_send_policy(v_org) ->> 'cap_days')::int is distinct from 7 then
    raise exception 'hub_253: the effective cap is % per % days, expected 3 per 7; stop and look',
      public.hub_send_policy(v_org) ->> 'cap_count', public.hub_send_policy(v_org) ->> 'cap_days';
  end if;
end
$guard$;

-- ---------------------------------------------------------------------------------------------------------------
-- 1. hub_broadcasts
-- ---------------------------------------------------------------------------------------------------------------
create table public.hub_broadcasts (
  id                  uuid primary key default gen_random_uuid(),
  org_id              uuid not null references public.organizations(id) on delete cascade,
  name                text not null check (btrim(name) <> ''),
  kind                text not null default 'one_off' check (kind in ('one_off','newsletter')),
  smart_list_id       uuid references public.smart_lists(id) on delete set null,
  subject             text,
  body_ref            text,
  status              text not null default 'draft' check (status in ('draft','dry_run','scheduled','sending','paused','sent')),
  scheduled_for       timestamptz,
  sent_count          integer not null default 0 check (sent_count >= 0),
  delivered           integer not null default 0 check (delivered >= 0),
  opened              integer not null default 0 check (opened >= 0),
  clicked             integer not null default 0 check (clicked >= 0),
  replied             integer not null default 0 check (replied >= 0),
  unsubscribed        integer not null default 0 check (unsubscribed >= 0),
  complained          integer not null default 0 check (complained >= 0),
  -- a batch is a release group (300 to 500 for the first cold send); one invocation still processes at most 25 rows,
  -- a code constant matching the engine's own per-run limit
  batch_size          integer not null default 300 check (batch_size between 1 and 500),
  -- coordinator-inbox 002 section 8: "Alert if complaints pass 0.1%."
  complaint_threshold numeric(6,5) not null default 0.001 check (complaint_threshold > 0 and complaint_threshold <= 1),
  paused_at           timestamptz,
  pause_reason        text,
  -- each staff resume: [{"at", "by", "complained", "sent_count"}]; a resumed broadcast pauses again only on a new complaint
  resume_log          jsonb not null default '[]'::jsonb check (jsonb_typeof(resume_log) = 'array'),
  -- null until a dry run starts; {"run", "started_at", "completed_at", "counts"}. Sending needs completed_at set
  dry_run_result      jsonb check (dry_run_result is null or jsonb_typeof(dry_run_result) = 'object'),
  -- the one-step funnel campaign that backs the broadcast (gate_check, claim_send, send_log, live_enabled)
  campaign_id         uuid references public.funnel_campaigns(id),
  -- contacts in this list are removed from the audience at prepare
  exclude_smart_list_id uuid references public.smart_lists(id) on delete set null,
  created_by          uuid,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (org_id, id)
);
create index hub_broadcasts_org on public.hub_broadcasts (org_id, created_at desc);

-- ---------------------------------------------------------------------------------------------------------------
-- 2. hub_broadcast_sends: one row per broadcast and contact. A row that reached a message carries the
--    message_sends row that public.claim_send created after public.gate_check allowed it.
-- ---------------------------------------------------------------------------------------------------------------
create table public.hub_broadcast_sends (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references public.organizations(id) on delete cascade,
  broadcast_id    uuid not null,
  contact_id      uuid not null references public.contacts(id) on delete cascade,
  message_send_id uuid unique references public.message_sends(id),
  status          text not null default 'pending'
                  check (status in ('pending','denied','deferred','dry_run','sending','sent','skipped','failed','suppressed','bounced')),
  -- null until released; 0 is the dry run, 1 and up are the live release groups
  batch_number    integer check (batch_number is null or batch_number >= 0),
  -- a quiet-hours deferral is picked up again at this time
  retry_at        timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (broadcast_id, contact_id),
  -- only a row the gate has not passed may lack its message_sends row
  check (message_send_id is not null or status in ('pending','denied','deferred')),
  foreign key (org_id, broadcast_id) references public.hub_broadcasts (org_id, id) on delete cascade
);
create index hub_broadcast_sends_broadcast_status on public.hub_broadcast_sends (broadcast_id, status);
create index hub_broadcast_sends_broadcast_batch on public.hub_broadcast_sends (broadcast_id, batch_number);

-- ---------------------------------------------------------------------------------------------------------------
-- 3. RLS and grants, mirroring public.funnel_campaigns exactly (hub_211 lines 426-462)
-- ---------------------------------------------------------------------------------------------------------------
alter table public.hub_broadcasts enable row level security;
alter table public.hub_broadcast_sends enable row level security;
revoke all on public.hub_broadcasts from anon, authenticated;
revoke all on public.hub_broadcast_sends from anon, authenticated;
grant select on public.hub_broadcasts to authenticated;
grant select on public.hub_broadcast_sends to authenticated;
create policy hub_broadcasts_staff_read on public.hub_broadcasts
  for select to authenticated using (org_id in (select public.hub_team_org_ids()));
create policy hub_broadcast_sends_staff_read on public.hub_broadcast_sends
  for select to authenticated using (org_id in (select public.hub_team_org_ids()));
grant select, insert, update, delete on public.hub_broadcasts to service_role;
grant select, insert, update, delete on public.hub_broadcast_sends to service_role;

-- ---------------------------------------------------------------------------------------------------------------
-- 4. sequence_steps: per-step exemption, stable key, anchor timing, rules. Every existing row keeps its meaning:
--    cap_exempt false, timing 'delay', no anchor, empty rules, active.
-- ---------------------------------------------------------------------------------------------------------------
alter table public.sequence_steps
  add column cap_exempt            boolean not null default false,
  add column step_key              text check (step_key is null or step_key ~ '^[A-Za-z0-9_]{1,40}$'),
  add column timing                text not null default 'delay'
                                   check (timing in ('delay','at_registration','anchor_offset','repeat_after')),
  add column anchor_setting        text check (anchor_setting is null or anchor_setting ~ '^hub_[a-z0-9_]{1,60}$'),
  add column anchor_offset_minutes integer,
  add column step_rules            jsonb not null default '{}'::jsonb check (jsonb_typeof(step_rules) = 'object'),
  add column is_active             boolean not null default true;
alter table public.sequence_steps add constraint sequence_steps_anchor_check
  check ((timing = 'anchor_offset') = (anchor_setting is not null and anchor_offset_minutes is not null));
create unique index sequence_steps_step_key on public.sequence_steps (sequence_id, step_key) where step_key is not null;

-- ---------------------------------------------------------------------------------------------------------------
-- 5. Choose Your Year: campaign, sequence, 16 steps, and the cap move
-- ---------------------------------------------------------------------------------------------------------------
do $cyy$
declare
  v_org   uuid;
  v_camp  uuid;
  v_seq   uuid;
  v_pol   jsonb;
  st      jsonb;
  i       int := 0;
  n       int;
  c_name  constant text := 'Choose Your Year Dec 15';
  c_tag   constant text := ' [hub_253]';
  -- shared rules
  r_not_booked_not_client constant jsonb := '{"exclude": ["discovery_booked_or_later", "existing_client"]}';
  def     jsonb;
begin
  select o.id into strict v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';

  def := jsonb_build_array(
    -- C1: confirmation email with the .ics invite, every registrant, exempt
    jsonb_build_object('key', 'C1', 'channel', 'email', 'timing', 'at_registration', 'offset', null, 'exempt', true, 'active', false,
      'rules', jsonb_build_object('audience', 'all_registrants', 'attach_ics', true, 'late_join', 'always'),
      'subject', $s$You're in: Choose Your Year, Tue Dec 15 at 12pm ET$s$,
      'body', $b$Hi {{first_name}},

You're registered for Choose Your Year, a free live session with me on Tuesday, December 15, from 12:00 to 1:00 PM Eastern.

Your personal join link: {{join_url}}
(Add it to your calendar with the attached invite.)

One thing before we meet: hit reply and tell me the one thing you most want to be different next year. I read every answer, and I'll build part of the session around what you send.

[GIVEAWAY] Come live and stay to the end. We're drawing for a full Capacity Protocol Phase 1 program ($3,297 value) and $1,000 off Phase 1. You have to be on the call when your name is called to claim it. Official rules: {{rules_url}}

See you on the 15th,
Cameron Allen
Neuro Progeny$b$),
    -- C2: confirmation text, SMS consent, exempt
    jsonb_build_object('key', 'C2', 'channel', 'sms', 'timing', 'at_registration', 'offset', null, 'exempt', true, 'active', false,
      'rules', jsonb_build_object('audience', 'all_registrants', 'requires_sms_consent', true),
      'subject', null,
      'body', $b$Cameron at Neuro Progeny: you're in for Choose Your Year, Tue Dec 15, 12pm ET. Your link: {{join_url}}. Reply STOP to opt out.$b$),
    -- N1, first send (Thu, 17400 minutes before start_at): registered 8640 minutes or more before start_at, not booked
    jsonb_build_object('key', 'N1a', 'channel', 'email', 'timing', 'anchor_offset', 'offset', -17400, 'exempt', false, 'active', false,
      'rules', r_not_booked_not_client || jsonb_build_object('registered_at_or_before_offset_minutes', -8640),
      'subject', $s$Why next year usually looks like last year$s$,
      'body', $b$Most capable people don't fail at change because they lack discipline. Your nervous system is protecting you from risk, and your mind either argues for waiting or pushes you into urgency. On the 15th I'll show you how to work with that instead of against it.

Your link: {{join_url}}$b$),
    -- N1, second send (Thu, 7320 minutes before start_at): same audience, same copy
    jsonb_build_object('key', 'N1b', 'channel', 'email', 'timing', 'anchor_offset', 'offset', -7320, 'exempt', false, 'active', false,
      'rules', r_not_booked_not_client || jsonb_build_object('registered_at_or_before_offset_minutes', -8640),
      'subject', $s$Why next year usually looks like last year$s$,
      'body', $b$Most capable people don't fail at change because they lack discipline. Your nervous system is protecting you from risk, and your mind either argues for waiting or pushes you into urgency. On the 15th I'll show you how to work with that instead of against it.

Your link: {{join_url}}$b$),
    -- R1: reminder email, all registrants, exempt
    jsonb_build_object('key', 'R1', 'channel', 'email', 'timing', 'anchor_offset', 'offset', -1560, 'exempt', true, 'active', false,
      'rules', jsonb_build_object('audience', 'all_registrants'),
      'subject', $s$Tomorrow at 12pm ET: Choose Your Year$s$,
      'body', $b$Tomorrow at noon Eastern we'll look at why next year won't be different than last year unless you choose a different path, and what actually makes that choice stick. Block the hour; it's live and you can ask your question.

[GIVEAWAY] Stay to the end for the drawing; you need to be present to claim.

Join here: {{join_url}}$b$),
    -- R2: reminder text, SMS consent, exempt
    jsonb_build_object('key', 'R2', 'channel', 'sms', 'timing', 'anchor_offset', 'offset', -1080, 'exempt', true, 'active', false,
      'rules', jsonb_build_object('audience', 'all_registrants', 'requires_sms_consent', true),
      'subject', null,
      'body', $b$Tomorrow 12pm ET: Choose Your Year, live with Cameron. Link: {{join_url}}$b$),
    -- R3: reminder email, all registrants, exempt
    jsonb_build_object('key', 'R3', 'channel', 'email', 'timing', 'anchor_offset', 'offset', -240, 'exempt', true, 'active', false,
      'rules', jsonb_build_object('audience', 'all_registrants'),
      'subject', $s$Today at noon$s$,
      'body', $b$We go live at 12:00 PM Eastern. Grab a notebook and a quiet spot. Your link: {{join_url}}$b$),
    -- R4: reminder text, SMS consent, exempt
    jsonb_build_object('key', 'R4', 'channel', 'sms', 'timing', 'anchor_offset', 'offset', -60, 'exempt', true, 'active', false,
      'rules', jsonb_build_object('audience', 'all_registrants', 'requires_sms_consent', true),
      'subject', null,
      'body', $b$One hour: Choose Your Year starts at 12pm ET. {{join_url}}$b$),
    -- R5: "we're live" text, SMS consent, exempt; the one reminder a same-day registrant also gets
    jsonb_build_object('key', 'R5', 'channel', 'sms', 'timing', 'anchor_offset', 'offset', -2, 'exempt', true, 'active', false,
      'rules', jsonb_build_object('audience', 'all_registrants', 'requires_sms_consent', true),
      'subject', null,
      'body', $b$We're live now. Come on in: {{join_url}}$b$),
    -- P1: attended path; waits on the attendance import; replay check at +105
    jsonb_build_object('key', 'P1', 'channel', 'email', 'timing', 'anchor_offset', 'offset', 120, 'exempt', false, 'active', false,
      'rules', r_not_booked_not_client || jsonb_build_object('attendance', 'attended', 'wait_for', 'attendance_import',
               'replay_check_offset_minutes', 105, 'replay_fallback', 'replay_coming_tomorrow'),
      'subject', $s$Your next step after today$s$,
      'body', $b$Thank you for being there today. Here's the replay if you want to go back over anything: {{replay_url}}

If something today landed and you want to talk about what this would look like for you, book a free discovery call. It's 30 minutes with our team, no pressure: {{booking_url}}

[GIVEAWAY] Congratulations to today's winners, who claimed live.

Cameron$b$),
    -- P2: missed path; waits on the attendance import; replay check at +105
    jsonb_build_object('key', 'P2', 'channel', 'email', 'timing', 'anchor_offset', 'offset', 120, 'exempt', false, 'active', false,
      'rules', r_not_booked_not_client || jsonb_build_object('attendance', 'missed', 'wait_for', 'attendance_import',
               'replay_check_offset_minutes', 105, 'replay_fallback', 'replay_coming_tomorrow'),
      'subject', $s$We missed you today (replay inside)$s$,
      'body', $b$Life happens. Here's the full replay of Choose Your Year: {{replay_url}}

If you watch it and want to talk through your own situation, book a free discovery call: {{booking_url}}$b$),
    -- P3: text to attended or missed, SMS consent, not booked; counts as a text, not an email
    jsonb_build_object('key', 'P3', 'channel', 'sms', 'timing', 'anchor_offset', 'offset', 120, 'exempt', false, 'active', false,
      'rules', r_not_booked_not_client || jsonb_build_object('attendance', 'attended_or_missed', 'wait_for', 'attendance_import',
               'requires_sms_consent', true, 'cap_channel', 'sms'),
      'subject', null,
      'body', $b$Thanks for joining Choose Your Year (or here's the replay if you missed it): {{replay_url}}. Want to talk it through? Book a free call: {{booking_url}}$b$),
    -- P1b: only to contacts whose P1 or P2 went out with the fallback line; key only, copy to come
    jsonb_build_object('key', 'P1b', 'channel', 'email', 'timing', 'anchor_offset', 'offset', 1260, 'exempt', false, 'active', false,
      'rules', r_not_booked_not_client || jsonb_build_object('only_if_fallback_sent_in', jsonb_build_array('P1', 'P2')),
      'subject', null, 'body', null),
    -- F1: not booked, not a client
    jsonb_build_object('key', 'F1', 'channel', 'email', 'timing', 'anchor_offset', 'offset', 2760, 'exempt', false, 'active', false,
      'rules', r_not_booked_not_client,
      'subject', $s$The part most people skip$s$,
      'body', $b$Most people leave a session like this inspired and are back to the same pattern within a week. That's not a character flaw; it's your nervous system doing its job. The discovery call is where we look at your specific pattern and whether the Capacity Protocol fits. {{booking_url}}$b$),
    -- F2: not booked, not a client
    jsonb_build_object('key', 'F2', 'channel', 'email', 'timing', 'anchor_offset', 'offset', 8520, 'exempt', false, 'active', false,
      'rules', r_not_booked_not_client,
      'subject', $s$Before the year turns$s$,
      'body', $b$If you want next year to be different, this is the week to decide how. A few discovery call times are open before the holidays: {{booking_url}}$b$),
    -- X: weekly after F2, not booked; inactive, no copy yet
    jsonb_build_object('key', 'X', 'channel', 'email', 'timing', 'repeat_after', 'offset', null, 'exempt', false, 'active', false,
      'rules', r_not_booked_not_client || jsonb_build_object('after_step', 'F2', 'every_minutes', 10080),
      'subject', null, 'body', null)
  );

  -- copy rules: no em dash anywhere, no [[placeholder]], no hard-coded link
  if def::text ~ (chr(8212) || '|&mdash;') then raise exception 'hub_253: an em dash in the copy'; end if;
  if def::text like '%[[%' or def::text ~* 'https?://' then raise exception 'hub_253: a placeholder or a hard-coded link in the copy'; end if;

  insert into public.funnel_campaigns (org_id, name, description, status, goal, live_enabled, brand)
  values (v_org, c_name,
          'Choose Your Year, a free live session on Zoom. Dec 15 2026 is sent by Klaviyo; the Hub sends nothing for this event. Rows are kept inactive for the next event. Every timed step is an offset from org_settings hub_cyy.start_at.' || c_tag,
          'draft',
          jsonb_build_object('live_show', jsonb_build_object(
            'anchor_setting', 'hub_cyy',
            'hub_sends', false,
            'sent_by', 'klaviyo',
            'late_join', 'skip_passed_steps',
            'same_day_window_minutes', 720,
            'same_day_steps', jsonb_build_array('C1', 'R5'),
            'stop_on_booking', jsonb_build_array('P1', 'P2', 'P3', 'P1b', 'F1', 'F2', 'X', 'call_queue'),
            'quiet_hours_sms', jsonb_build_object('start', '09:00', 'end', '20:00', 'default_timezone', 'America/New_York'),
            'booking_utm', 'utm_source=hub&utm_campaign=cyy_dec15&utm_content={step}&cid={contact_id}',
            'giveaway_marker', '[GIVEAWAY]',
            'giveaway_setting', 'giveaway_copy_enabled')),
          false, 'np')
  returning id into v_camp;

  insert into public.sequences (org_id, name, campaign_id, is_active)
  values (v_org, c_name, v_camp, false)
  returning id into v_seq;
  -- funnel_campaigns.sequence_id stays NULL on purpose (see the header, point 3)

  for st in select x from jsonb_array_elements(def) x loop
    i := i + 1;
    insert into public.sequence_steps (sequence_id, step_order, channel, delay_minutes, subject, body, kind, step_type,
                                       cap_exempt, step_key, timing, anchor_setting, anchor_offset_minutes, step_rules, is_active)
    values (v_seq, i, st ->> 'channel', 0, st ->> 'subject', st ->> 'body', 'marketing', 'message',
            (st ->> 'exempt')::boolean, st ->> 'key', st ->> 'timing',
            case when st ->> 'timing' = 'anchor_offset' then 'hub_cyy' end,
            (st ->> 'offset')::int, st -> 'rules', (st ->> 'active')::boolean);
  end loop;

  -- the cap: save the value found, then move it to 2
  select s.setting_value into v_pol from public.org_settings s
   where s.org_id = v_org and s.setting_key = 'hub_send_policy' for update;
  insert into public.org_settings (org_id, setting_key, setting_value)
  values (v_org, 'hub_253_rollback', jsonb_build_object(
    'note', 'Written by hub_253. The rollback restores hub_send_policy.cap_count from here, then deletes this row.',
    'cap_count_present', v_pol ? 'cap_count',
    'cap_count_prior', v_pol -> 'cap_count',
    'written_at', now()));
  update public.org_settings set setting_value = setting_value || jsonb_build_object('cap_count', 2), updated_at = now()
   where org_id = v_org and setting_key = 'hub_send_policy';

  -- checks on what was written
  select count(*) into n from public.sequence_steps where sequence_id = v_seq;
  if n <> 16 then raise exception 'hub_253: wrote % steps, expected 16', n; end if;
  if (select array_agg(step_key order by step_key) from public.sequence_steps where cap_exempt)
     is distinct from array['C1','C2','R1','R2','R3','R4','R5'] then
    raise exception 'hub_253: cap_exempt is set on a step other than C1, C2 and R1 to R5';
  end if;
  if exists (select 1 from public.sequence_steps where sequence_id = v_seq and timing = 'anchor_offset'
              and (anchor_setting is distinct from 'hub_cyy' or anchor_offset_minutes is null)) then
    raise exception 'hub_253: a timed step has no hub_cyy offset';
  end if;
  if exists (select 1 from public.funnel_campaigns where id = v_camp and (status <> 'draft' or live_enabled or sequence_id is not null)) then
    raise exception 'hub_253: the campaign is not a draft, is live, or is linked to its sequence';
  end if;
  if exists (select 1 from public.sequence_steps where sequence_id = v_seq and is_active) then
    raise exception 'hub_253: a Choose Your Year step is active; every step must be seeded inactive';
  end if;
  if exists (select 1 from public.sequences where id = v_seq and is_active) then
    raise exception 'hub_253: the Choose Your Year sequence is active';
  end if;
  if exists (select 1 from public.campaign_routes where campaign_id = v_camp) then
    raise exception 'hub_253: a route exists for the campaign';
  end if;
  if (public.hub_send_policy(v_org) ->> 'cap_count')::int <> 2 or (public.hub_send_policy(v_org) ->> 'cap_days')::int <> 7 then
    raise exception 'hub_253: the cap did not land at 2 per 7 days';
  end if;
end
$cyy$;

commit;
