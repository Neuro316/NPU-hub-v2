-- 2026-12-10_email_verification_tag.rollback.sql  (data fix rollback)
--
-- STATUS: PROPOSED 2026-12-10. Undoes 2026-12-10_email_verification_tag.sql: removes the tag "Email invalid" from
-- every Neuro Progeny contact. Safe because the apply refuses to run when anyone already carries that tag. Touches
-- contacts.tags only; keeps the order of the other tags. Run the suppress rollback first if the suppress file ran.

begin;

select set_config('app.suppress_enrollment_trigger', 'on', true);

do $$
declare v_org uuid; n int;
begin
  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'email_verification_tag rollback: expected exactly one Neuro Progeny org, found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';

  update public.contacts c
     set tags = array(select t.tag from unnest(c.tags) with ordinality t(tag, i) where t.tag <> 'Email invalid' order by t.i)
   where c.org_id = v_org and 'Email invalid' = any (coalesce(c.tags, '{}'));
  get diagnostics n = row_count;

  if exists (select 1 from public.contacts c where c.org_id = v_org and 'Email invalid' = any (coalesce(c.tags, '{}'))) then
    raise exception 'email_verification_tag rollback: a contact still carries the tag';
  end if;
  raise notice 'email_verification_tag rollback: removed "Email invalid" from % contact(s)', n;
end $$;

commit;
