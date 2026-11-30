-- hub_251_priority_feedback_v2.sql
--
-- STATUS: APPLIED 2026-11-30 by the Hub chat. Nonprod (cpasntagxhxitavivwlb) ledger 20261130182055; production
-- (htfrfaxlcuyawtlztxxm) ledger 20261130201523; NOTIFY pgrst run; read-back as listed below matched on both.
-- Hub band. The files and the production ledger stop at hub_250. hub_241 is reserved (support FAQ) and hub_234 is
-- held by PR #46. This is 251.
--
-- PURPOSE: inbox learning build 1 (feat/inbox-learning, docs/plans/hub-inbox-learning-rulings.md).
--   1. hub_mail_messages gains the triage values kept apart from a person's choice:
--        agent_priority, agent_category   what triage said; written once at triage, never by a person
--        priority_source                  'agent' | 'user', default 'agent'
--        priority_reason                  null or one of the five reason keys
--      Backfill: agent_priority = priority, agent_category = category for every existing row. hub_priority_feedback
--      has 0 rows, so every current priority is triage's own.
--   2. hub_priority_feedback is DROPPED AND RECREATED (ruling 2026-11-30). The hub_247 shape (org_id, from/to
--      priority, old reason keys, a staff SELECT policy) has 0 rows on production. The new shape is per connection,
--      with sender address and domain for the triage lookup. NO SUBJECT, SUMMARY OR BODY COLUMN.
--      hub_247's hub_drafts.is_pinned and retired_at are untouched.
--
-- ACCESS: RLS on, no policies, nothing granted to anon or authenticated. Service role only, as in hub_217. The
--   mailbox privacy rule is enforced in the Hub's routes, and triage reads corrections for the SAME connection only.
--
-- READ-BACK:
--   select version, name from supabase_migrations.schema_migrations where name = 'hub_251_priority_feedback_v2'; -- 1 row
--   select count(*) filter (where agent_priority is distinct from priority) as p_diff,
--          count(*) filter (where agent_category is distinct from category) as c_diff,
--          count(*) filter (where priority_source <> 'agent') as non_agent
--     from public.hub_mail_messages;                                                           -- 0, 0, 0
--   select count(*) from public.hub_priority_feedback;                                         -- 0
--   select relrowsecurity from pg_class where oid = 'public.hub_priority_feedback'::regclass;  -- true
--   select count(*) from pg_policies where tablename = 'hub_priority_feedback';                -- 0
--   select grantee, privilege_type from information_schema.role_table_grants
--    where table_name = 'hub_priority_feedback' and grantee in ('anon', 'authenticated');      -- no rows
--   select column_name from information_schema.columns where table_name = 'hub_priority_feedback'
--    and column_name ~ '(subject|summary|body|text|content)';                                  -- no rows
--   select indexname from pg_indexes where tablename = 'hub_priority_feedback' order by 1;     -- pkey + 3 indexes
--   select conname from pg_constraint where conrelid = 'public.hub_priority_feedback'::regclass and contype = 'c' order by 1;
--                                                                                              -- 7 checks
--
-- ROLLBACK (puts back the hub_247 table, empty, and removes the four columns):
--   begin;
--   drop table if exists public.hub_priority_feedback;
--   alter table public.hub_mail_messages
--     drop column if exists agent_priority, drop column if exists agent_category,
--     drop column if exists priority_source, drop column if exists priority_reason;
--   create table public.hub_priority_feedback (
--     id uuid primary key default gen_random_uuid(),
--     org_id uuid not null references public.organizations(id) on delete cascade,
--     message_id uuid not null references public.hub_mail_messages(id) on delete cascade,
--     connection_id uuid not null references public.hub_mail_connections(id) on delete cascade,
--     from_priority text check (from_priority is null or from_priority in ('urgent', 'normal', 'low')),
--     to_priority text not null check (to_priority in ('urgent', 'normal', 'low')),
--     reason text check (reason is null or reason in ('deadline', 'client', 'lead', 'partner', 'not_important')),
--     set_by uuid references public.profiles(id) on delete set null,
--     created_at timestamptz not null default now());
--   create index hub_priority_feedback_message on public.hub_priority_feedback (message_id, created_at desc);
--   create index hub_priority_feedback_org on public.hub_priority_feedback (org_id, created_at desc);
--   alter table public.hub_priority_feedback enable row level security;
--   revoke all on public.hub_priority_feedback from public, anon, authenticated;
--   grant select on public.hub_priority_feedback to authenticated;
--   grant all on public.hub_priority_feedback to service_role;
--   create policy hub_priority_feedback_staff_select on public.hub_priority_feedback for select to authenticated
--     using (exists (select 1 from public.team_profiles tp where tp.org_id = hub_priority_feedback.org_id
--       and tp.user_id = auth.uid() and tp.status = 'active' and tp.role in ('super_admin', 'admin', 'team_member')));
--   delete from supabase_migrations.schema_migrations where name = 'hub_251_priority_feedback_v2';
--   commit;
--   NOTIFY pgrst, 'reload schema';
--   (Corrections saved under hub_251 are lost. Priorities and categories already changed on hub_mail_messages stay
--   as set. Roll the code back first: the hub_251 code writes columns the hub_247 table does not have.)

