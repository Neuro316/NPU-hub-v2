-- 2026-12-10_email_verification_tag.sql  (data fix, not a migration: no schema change)
--
-- STATUS: PROPOSED 2026-12-10, revised for Shane's three-way ruling (inbox 020). Not applied anywhere. Apply on its
-- own go, production, one transaction. Rollback: 2026-12-10_email_verification_tag.rollback.sql. Apply order: report
-- 030 section 6.
--
-- PURPOSE: NeverBounce checked the unsent Dec 9 addresses (job 39135572). Shane ruled three ways on its result words:
--   send:  valid, accept_all_unverifiable                   (v_good: not in the input, nothing written)
--   bad:   invalid, disposable                              (v_bad: tag "Email invalid"; the suppress file then suppresses them)
--   hold:  unknown                                          (v_hold: tag "Email unverified"; the hold file then holds their rows)
-- Any other result word stops the file, so nothing is written on a word nobody has ruled on.
--
-- INPUT, pasted by the coordinator into the INSERT below before running (this committed file holds no address): only
-- the rows NOT to be sent, 236 of them (43 invalid, 1 disposable, 192 unknown), one per line as ('<email>', '<result>'),
-- with <result> exactly as NeverBounce's file gives it. Remove the placeholder row. Matching is on lower(btrim(email))
-- on both sides, Neuro Progeny contacts not merged (archived ones too, so a later restore keeps the mark).
--
-- WRITES: contacts.tags only. One tag appended per matched contact: "Email invalid" for a bad address, "Email
-- unverified" for a held one. app.suppress_enrollment_trigger is set for this transaction, as in
-- 2026-12-04_cyy_dec9_hook_split.sql, and the same trigger allow-list guard runs. trg_updated_at bumps updated_at on
-- the tagged rows.
--
-- GUARDS (each raises): the org is not exactly one; the placeholder row is still there; the row count is not
-- v_expected; a result word is in none of the three lists; one address has two different results; any contact in the
-- org already carries either tag (so the rollback can remove both from everyone); an active campaign route listens for
-- either tag; an enabled UPDATE trigger on contacts is not one this file has read; the write queued an entry event.
-- NOTICE: rows read, addresses per class, contacts tagged per tag, addresses with no contact.
--
-- READ-BACK (after commit; expected 44 bad and 192 held addresses, contacts may be more where two share an address):
--   select t.tag, count(*) as contacts, count(distinct lower(btrim(c.email))) as addresses
--     from public.contacts c cross join lateral unnest(c.tags) t(tag)
--     join public.organizations o on o.id = c.org_id and o.slug = 'neuro-progeny'
--    where t.tag in ('Email invalid', 'Email unverified') group by t.tag order by t.tag;

begin;

select set_config('app.suppress_enrollment_trigger', 'on', true);

create temp table email_verification_result (email text not null, result text not null) on commit drop;

insert into email_verification_result (email, result) values
-- PASTE the 236 rows not to be sent here, one per line, ('<email>', '<result>'), and delete the placeholder line below.
  ('REPLACE_ME', 'REPLACE_ME')
;

do $$
declare
  v_org uuid; n int; v_txt text;
  v_expected int := 236;   -- 43 invalid + 1 disposable + 192 unknown (inbox 020)
  v_good text[] := array['valid', 'accept_all_unverifiable'];
  v_bad  text[] := array['invalid', 'disposable'];
  v_hold text[] := array['unknown'];
  v_rows int; v_bad_addrs int; v_hold_addrs int; v_bad_tagged int; v_hold_tagged int; v_nocontact int;
begin
  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'email_verification_tag: expected exactly one Neuro Progeny org, found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';

  if exists (select 1 from email_verification_result where email = 'REPLACE_ME') then
    raise exception 'email_verification_tag: the placeholder row is still in the input; paste the rows and remove it';
  end if;
  select count(*) into v_rows from email_verification_result;
  if v_rows <> v_expected then raise exception 'email_verification_tag: % input row(s), expected %', v_rows, v_expected; end if;

  select string_agg(distinct lower(btrim(result)), ', ') into v_txt from email_verification_result
   where not (lower(btrim(result)) = any (v_good || v_bad || v_hold));
  if v_txt is not null then raise exception 'email_verification_tag: result word(s) nobody has ruled on: %', v_txt; end if;

  select count(*) into n from (select lower(btrim(email)) from email_verification_result
                                group by 1 having count(distinct lower(btrim(result))) > 1) d;
  if n <> 0 then raise exception 'email_verification_tag: % address(es) have two different results', n; end if;

  select count(*) into n from public.contacts c
   where c.org_id = v_org and coalesce(c.tags, '{}') && array['Email invalid', 'Email unverified'];
  if n <> 0 then raise exception 'email_verification_tag: % contact(s) already carry "Email invalid" or "Email unverified"; stop and look', n; end if;

  select count(*) into n from public.campaign_routes r
   where r.org_id = v_org and r.active and (r.source_key ilike 'tag:email%invalid%' or r.source_key ilike 'tag:email%unverified%');
  if n <> 0 then raise exception 'email_verification_tag: % active campaign route(s) listen for either tag', n; end if;

  select string_agg(t.tgname, ', ' order by t.tgname) into v_txt
    from pg_trigger t
   where t.tgrelid = 'public.contacts'::regclass and not t.tgisinternal and t.tgenabled <> 'D' and (t.tgtype & 16) <> 0
     and t.tgname not in ('trg_contact_tag_change', 'hub_contacts_entry_events', 'hub_contacts_legacy_pipeline_write',
                          'trg_updated_at', 'trg_pipeline_timeline', 'trg_outreach_score');
  if v_txt is not null then raise exception 'email_verification_tag: contacts has an UPDATE trigger this file has not read: %', v_txt; end if;

  create temp table email_verification_bad on commit drop as
    select distinct lower(btrim(email)) as address from email_verification_result
     where lower(btrim(result)) = any (v_bad) and btrim(email) <> '';
  create temp table email_verification_hold on commit drop as
    select distinct lower(btrim(email)) as address from email_verification_result
     where lower(btrim(result)) = any (v_hold) and btrim(email) <> '';
  select count(*) into v_bad_addrs from email_verification_bad;
  select count(*) into v_hold_addrs from email_verification_hold;

  update public.contacts c set tags = coalesce(c.tags, '{}') || array['Email invalid']
   where c.org_id = v_org and c.merged_into_id is null
     and lower(btrim(c.email)) in (select address from email_verification_bad);
  get diagnostics v_bad_tagged = row_count;

  update public.contacts c set tags = coalesce(c.tags, '{}') || array['Email unverified']
   where c.org_id = v_org and c.merged_into_id is null
     and lower(btrim(c.email)) in (select address from email_verification_hold);
  get diagnostics v_hold_tagged = row_count;

  select count(*) into v_nocontact from (select address from email_verification_bad union select address from email_verification_hold) x
   where not exists (select 1 from public.contacts c where c.org_id = v_org and c.merged_into_id is null and lower(btrim(c.email)) = x.address);

  select count(*) into n from public.entry_events e where e.created_at = now();
  if n <> 0 then raise exception 'email_verification_tag: % entry_events row(s) were queued by this transaction', n; end if;

  raise notice 'email_verification_tag: % row(s) read; % bad address(es), % contact(s) tagged "Email invalid"; % held address(es), % contact(s) tagged "Email unverified"; % address(es) with no contact',
    v_rows, v_bad_addrs, v_bad_tagged, v_hold_addrs, v_hold_tagged, v_nocontact;
end $$;

commit;
