-- 2026-12-10_email_verification_tag.rollback.sql  (data fix rollback)
--
-- STATUS: PROPOSED 2026-12-10, revised (inbox 020). Undoes 2026-12-10_email_verification_tag.sql: removes the tags
-- "Email invalid" and "Email unverified" from every Neuro Progeny contact. Safe because the apply refuses to run when
-- anyone already carries either tag. Touches contacts.tags only; keeps the order of the other tags.
-- Run the hold and suppress rollbacks first if those files ran: they find their rows by these tags.

begin;

select set_config('app.suppress_enrollment_trigger', 'on', true);

do $$
declare v_org uuid; n int;
begin
  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'email_verification_tag rollback: expected exactly one Neuro Progeny org, found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';

  update public.contacts c
     set tags = array(select t.tag from unnest(c.tags) with ordinality t(tag, i)
                       where t.tag not in ('Email invalid', 'Email unverified') order by t.i)
   where c.org_id = v_org and coalesce(c.tags, '{}') && array['Email invalid', 'Email unverified'];
  get diagnostics n = row_count;

  if exists (select 1 from public.contacts c where c.org_id = v_org and coalesce(c.tags, '{}') && array['Email invalid', 'Email unverified']) then
    raise exception 'email_verification_tag rollback: a contact still carries one of the tags';
  end if;
  raise notice 'email_verification_tag rollback: removed "Email invalid" and "Email unverified" from % contact(s)', n;
end $$;

commit;