begin;

-- 1. hub_mail_messages: the triage values, kept apart from a person's choice

alter table public.hub_mail_messages
  add column agent_priority  text check (agent_priority is null or agent_priority in ('urgent', 'normal', 'low')),
  add column agent_category  text check (agent_category is null or agent_category in (
    'scheduling', 'lead', 'participant_support', 'partner_outreach', 'personal', 'legal_financial',
    'clinical', 'vendor_billing', 'security_alert', 'newsletter', 'spam')),
  add column priority_source text not null default 'agent' check (priority_source in ('agent', 'user')),
  add column priority_reason text check (priority_reason is null or priority_reason in (
    'key_relationship', 'revenue', 'time_sensitive', 'can_wait', 'not_for_me'));

update public.hub_mail_messages
   set agent_priority = priority, agent_category = category
 where priority is not null or category is not null;

comment on column public.hub_mail_messages.agent_priority  is 'What triage said. Written once at triage, never by a person.';
comment on column public.hub_mail_messages.agent_category  is 'What triage said. Written once at triage, never by a person.';
comment on column public.hub_mail_messages.priority_source is 'agent: priority and category are triage''s. user: a person set them with the Inbox pill.';
comment on column public.hub_mail_messages.priority_reason is 'The reason chip of the latest person''s save, or null.';

-- 2. hub_priority_feedback: recreated per connection (the hub_247 table has 0 rows)

drop table if exists public.hub_priority_feedback;

create table public.hub_priority_feedback (
  id              uuid primary key default gen_random_uuid(),
  message_id      uuid not null references public.hub_mail_messages(id) on delete cascade,
  connection_id   uuid not null references public.hub_mail_connections(id) on delete cascade,
  sender_address  text check (sender_address is null or sender_address = lower(sender_address)),
  sender_domain   text check (sender_domain is null or sender_domain = lower(sender_domain)),
  agent_priority  text check (agent_priority is null or agent_priority in ('urgent', 'normal', 'low')),
  user_priority   text not null check (user_priority in ('urgent', 'normal', 'low')),
  agent_category  text check (agent_category is null or agent_category in (
    'scheduling', 'lead', 'participant_support', 'partner_outreach', 'personal', 'legal_financial',
    'clinical', 'vendor_billing', 'security_alert', 'newsletter', 'spam')),
  user_category   text not null check (user_category in (
    'scheduling', 'lead', 'participant_support', 'partner_outreach', 'personal', 'legal_financial',
    'clinical', 'vendor_billing', 'security_alert', 'newsletter', 'spam')),
  reason          text check (reason is null or reason in (
    'key_relationship', 'revenue', 'time_sensitive', 'can_wait', 'not_for_me')),
  created_by      uuid references auth.users(id) on delete set null,
  created_at      timestamptz not null default now()
);

-- triage lookups (same connection only, newest first), and "set by you" / Learning tab by message
create index hub_priority_feedback_sender on public.hub_priority_feedback (connection_id, sender_address, created_at desc);
create index hub_priority_feedback_domain on public.hub_priority_feedback (connection_id, sender_domain, created_at desc);
create index hub_priority_feedback_message on public.hub_priority_feedback (message_id, created_at desc);

alter table public.hub_priority_feedback enable row level security;
revoke all on public.hub_priority_feedback from public, anon, authenticated;
grant all on public.hub_priority_feedback to service_role;

comment on table public.hub_priority_feedback is
  'Inbox priority and category corrections, per mailbox: sender address and domain, agent vs person values, a reason code, who and when. No email text. Service role only.';

commit;
