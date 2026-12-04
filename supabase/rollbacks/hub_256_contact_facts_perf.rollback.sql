-- hub_256_contact_facts_perf.rollback.sql
--
-- Rollback for supabase/migrations/hub_256_contact_facts_perf.sql. One transaction, on the project hub_256 was
-- applied to. STATUS: NOT RUN. The migration is applied on nonprod (cpasntagxhxitavivwlb) 2026-12-03 4:32 PM CST,
-- ledger version 20261203223219, and on production (htfrfaxlcuyawtlztxxm) 2026-12-03 4:36 PM CST, ledger version
-- 20261203223612.
--
-- WHAT IT DOES, in this order:
--   1. Stops (changes nothing) unless hub_contact_facts, hub_contact_facts_reference and hub_contact_facts_drift all
--      exist, and the reference's result columns are the hub_229 list.
--   2. Restores public.hub_contact_facts to the reference body exactly: create or replace with the reference's prosrc
--      and result type, language sql, stable, security definer, search_path ''. create or replace keeps the owner
--      and grants; they are restated as hub_229 set them (execute for service_role only).
--   3. Drops hub_contact_facts_drift, then hub_contact_facts_reference.
--   4. Drops only the hub_256_ index (hub_256_profiles_email_norm). public.profiles is shared with the University:
--      drop index takes a brief ACCESS EXCLUSIVE lock on profiles, held to the commit, which comes right after.
--      lock_timeout 5s: if profiles is busy the rollback fails cleanly and can be rerun.
--   5. Deletes the ledger row.
-- It touches no helper function (hub_current_client_reasons, hub_email_marketing_allowed, hub_texting_allowed,
-- hub_contact_has_real_dnc, hub_contact_is_blocked_test_record, consent_state, hub_resolve_contact,
-- hub_contact_family) and no data.
--
-- READ-BACK after the rollback:
--   select md5(prosrc) from pg_proc where oid = 'public.hub_contact_facts(uuid)'::regprocedure;   -- the md5 recorded before hub_256
--   select to_regprocedure('public.hub_contact_facts_reference(uuid)'), to_regprocedure('public.hub_contact_facts_drift(uuid)');  -- both null
--   select to_regclass('public.hub_256_profiles_email_norm');                                       -- null
--   select p.prosecdef, p.provolatile, p.proconfig, p.proacl from pg_proc p
--    where p.oid = 'public.hub_contact_facts(uuid)'::regprocedure;                                  -- t, s, {search_path=""}, service_role only
--   select count(*) from supabase_migrations.schema_migrations where name = 'hub_256_contact_facts_perf';  -- 0

begin;
set local lock_timeout = '5s';

do $rb$
declare
  c_expected constant text := 'contact_id uuid, first_name text, last_name text, email text, phone text, tags text[], '
    'source text, contact_type text, partnership_type text, pipelines jsonb, brand text, '
    'created_at timestamp with time zone, last_activity_at timestamp with time zone, '
    'last_open_at timestamp with time zone, last_click_at timestamp with time zone, '
    'booked_at timestamp with time zone, booking_types text[], client_reasons text[], email_allowed boolean, '
    'texting_allowed boolean, purchases jsonb, lead_devices text[], quiz_archetypes text[]';
  v_cols text; v_src text; v_res text;
begin
  if to_regprocedure('public.hub_contact_facts(uuid)') is null
     or to_regprocedure('public.hub_contact_facts_reference(uuid)') is null
     or to_regprocedure('public.hub_contact_facts_drift(uuid)') is null then
    raise exception 'hub_256 rollback: hub_contact_facts, hub_contact_facts_reference and hub_contact_facts_drift must all exist; nothing was changed';
  end if;
  select string_agg(u.n || ' ' || format_type(u.t, null), ', ' order by u.i) into v_cols
    from pg_proc x,
         unnest(x.proargnames, x.proallargtypes::oid[], x.proargmodes::text[]) with ordinality as u(n, t, m, i)
   where x.oid = 'public.hub_contact_facts_reference(uuid)'::regprocedure and u.m = 't';
  if v_cols is distinct from c_expected then
    raise exception E'hub_256 rollback: the reference''s columns differ from hub_229; nothing was changed.\nexpected:  %\nreference: %',
      c_expected, coalesce(v_cols, '(none)');
  end if;

  -- 2. the reference body, exactly, back into hub_contact_facts
  select x.prosrc, pg_get_function_result(x.oid) into v_src, v_res
    from pg_proc x where x.oid = 'public.hub_contact_facts_reference(uuid)'::regprocedure;
  execute format('create or replace function public.hub_contact_facts(p_org uuid) returns %s language sql stable '
                 'security definer set search_path to %L as %L', v_res, '', v_src);
end
$rb$;

revoke all on function public.hub_contact_facts(uuid) from public, anon, authenticated;
grant execute on function public.hub_contact_facts(uuid) to service_role;

-- 3
drop function public.hub_contact_facts_drift(uuid);
drop function public.hub_contact_facts_reference(uuid);

-- 4
drop index if exists public.hub_256_profiles_email_norm;

-- 5
delete from supabase_migrations.schema_migrations where name = 'hub_256_contact_facts_perf';

commit;
