-- hub_256_contact_facts_perf.sql
--
-- STATUS: APPLIED on nonprod (cpasntagxhxitavivwlb) 2026-12-03 4:32 PM CST, ledger version 20261203223219, and on
-- production (htfrfaxlcuyawtlztxxm) 2026-12-03 4:36 PM CST, ledger version 20261203223612, each on Shane's go;
-- reference md5 392f544a8102569275cbb80fd082aef5 on both. Applied by the Hub chat (coordinator), each followed by
-- NOTIFY pgrst, 'reload schema'; and the read-back below.
-- Rollback: supabase/rollbacks/hub_256_contact_facts_perf.rollback.sql (one transaction).
--
-- Hub band (200+). On feat/ads-campaigns the files stop at hub_255.
--
-- WHY. public.hub_contact_facts(p_org) calls four per-contact helpers for every row (hub_current_client_reasons,
-- hub_email_marketing_allowed, hub_texting_allowed, and through them hub_resolve_contact, hub_contact_family,
-- consent_state, hub_contact_has_real_dnc, hub_contact_is_blocked_test_record), plus two family laterals over
-- message_sends and hub_booking_syncs and a profiles match on lower(btrim(email)) with no index.
-- Measured read only on Dec 3 2026: production 51.2 s and 12.97 million shared buffer hits for 4,363 rows;
-- nonprod 18.8 s for 3,929 rows. src/lib/marketing/smart-lists/load.ts pages 1000 rows at a time and every page
-- recomputes the whole org (the function cannot be inlined: it is security definer with its own search_path), so
-- the Smart Lists screen, list counts, enroll-list and every broadcast prepare time out today. Target: the org's
-- facts under 5 s on production.
--
-- WHAT IT DOES. Two transactions.
--   Part 1 (short): the guards, then one expression index, hub_256_profiles_email_norm on
--     public.profiles (lower(btrim(email))). public.profiles is SHARED WITH THE UNIVERSITY (npu-platform-v2 and
--     neuroreport-app read and write it). A plain create index takes a SHARE lock on profiles, which blocks
--     University inserts and updates to profiles while the index builds: on a table of this size that is well under
--     a second. It runs in its own transaction so that lock is released before the long proof in part 2.
--     lock_timeout 5s: if a University write holds profiles, part 1 fails cleanly instead of queueing behind it.
--     No index on message_sends(contact_id) or hub_booking_syncs(contact_id): message_sends_contact
--     (contact_id, claimed_at desc, hub_211) and hub_booking_syncs_contact (contact_id, starts_at desc, hub_220)
--     already lead with that column. The coordinator confirms both against the live catalog before the go
--     (PRE-GO CHECK below).
--   Part 2: the guards again, then
--     a. public.hub_contact_facts_reference(p_org): the live hub_contact_facts copied from the catalog unchanged
--        (its prosrc, its result type, security definer, stable, search_path ''), execute for service_role only.
--        Copying from pg_proc rather than retyping hub_229 means the reference is exactly what runs today.
--     b. public.hub_contact_facts(p_org) replaced in place (create or replace: same name, argument, result columns
--        and types in the same order, language sql, stable, security definer, search_path '', owner and grants
--        kept) by a set-based body: each fact is computed once over the org's contacts, with no per-contact call
--        to any helper. The helpers themselves are not changed; gate_check and the rest still call them.
--     c. public.hub_contact_facts_drift(p_org): the rows that differ between the reference and the new function,
--        tagged reference_only or new_only. Zero rows means identical. Execute for service_role only.
--     d. THE PROOF, before commit: for every org that has at least one contact, the reference and the new function
--        are compared with except in both directions and by row count. Any difference raises an exception naming
--        the org and the counts, so nothing from part 2 is committed. statement_timeout is set to 15min for this
--        transaction: the proof is one statement and runs the reference once per org (about 51 s for the
--        production org before the index; less after it), so the apply takes roughly as long as one reference
--        run per org, once.
--   If part 2 fails, part 1's index stays (create index if not exists, so a rerun is safe; the rollback drops it).
--
-- WHERE EACH HELPER'S LOGIC COMES FROM (latest definition in migration order; the set form below restates it):
--   hub_contact_facts                  hub_229_pipeline_positions.sql:474 (drop and create; replaces hub_228:213, hub_225:290)
--   hub_current_client_reasons         hub_225_marketing_foundations_smart_lists.sql:66 (only definition)
--   hub_email_marketing_allowed        hub_226_merge_flag_is_not_an_opt_out.sql:101 (create or replace of hub_225:99; hub_226 is later)
--   hub_texting_allowed                hub_226_merge_flag_is_not_an_opt_out.sql:118 (create or replace of hub_225:118; hub_226 is later)
--   hub_contact_has_real_dnc           hub_226_merge_flag_is_not_an_opt_out.sql:68 (only definition)
--   hub_contact_is_blocked_test_record hub_226_merge_flag_is_not_an_opt_out.sql:86 (only definition)
--   consent_state                      hub_211_marketing_engine.sql:549 (only definition)
--   hub_resolve_contact                hub_211_marketing_engine.sql:91 (only definition)
--   hub_contact_family                 hub_211_marketing_engine.sql:106 (only definition)
--
-- SENDS NOTHING and writes no data: functions and one index only.
--
-- PRE-GO CHECK (read only, coordinator, on each project):
--   select indexrelid::regclass, pg_get_indexdef(indexrelid) from pg_index
--    where indrelid in ('public.message_sends'::regclass, 'public.hub_booking_syncs'::regclass)
--      and indkey[0] = (select attnum from pg_attribute where attrelid = indrelid and attname = 'contact_id');  -- 1+ row per table
--   select md5(prosrc) from pg_proc where oid = 'public.hub_contact_facts(uuid)'::regprocedure;               -- record it
--
-- READ-BACK after apply:
--   select name, version from supabase_migrations.schema_migrations where name = 'hub_256_contact_facts_perf';   -- 1 row
--   select to_regclass('public.hub_256_profiles_email_norm');                                                   -- not null
--   select to_regprocedure('public.hub_contact_facts_reference(uuid)'), to_regprocedure('public.hub_contact_facts_drift(uuid)');  -- both not null
--   select md5(prosrc) from pg_proc where oid = 'public.hub_contact_facts_reference(uuid)'::regprocedure;     -- the md5 recorded before
--   select p.oid::regprocedure, p.prosecdef, p.provolatile, p.proconfig, p.proacl from pg_proc p
--    where p.oid in ('public.hub_contact_facts(uuid)'::regprocedure, 'public.hub_contact_facts_reference(uuid)'::regprocedure,
--                    'public.hub_contact_facts_drift(uuid)'::regprocedure);   -- t, s, {search_path=""}, no anon or authenticated
--   select count(*) from public.hub_contact_facts_drift('<org id>');                                            -- 0
--   explain (analyze, buffers) select * from public.hub_contact_facts('<org id>') order by contact_id limit 1000;  -- under 5 s

