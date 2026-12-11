-- 2026-12-10_email_verification_suppress.rollback.sql  (data fix rollback)
--
-- STATUS: PROPOSED 2026-12-10. Undoes 2026-12-10_email_verification_suppress.sql: deletes the Neuro Progeny
-- suppressions rows with source 'email_verification_2026_12_10', and nothing else. Suppressions from any other source
-- (unsubscribes, bounces, complaints, Klaviyo) stay. Touches public.suppressions only.

begin;

do $$
declare v_org uuid; n int;
begin
  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'email_verification_suppress rollback: expected exactly one Neuro Progeny org, found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';

  delete from public.suppressions s
   where s.org_id = v_org and s.channel = 'email' and s.reason = 'manual' and s.source = 'email_verification_2026_12_10';
  get diagnostics n = row_count;
  raise notice 'email_verification_suppress rollback: deleted % suppression row(s)', n;
end $$;

commit;
