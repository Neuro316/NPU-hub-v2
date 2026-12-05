-- 2026-12-04_cyy_dec9_hook_split.rollback.sql  (data fix rollback)
--
-- STATUS: PROPOSED 2026-12-04. Undoes 2026-12-04_cyy_dec9_hook_split.sql. Run on its own go, as one transaction.
--
-- Removes the six tags email_dec9_h0, email_dec9_h1, email_dec9_h4, email_dec9_h5, email_dec9_h6 and email_dec9_h7 from contacts.tags
-- of every Neuro Progeny contact that carries one. Touches no other tag and no other column. Removing a tag raises no
-- entry event (only added tags do), and app.suppress_enrollment_trigger is set anyway. trg_updated_at bumps
-- contacts.updated_at on each changed row. Reports how many contacts it changed and how many tags it removed.

begin;

select set_config('app.suppress_enrollment_trigger', 'on', true);

do $$
declare v_org uuid; n int; v_tags int; v_rows int;
begin
  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'cyy_dec9_hook_split rollback: expected exactly one Neuro Progeny org (slug neuro-progeny), found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';

  select coalesce(sum((select count(*) from unnest(c.tags) t(tag)
                        where t.tag in ('email_dec9_h0', 'email_dec9_h1', 'email_dec9_h4', 'email_dec9_h5', 'email_dec9_h6', 'email_dec9_h7'))), 0)
    into v_tags
    from public.contacts c
   where c.org_id = v_org and c.tags && array['email_dec9_h0', 'email_dec9_h1', 'email_dec9_h4', 'email_dec9_h5', 'email_dec9_h6', 'email_dec9_h7'];

  update public.contacts c
     set tags = array(select t.tag from unnest(c.tags) with ordinality t(tag, i)
                       where t.tag not in ('email_dec9_h0', 'email_dec9_h1', 'email_dec9_h4', 'email_dec9_h5', 'email_dec9_h6', 'email_dec9_h7')
                       order by t.i)
   where c.org_id = v_org and c.tags && array['email_dec9_h0', 'email_dec9_h1', 'email_dec9_h4', 'email_dec9_h5', 'email_dec9_h6', 'email_dec9_h7'];
  get diagnostics v_rows = row_count;

  select count(*) into n from public.contacts c
   where c.org_id = v_org and c.tags && array['email_dec9_h0', 'email_dec9_h1', 'email_dec9_h4', 'email_dec9_h5', 'email_dec9_h6', 'email_dec9_h7'];
  if n <> 0 then raise exception 'cyy_dec9_hook_split rollback: % contact(s) still carry a split tag', n; end if;

  raise notice 'cyy_dec9_hook_split rollback: removed % tag(s) from % contact(s)', v_tags, v_rows;
end $$;

commit;