-- ═════════════════════════════════════════════ PART 1 ═════════════════════════════════════════════════════════════
begin;
set local lock_timeout = '5s';

do $guard$
declare
  c_expected constant text := 'contact_id uuid, first_name text, last_name text, email text, phone text, tags text[], '
    'source text, contact_type text, partnership_type text, pipelines jsonb, brand text, '
    'created_at timestamp with time zone, last_activity_at timestamp with time zone, '
    'last_open_at timestamp with time zone, last_click_at timestamp with time zone, '
    'booked_at timestamp with time zone, booking_types text[], client_reasons text[], email_allowed boolean, '
    'texting_allowed boolean, purchases jsonb, lead_devices text[], quiz_archetypes text[]';
  v_live text;
begin
  if to_regprocedure('public.hub_contact_facts(uuid)') is null then
    raise exception 'hub_256: public.hub_contact_facts(uuid) does not exist; nothing was applied';
  end if;
  if to_regprocedure('public.hub_contact_facts_reference(uuid)') is not null then
    raise exception 'hub_256: public.hub_contact_facts_reference(uuid) already exists; nothing was applied';
  end if;
  if to_regprocedure('public.hub_contact_facts_drift(uuid)') is not null then
    raise exception 'hub_256: public.hub_contact_facts_drift(uuid) already exists; nothing was applied';
  end if;
  select string_agg(u.n || ' ' || format_type(u.t, null), ', ' order by u.i) into v_live
    from pg_proc p,
         unnest(p.proargnames, p.proallargtypes::oid[], p.proargmodes::text[]) with ordinality as u(n, t, m, i)
   where p.oid = 'public.hub_contact_facts(uuid)'::regprocedure and u.m = 't';
  if v_live is distinct from c_expected then
    raise exception E'hub_256: the live return columns differ from hub_229; nothing was applied.\nexpected: %\nlive:     %',
      c_expected, coalesce(v_live, '(none)');
  end if;
