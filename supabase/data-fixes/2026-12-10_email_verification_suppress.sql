-- 2026-12-10_email_verification_suppress.sql  (data fix, not a migration: no schema change)
--
-- STATUS: PROPOSED 2026-12-10 (inbox 019 item 3; inbox 020: unchanged in what it writes). Not applied anywhere. Apply
-- on its own go, production, one transaction, AFTER 2026-12-10_email_verification_tag.sql. Rollback:
-- 2026-12-10_email_verification_suppress.rollback.sql.
--
-- SCOPE (Shane's ruling, inbox 020): only the addresses tagged "Email invalid" (NeverBounce invalid and disposable,
-- 44 expected). The 192 "Email unverified" addresses are NOT suppressed: they are held on the five broadcasts' rows
-- only (2026-12-10_cyy_dec9_hold_unverified.sql), so other email to them is not blocked. The one role address Shane
-- allowed a suppression for is suppressed by 2026-12-10_cyy_dec9_leave_out.sql, from its pasted input, with that
-- file's own source.
--
-- PURPOSE: this is what keeps a bad address out of Thursday's sends. The Dec 9 rows are already prepared, a leave-out
-- applies only at prepare, and a paused broadcast cannot be edited (report 029 section 3.1). public.gate_check runs
-- again for every row before it is claimed, and it denies an address with an active suppression
-- (suppressed_manual), so each bad address is suppressed here. A pending row for it is then denied at send time, with
-- the reason in send_log, and nothing is claimed or sent. The same holds for the 69 re-queued rows and for any later
-- send to the address.
--
-- SOURCE: the addresses of the Neuro Progeny contacts tagged "Email invalid" by the tag file, lower(btrim(email)), not
-- merged. No address appears in this file.
--
-- WRITES: public.suppressions only, one row per distinct bad address: channel email, scope all, reason manual (the
-- allowed reason for a staff-made suppression; hub_211), source 'email_verification_2026_12_10'. An address that
-- already has an active manual suppression is left as it is (the unique index suppressions_active). Nothing else.
--
-- GUARDS: the org is not exactly one; no contact carries "Email invalid" (the tag file has not run); a row with this
-- source already exists (run the rollback first).
-- NOTICE: addresses suppressed, addresses already suppressed for another reason (still denied by the gate either way).

begin;

do $$
declare v_org uuid; n int; v_new int; v_other int; v_addrs int;
begin
  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'email_verification_suppress: expected exactly one Neuro Progeny org, found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';

  select count(*) into n from public.contacts c where c.org_id = v_org and 'Email invalid' = any (coalesce(c.tags, '{}'));
  if n = 0 then raise exception 'email_verification_suppress: no contact carries "Email invalid"; run the tag file first'; end if;

  select count(*) into n from public.suppressions s where s.org_id = v_org and s.source = 'email_verification_2026_12_10';
  if n <> 0 then raise exception 'email_verification_suppress: % row(s) from this source already exist; run the rollback first', n; end if;

  create temp table email_verification_addr on commit drop as
    select distinct lower(btrim(c.email)) as address from public.contacts c
     where c.org_id = v_org and c.merged_into_id is null and 'Email invalid' = any (coalesce(c.tags, '{}'))
       and btrim(coalesce(c.email, '')) <> '';
  select count(*) into v_addrs from email_verification_addr;

  select count(*) into v_other from email_verification_addr a
   where exists (select 1 from public.suppressions s where s.org_id = v_org and s.channel = 'email' and s.address = a.address
                   and s.lifted_at is null and s.reason <> 'manual');

  insert into public.suppressions (org_id, channel, address, scope, reason, source)
  select v_org, 'email', a.address, 'all', 'manual', 'email_verification_2026_12_10' from email_verification_addr a
  on conflict do nothing;
  get diagnostics v_new = row_count;

  raise notice 'email_verification_suppress: % bad address(es), % suppressed now, % of them also suppressed for another reason already',
    v_addrs, v_new, v_other;
end $$;

commit;
