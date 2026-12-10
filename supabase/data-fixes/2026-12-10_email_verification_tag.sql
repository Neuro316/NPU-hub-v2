-- 2026-12-10_email_verification_tag.sql  (data fix, not a migration: no schema change)
--
-- STATUS: PROPOSED 2026-12-10 (inbox 019 item 3.2). Not applied anywhere. Apply on its own go, production, one
-- transaction. Rollback: 2026-12-10_email_verification_tag.rollback.sql. Then 2026-12-10_email_verification_suppress.sql.
--
-- PURPOSE: the verifier's result file marks some of the 1,171 unsent Dec 9 addresses bad. This tags every Neuro
-- Progeny contact whose address is marked bad with "Email invalid", so a smart list can find them and a leave-out can
-- name them. The tag alone does not stop Thursday's sends (the rows are already prepared, and a leave-out applies only
-- at prepare): the suppress file does that, at the gate.
--
-- INPUT, pasted by the coordinator into the INSERT below before running (this committed file holds no address):
--   one row per line of the verifier's file, ('<email>', '<result>'), where <email> is the address exactly as exported
--   and <result> is the verifier's status word for it. The columns the coordinator must supply are therefore
--   email and result. Matching is on lower(btrim(email)) on both sides. The placeholder row must be removed.
--
-- WHICH RESULTS ARE BAD: v_bad below. Recommended for Shane to rule (report 029 section 3): everything that is not a
-- confirmed deliverable address. That is invalid / undeliverable, disposable, unknown, spamtrap, abuse, do_not_mail,
-- and risky, catch-all / accept-all. v_good is what may still be sent. A result in neither list stops the file, so a
-- verifier with other words is read before anything is written. If Shane keeps catch-all, move it from v_bad to v_good.
--
-- WRITES: contacts.tags only, one tag appended ("Email invalid") on each matched contact that does not carry it.
-- Contacts not merged (merged_into_id is null); archived contacts too, so a later restore keeps the mark.
-- app.suppress_enrollment_trigger is set for this transaction, as in 2026-12-04_cyy_dec9_hook_split.sql, and the same
-- trigger allow-list guard runs. trg_updated_at bumps updated_at on the tagged rows.
--
-- GUARDS (each raises): the org is not exactly one; the placeholder row is still there; the row count is not
-- v_expected; a result word is in neither list; one address has two different results; any contact in the org already
-- carries "Email invalid" (so the rollback can remove it from everyone); an active campaign route listens for the
-- tag; an enabled UPDATE trigger on contacts is not one this file has read.
-- NOTICE: rows read, bad addresses, contacts tagged, bad addresses with no contact.

begin;

select set_config('app.suppress_enrollment_trigger', 'on', true);

create temp table email_verification_result (email text not null, result text not null) on commit drop;

insert into email_verification_result (email, result) values
-- PASTE the verifier's rows here, one per line, ('<email>', '<result>'), and delete the placeholder line below.
  ('REPLACE_ME', 'REPLACE_ME')
;

do $$
declare
  v_org uuid; n int; v_bad_txt text;
  v_expected int := 1171;   -- the export SELECT's row count (report 029 section 3.3); set it to the file's row count
  v_bad  text[] := array['invalid', 'undeliverable', 'disposable', 'unknown', 'spamtrap', 'abuse', 'do_not_mail',
                         'risky', 'catch-all', 'catch_all', 'catchall', 'accept-all', 'accept_all'];
  v_good text[] := array['valid', 'deliverable', 'ok'];
  v_rows int; v_addrs int; v_tagged int; v_nocontact int;
begin
  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'email_verification_tag: expected exactly one Neuro Progeny org, found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';

  if exists (select 1 from email_verification_result where email = 'REPLACE_ME') then
    raise exception 'email_verification_tag: the placeholder row is still in the input; paste the verifier rows and remove it';
  end if;
  select count(*) into v_rows from email_verification_result;
  if v_rows <> v_expected then raise exception 'email_verification_tag: % input row(s), expected %', v_rows, v_expected; end if;

  select string_agg(distinct lower(btrim(result)), ', ') into v_bad_txt from email_verification_result
   where not (lower(btrim(result)) = any (v_bad) or lower(btrim(result)) = any (v_good));
  if v_bad_txt is not null then raise exception 'email_verification_tag: result word(s) in neither list: %; rule on them first', v_bad_txt; end if;

  select count(*) into n from (select lower(btrim(email)) from email_verification_result
                                group by 1 having count(distinct lower(btrim(result))) > 1) d;
  if n <> 0 then raise exception 'email_verification_tag: % address(es) have two different results', n; end if;

  select count(*) into n from public.contacts c where c.org_id = v_org and 'Email invalid' = any (coalesce(c.tags, '{}'));
  if n <> 0 then raise exception 'email_verification_tag: % contact(s) already carry "Email invalid"; stop and look', n; end if;

  select count(*) into n from public.campaign_routes r where r.org_id = v_org and r.active and r.source_key ilike 'tag:email%invalid%';
  if n <> 0 then raise exception 'email_verification_tag: % active campaign route(s) listen for the tag', n; end if;

  select string_agg(t.tgname, ', ' order by t.tgname) into v_bad_txt
    from pg_trigger t
   where t.tgrelid = 'public.contacts'::regclass and not t.tgisinternal and t.tgenabled <> 'D' and (t.tgtype & 16) <> 0
     and t.tgname not in ('trg_contact_tag_change', 'hub_contacts_entry_events', 'hub_contacts_legacy_pipeline_write',
                          'trg_updated_at', 'trg_pipeline_timeline', 'trg_outreach_score');
  if v_bad_txt is not null then raise exception 'email_verification_tag: contacts has an UPDATE trigger this file has not read: %', v_bad_txt; end if;

  create temp table email_verification_bad on commit drop as
    select distinct lower(btrim(email)) as address from email_verification_result
     where lower(btrim(result)) = any (v_bad) and btrim(email) <> '';
  select count(*) into v_addrs from email_verification_bad;

  update public.contacts c set tags = coalesce(c.tags, '{}') || array['Email invalid']
   where c.org_id = v_org and c.merged_into_id is null
     and lower(btrim(c.email)) in (select address from email_verification_bad);
  get diagnostics v_tagged = row_count;

  select count(*) into v_nocontact from email_verification_bad x
   where not exists (select 1 from public.contacts c where c.org_id = v_org and c.merged_into_id is null and lower(btrim(c.email)) = x.address);

  select count(*) into n from public.entry_events e where e.created_at = now();
  if n <> 0 then raise exception 'email_verification_tag: % entry_events row(s) were queued by this transaction', n; end if;

  raise notice 'email_verification_tag: % row(s) read, % bad address(es), % contact(s) tagged, % bad address(es) with no contact',
    v_rows, v_addrs, v_tagged, v_nocontact;
end $$;

commit;