end
$guard$;

create index if not exists hub_256_profiles_email_norm on public.profiles (lower(btrim(email)));

commit;

-- ═════════════════════════════════════════════ PART 2 ═════════════════════════════════════════════════════════════
begin;
set local lock_timeout = '10s';
set local statement_timeout = '15min';

do $guard$
declare
  c_expected constant text := 'contact_id uuid, first_name text, last_name text, email text, phone text, tags text[], '
    'source text, contact_type text, partnership_type text, pipelines jsonb, brand text, '
    'created_at timestamp with time zone, last_activity_at timestamp with time zone, '
    'last_open_at timestamp with time zone, last_click_at timestamp with time zone, '
    'booked_at timestamp with time zone, booking_types text[], client_reasons text[], email_allowed boolean, '
    'texting_allowed boolean, purchases jsonb, lead_devices text[], quiz_archetypes text[]';
  v_live text; p record;
begin
  if to_regprocedure('public.hub_contact_facts(uuid)') is null then
    raise exception 'hub_256: public.hub_contact_facts(uuid) does not exist; nothing was applied';
  end if;
  if to_regprocedure('public.hub_contact_facts_reference(uuid)') is not null then
    raise exception 'hub_256: public.hub_contact_facts_reference(uuid) already exists; nothing was applied';
  end if;
  if to_regprocedure('public.hub_contact_facts_drift(uuid)') is not null then
    raise exception 'hub_256: public.hub_contact_facts_drift(uuid) already exists; nothing was applied';
  end if;
  select string_agg(u.n || ' ' || format_type(u.t, null), ', ' order by u.i) into v_live
    from pg_proc x,
         unnest(x.proargnames, x.proallargtypes::oid[], x.proargmodes::text[]) with ordinality as u(n, t, m, i)
   where x.oid = 'public.hub_contact_facts(uuid)'::regprocedure and u.m = 't';
  if v_live is distinct from c_expected then
    raise exception E'hub_256: the live return columns differ from hub_229; nothing was applied.\nexpected: %\nlive:     %',
      c_expected, coalesce(v_live, '(none)');
  end if;
  -- the attributes the reference copies and the replacement keeps
  select l.lanname, x.provolatile, x.prosecdef, x.proconfig into p
    from pg_proc x join pg_language l on l.oid = x.prolang where x.oid = 'public.hub_contact_facts(uuid)'::regprocedure;
  if p.lanname <> 'sql' or p.provolatile <> 's' or not p.prosecdef
     or coalesce(array_to_string(p.proconfig, ','), '') not in ('search_path=""', 'search_path=''''') then
    raise exception 'hub_256: hub_contact_facts attributes are not sql, stable, security definer, search_path empty (found %, %, %, %); nothing was applied',
      p.lanname, p.provolatile, p.prosecdef, p.proconfig;
  end if;
end
$guard$;

-- a. the reference: the live function, copied from the catalog unchanged
do $ref$
declare v_src text; v_res text;
begin
  select x.prosrc, pg_get_function_result(x.oid) into v_src, v_res
    from pg_proc x where x.oid = 'public.hub_contact_facts(uuid)'::regprocedure;
  execute format('create function public.hub_contact_facts_reference(p_org uuid) returns %s language sql stable '
                 'security definer set search_path to %L as %L', v_res, '', v_src);
end
$ref$;
revoke all on function public.hub_contact_facts_reference(uuid) from public, anon, authenticated;
grant execute on function public.hub_contact_facts_reference(uuid) to service_role;
comment on function public.hub_contact_facts_reference(uuid) is
  'hub_256: the per-contact hub_contact_facts as it was before hub_256, kept for hub_contact_facts_drift. Never called by the app.';

-- b. the set-based function. Same name, argument, result columns, language, volatility, security definer,
--    search_path; create or replace keeps the owner and grants, restated below as hub_229 set them.
create or replace function public.hub_contact_facts(p_org uuid)
 returns table(contact_id uuid, first_name text, last_name text, email text, phone text, tags text[], source text,
               contact_type text, partnership_type text, pipelines jsonb,
               brand text, created_at timestamp with time zone, last_activity_at timestamp with time zone,
               last_open_at timestamp with time zone, last_click_at timestamp with time zone,
               booked_at timestamp with time zone, booking_types text[], client_reasons text[],
               email_allowed boolean, texting_allowed boolean, purchases jsonb,
               lead_devices text[], quiz_archetypes text[])
 language sql
 stable security definer
 set search_path to ''
as $function$
-- HUB_256 SHARED BODY BEGIN (the proof query in the hub_256 report is this text with the one p_org replaced by the org literal)
with recursive
arg(org) as (select p_org),
-- ROWS: the reference's filters exactly (production 4,380 contacts to 4,363 rows): this org, not merged, not
-- archived, not tagged quarantine:test-record in tags (auto_tags are not checked, as before).
-- Every row is a survivor (merged_into_id is null), so hub_resolve_contact(c.id) = c.id for every row.
base as (
  select c.id, c.org_id, c.first_name, c.last_name, c.email, c.phone, c.tags, c.auto_tags, c.source, c.contact_type,
         c.partnership_type, c.created_at, c.last_contacted_at, c.last_call_at, c.last_text_at, c.last_email_at,
         c.mastermind_user_id
    from public.contacts c
   where c.org_id = (select a.org from arg a) and c.merged_into_id is null and c.archived_at is null
     and not coalesce(c.tags, '{}') @> array['quarantine:test-record']),
-- FAMILY (hub_contact_family, hub_211:106): the survivor and every contact merged into it, at any depth up to 10,
-- following merged_into_id with no org filter, exactly as the helper does. One walk for all rows.
fam(root, id, depth) as (
  select b.id, b.id, 0 from base b
  union
  select f.root, c.id, f.depth + 1 from public.contacts c join fam f on c.merged_into_id = f.id where f.depth < 10),
fam_c as (
  select distinct f.root, c.id, c.mastermind_user_id, lower(btrim(c.email)) as em, c.do_not_contact
    from fam f join public.contacts c on c.id = f.id),
-- LAST OPEN AND CLICK (the reference's lateral m): max over message_sends of the family.
opens as (
  select f.root, max(ms.opened_at) as last_open, max(ms.clicked_at) as last_click
    from fam_c f join public.message_sends ms on ms.contact_id = f.id group by f.root),
-- BOOKED (the reference's lateral b): max starts_at and the distinct non-null appointment types of the family.
books as (
  select f.root, max(s.starts_at) as booked,
         array_agg(distinct s.appointment_type) filter (where s.appointment_type is not null) as types
    from fam_c f join public.hub_booking_syncs s on s.contact_id = f.id group by f.root),
-- CURRENT CLIENT (hub_current_client_reasons, hub_225:66). Profiles of the family: by mastermind_user_id, or by
-- the lowercased and trimmed email of any family member that has a non-empty one (null and '' never match).
fam_prof as (
  select f.root, p.id as pid from fam_c f join public.profiles p on p.id = f.mastermind_user_id
  union
  select f.root, p.id from fam_c f join public.profiles p on lower(btrim(p.email)) = f.em where f.em <> ''),
-- active enrollment: status active and access not ended
cr_enrollment as (
  select fp.root from fam_prof fp join public.enrollments e on e.user_id = fp.pid
   where e.status = 'active' and (e.access_ends_at is null or e.access_ends_at > now())),
-- entitlement not expired
cr_entitlement as (
  select fp.root from fam_prof fp join public.entitlements t on t.user_id = fp.pid
   where t.expires_at is null or t.expires_at > now()),
-- payment in the last 120 days: succeeded or partially refunded, more than refunded (a $0 comp is not a payment)
cr_payment as (
  select fp.root from fam_prof fp join public.payments y on y.participant_id = fp.pid
   where y.status in ('succeeded','partially_refunded')
     and y.amount_cents > coalesce(y.amount_refunded_cents, 0)
     and coalesce(y.paid_at, y.created_at) > now() - interval '120 days'),
-- upcoming confirmed booking: an nr_booking by a family profile or by a lead whose email matches a family email,
-- or a confirmed hub_booking_syncs row of the family that starts later
cr_booking as (
  select fp.root from fam_prof fp join public.nr_bookings b on b.participant_id = fp.pid
   where b.status = 'confirmed' and b.ends_at > now()
  union
  select f.root from fam_c f join public.nr_booking_leads l on lower(btrim(l.email)) = f.em
    join public.nr_bookings b on b.lead_id = l.id
   where f.em <> '' and b.status = 'confirmed' and b.ends_at > now()
  union
  select f.root from fam_c f join public.hub_booking_syncs s on s.contact_id = f.id
   where s.status = 'confirmed' and s.starts_at > now()),
-- same order as the helper, nulls removed, so no reason gives '{}' (not null)
cr as (
  select b.id, array_remove(array[
           case when b.id in (select x.root from cr_enrollment x) then 'enrollment' end,
           case when b.id in (select x.root from cr_entitlement x) then 'entitlement' end,
           case when b.id in (select x.root from cr_payment x) then 'payment' end,
           case when b.id in (select x.root from cr_booking x) then 'booking' end], null) as reasons
    from base b),
-- CONSENT (consent_state, hub_211:549, kind marketing): the family's latest event per channel, by occurred_at desc,
-- seq desc (seq is an identity, so the order is total). action is not null and is granted or revoked. No event
-- means not allowed with reason no_marketing_consent.
consent_last as (
  select distinct on (f.root, ce.channel) f.root, ce.channel, ce.action
    from fam_c f join public.consent_events ce on ce.contact_id = f.id
   where ce.kind = 'marketing' and ce.channel in ('email','sms')
   order by f.root, ce.channel, ce.occurred_at desc, ce.seq desc),
-- DO NOT CONTACT (hub_contact_has_real_dnc, hub_226:68): the survivor's own flag, or a merged member's flag when its
-- merge snapshot shows the flag already set, or when it has no merge snapshot at all.
real_dnc as (
  select distinct f.root from fam_c f
   where f.do_not_contact
     and (f.id = f.root
          or exists (select 1 from public.contact_merge_log m where m.loser_id = f.id
                      and m.merge_details -> 'loser_snapshot' ->> 'do_not_contact' = 'true')
          or not exists (select 1 from public.contact_merge_log m where m.loser_id = f.id
                          and m.merge_details ? 'loser_snapshot'))),
-- the org's do-not-contact list and active suppressions, compared as the helpers compare them
dnc_email as (select lower(btrim(d.email)) as addr from public.do_not_contact_list d
               where d.org_id = (select a.org from arg a) and d.email is not null),
dnc_phone as (select btrim(d.phone) as addr from public.do_not_contact_list d
               where d.org_id = (select a.org from arg a) and d.phone is not null),
supp_email as (select su.address as addr from public.suppressions su
                where su.org_id = (select a.org from arg a) and su.channel = 'email' and su.lifted_at is null and su.address is not null),
supp_sms as (select su.address as addr from public.suppressions su
              where su.org_id = (select a.org from arg a) and su.channel = 'sms' and su.lifted_at is null and su.address is not null),
facts as (
  select c.id as contact_id, c.first_name, c.last_name, c.email, c.phone,
         coalesce(c.tags, '{}') || coalesce(c.auto_tags, '{}') as tags, c.source, c.contact_type, c.partnership_type,
         coalesce(pp.items, '[]'::jsonb) as pipelines,
         case when coalesce(pp.wnw, false) then 'wnw' else 'np' end as brand,
         c.created_at,
         greatest(c.last_contacted_at, c.last_call_at, c.last_text_at, c.last_email_at, m.last_open, m.last_click, b.booked) as last_activity_at,
         m.last_open as last_open_at, m.last_click as last_click_at, b.booked as booked_at, coalesce(b.types, '{}') as booking_types,
         cr.reasons as client_reasons,
         -- EMAIL (hub_email_marketing_allowed, hub_226:101). The test-record check is false for every row: base
         -- already drops contacts tagged quarantine:test-record, the same expression on the same contact.
         -- Valid address, latest email marketing consent granted, no real DNC, not on the DNC list, not suppressed.
         -- Never null, as the helper never returns null.
         (coalesce(lower(btrim(c.email)) ~ '^[^@\s:]+@[^@\s]+\.[a-z]{2,}$', false)
          and coalesce(ce.action = 'granted', false)
          and c.id not in (select r.root from real_dnc r)
          and not coalesce(lower(btrim(c.email)) in (select x.addr from dnc_email x), false)
          and not coalesce(lower(btrim(c.email)) in (select x.addr from supp_email x), false)) as email_allowed,
         -- TEXTING (hub_texting_allowed ->> 'allowed', hub_226:118). Test record false as above. Valid E.164 phone,
         -- latest sms marketing event not revoked, and either an sms opt-in (latest granted) or a current client;
         -- no real DNC, not on the DNC list, not suppressed. Never null.
         (coalesce(btrim(c.phone) ~ '^\+[1-9][0-9]{7,14}$', false)
          and cs.action is distinct from 'revoked'
          and (coalesce(cs.action = 'granted', false) or cardinality(cr.reasons) > 0)
          and c.id not in (select r.root from real_dnc r)
          and not coalesce(btrim(c.phone) in (select x.addr from dnc_phone x), false)
          and not coalesce(btrim(c.phone) in (select x.addr from supp_sms x), false)) as texting_allowed,
         coalesce(p.items, '[]'::jsonb) as purchases,
         coalesce(ld.slugs, '{}') as lead_devices, coalesce(qa.archetypes, '{}') as quiz_archetypes
    from base c
    join cr on cr.id = c.id
    left join opens m on m.root = c.id
    left join books b on b.root = c.id
    left join consent_last ce on ce.root = c.id and ce.channel = 'email'
    left join consent_last cs on cs.root = c.id and cs.channel = 'sms'
    -- The next four laterals are the reference's, verbatim. They call no helper and are index lookups per contact.
    -- purchases keeps the reference's text because its jsonb_agg has no order by: the same text keeps the same
    -- element order, which a regrouped form could not promise.
    left join lateral (
      select jsonb_agg(jsonb_build_object('pipeline_id', pl.id, 'pipeline_key', pl.legacy_key, 'pipeline_name', pl.name,
                                          'stage_id', s.id, 'stage', s.name) order by pl.position) as items,
             bool_or(pl.name ~* 'waynesville') as wnw
        from public.contact_pipeline_positions x
        join public.pipelines pl on pl.id = x.pipeline_id and pl.archived_at is null
        join public.pipeline_stages s on s.id = x.stage_id
       where x.contact_id = c.id) pp on true
    left join lateral (
      select jsonb_agg(jsonb_build_object('key', i.key, 'name', i.name, 'at', i.at)) as items from (
        select t.keyword as key, t.keyword as name, t.granted_at as at
          from public.entitlements t join public.profiles pr on pr.id = t.user_id
         where pr.id = c.mastermind_user_id or lower(btrim(pr.email)) = lower(btrim(c.email))
        union all
        select 'program:' || e.program_id, g.name, e.enrolled_at
          from public.enrollments e join public.profiles pr on pr.id = e.user_id
          join public.programs g on g.id = e.program_id
         where e.status not in ('cancelled','refunded')
           and (pr.id = c.mastermind_user_id or lower(btrim(pr.email)) = lower(btrim(c.email)))) i) p on true
    left join lateral (
      select array_agg(distinct d.slug) as slugs
        from public.lead_device_submissions s join public.lead_devices d on d.id = s.device_id
       where s.contact_id = c.id and s.status = 'accepted' and not s.is_test) ld on true
    left join lateral (
      select array_agg(distinct v.value) as archetypes
        from public.lead_device_submissions s join public.lead_devices d on d.id = s.device_id
        cross join lateral unnest(array[s.outcome, s.outcome_label]) as v(value)
       where s.contact_id = c.id and s.status = 'accepted' and not s.is_test
         and d.type = 'quiz' and v.value is not null) qa on true)
-- HUB_256 SHARED BODY END
select * from facts
-- now(): every use above is now(), the transaction's start time, as in the helpers it restates.
$function$;

revoke all on function public.hub_contact_facts(uuid) from public, anon, authenticated;
grant execute on function public.hub_contact_facts(uuid) to service_role;

-- c. the drift check
create function public.hub_contact_facts_drift(p_org uuid)
 returns table(side text, contact_id uuid, first_name text, last_name text, email text, phone text, tags text[],
               source text, contact_type text, partnership_type text, pipelines jsonb,
               brand text, created_at timestamp with time zone, last_activity_at timestamp with time zone,
               last_open_at timestamp with time zone, last_click_at timestamp with time zone,
               booked_at timestamp with time zone, booking_types text[], client_reasons text[],
               email_allowed boolean, texting_allowed boolean, purchases jsonb,
               lead_devices text[], quiz_archetypes text[])
 language sql
 stable security definer
 set search_path to ''
as $function$
  with r as materialized (select * from public.hub_contact_facts_reference(p_org)),
       n as materialized (select * from public.hub_contact_facts(p_org))
  select 'reference_only'::text, x.* from (select * from r except select * from n) x
  union all
  select 'new_only'::text, x.* from (select * from n except select * from r) x
$function$;
revoke all on function public.hub_contact_facts_drift(uuid) from public, anon, authenticated;
grant execute on function public.hub_contact_facts_drift(uuid) to service_role;
comment on function public.hub_contact_facts_drift(uuid) is
  'hub_256: rows that differ between hub_contact_facts_reference and hub_contact_facts for one org. Zero rows means identical.';

-- d. the proof: every org with a contact, one reference run each. Any difference stops the commit.
do $proof$
declare o record; n_ref bigint; n_new bigint; n_ro bigint; n_no bigint; n_orgs int := 0;
begin
  for o in select distinct c.org_id from public.contacts c where c.org_id is not null order by 1 loop
    with r as materialized (select * from public.hub_contact_facts_reference(o.org_id)),
         n as materialized (select * from public.hub_contact_facts(o.org_id))
    select (select count(*) from r), (select count(*) from n),
           (select count(*) from (select * from r except select * from n) x),
           (select count(*) from (select * from n except select * from r) x)
      into n_ref, n_new, n_ro, n_no;
    if n_ref <> n_new or n_ro <> 0 or n_no <> 0 then
      raise exception 'hub_256: org % differs: reference % rows, new % rows, % only in reference, % only in new; nothing from part 2 was committed',
        o.org_id, n_ref, n_new, n_ro, n_no;
    end if;
    raise notice 'hub_256: org % identical, % rows', o.org_id, n_ref;
    n_orgs := n_orgs + 1;
  end loop;
  raise notice 'hub_256: % orgs compared, all identical', n_orgs;
end
$proof$;

commit;
