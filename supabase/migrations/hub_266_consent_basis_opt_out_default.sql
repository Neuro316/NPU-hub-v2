-- hub_266_consent_basis_opt_out_default.sql
--
-- STATUS: APPLIED 2026-12-16 by the Hub chat on Shane's go (about 10:25 AM CST): nonprod (cpasntagxhxitavivwlb), then
-- production (htfrfaxlcuyawtlztxxm), each followed by NOTIFY pgrst and a read-back: consent_events_basis_check includes
-- opt_out_default, one ledger row named hub_266_consent_basis_opt_out_default, 0 opt_out_default rows at the time.
-- Hub band (200+): hub_264 (booking attendance, PR 147) and hub_265 (mail Message-ID) are taken; this is hub_266. pf_ names are the platform's and are not a collision (ruling 2026-10-04).
--
-- WHY: Shane's ruling, Dec 16 2026 9:47 AM CST: "anyone that comes into the hub moving forward or is from klayvio has consent to
-- send emails to unless they specifically chose not to be contacted." Every intake path now records one email marketing grant
-- through public.record_consent with basis 'opt_out_default' (src/lib/marketing/opt-out-default.ts). consent_events.basis has a
-- CHECK that does not list it, so record_consent refuses the row until this runs. The app code logs that refusal and carries on,
-- so shipping the code before this file is safe: nothing breaks, new contacts just stay "never chose" (which Compose Email allows).
--
-- WHAT CHANGES: one CHECK constraint, consent_events_basis_check, gains one value. No row is read or written. No function changes
-- (record_consent, consent_state and gate_check are byte for byte as they are). Campaign sends are unaffected: a new contact
-- with an opt_out_default grant reads as marketing_granted, exactly as any other grant does. See the QUESTION in the report.
--
-- READ FIRST: the guard below refuses to run unless the current constraint is the hub_225 one (lists existing_relationship, lacks
-- opt_out_default).
--
-- READ-BACK:
--   select pg_get_constraintdef(oid) from pg_constraint where conname = 'consent_events_basis_check';   -- contains 'opt_out_default'
--   select count(*) from supabase_migrations.schema_migrations where name = 'hub_266_consent_basis_opt_out_default';  -- 1
--
-- ROLLBACK: supabase/rollbacks/hub_266_consent_basis_opt_out_default.rollback.sql

begin;

do $$
declare d text;
begin
  select pg_get_constraintdef(c.oid) into d from pg_constraint c
   where c.conname = 'consent_events_basis_check' and c.conrelid = 'public.consent_events'::regclass;
  if d is null or d not like '%existing_relationship%' or d like '%opt_out_default%' then
    raise exception 'hub_266: consent_events_basis_check is not the hub_225 definition: %', coalesce(d, 'missing');
  end if;
end $$;

alter table public.consent_events drop constraint consent_events_basis_check;
alter table public.consent_events add constraint consent_events_basis_check
  check (basis in ('express_consent','existing_business_relationship','existing_relationship','opt_out_default','transactional',
                   'unsubscribe','stop','bounce','complaint','admin'));

commit;
