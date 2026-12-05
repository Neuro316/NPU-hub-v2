-- 2026-12-04_cyy_dec9_hook_split.sql  (data fix, not a migration: no schema change)
--
-- STATUS: PROPOSED 2026-12-04. Not applied anywhere. Apply on its own go: nonprod (cpasntagxhxitavivwlb) first, then
-- production (htfrfaxlcuyawtlztxxm), unchanged. Rollback: 2026-12-04_cyy_dec9_hook_split.rollback.sql.
--
-- PURPOSE: the Dec 9 Choose Your Year email goes out in five versions (hooks H0, H1, H7, H5, H6), one per fixed random
-- group (Reference, the approved Dec 9 email copy v3 of 2026-12-05, test design item 1). Smart lists cannot draw a
-- random fifth, so each contact in the group set gets one tag, and five smart lists (CYY Dec 9 H0, H1, H7, H5, H6)
-- pick the groups up:
--   tags any [SNW]; has_email is true; tags any [email_dec9_hX].
--
-- GROUP SET: Neuro Progeny org (slug neuro-progeny, name Neuro Progeny, exactly one), contacts not merged
-- (merged_into_id is null), not archived (archived_at is null), carrying SNW in tags or auto_tags (the smart list
-- field "tags" reads both, hub_contact_facts), with a non-empty email. Consent, suppression and the exclude list are
-- NOT part of the set: the gate and the broadcast handle those, so the split does not move when consent changes.
--
-- THE GROUP comes from the address, not the contact id, so two contacts sharing one inbox always land in the same
-- group and can never get two versions:
--   k = md5(lower(btrim(email)))                          32 hex characters
--   n = ('x' || left(k, 8))::bit(32)::bigint              the first 8 hex characters as an unsigned number, 0 .. 4294967295
--   group = n % 5                                         0 h0, 1 h1, 2 h7, 3 h5, 4 h6
-- 'x' || hex is Postgres's bit-string literal; bit(32) to bigint pads on the left with zeros, so n is never negative.
-- md5 of text hashes its UTF-8 bytes, so the same address gives the same group on any Postgres. The one locale
-- dependency is lower() on non-ASCII letters; an all-ASCII address (every address the gate treats as valid in
-- practice) is lowered the same everywhere. The known-answer check below proves the arithmetic on the server before
-- anything is written: the expected groups were computed outside Postgres (Node crypto md5, parseInt(hex8, 16) % 5).
--
-- WRITES: exactly one tag appended to contacts.tags for each contact in the group set: email_dec9_h0, email_dec9_h1,
-- email_dec9_h7, email_dec9_h5 or email_dec9_h6. No other tag, no other column. (Not the hook: prefix, which is
-- Ingest's attribution tag.) No email address and no contact id appears in this file.
--
-- SENDS AND ENROLS NOTHING. app.suppress_enrollment_trigger is set for this transaction. Both tag triggers honour it:
--   handle_contact_tag_change (075; AFTER UPDATE OF tags) acts only on tags in stripe_product_tag_map with
--     creates_participant, which these are not, and exits at once under the flag;
--   hub_contacts_entry_events (hub_212; statement level) would raise tag:email-dec9-hX only if an active route
--     listened for it (none does; asserted below) and exits at once under the flag.
-- hub_contacts_legacy_pipeline_write (hub_229) fires only on pipeline_id or pipeline_stage. trg_pipeline_timeline was
-- dropped by hub_229 (absent on both) and wrote only on a stage change. trg_contact_identity is BEFORE INSERT.
-- trg_outreach_score (BEFORE, UPDATE OF the four outreach score columns) sets outreach_total_score only and does not fire on a tags-only update.
-- SIDE EFFECT, stated: trg_updated_at bumps contacts.updated_at on every tagged row, so those contacts sort first in
-- the CRM contacts list (default sort updated_at) until others are edited. Nothing in src reads updated_at as a sync
-- watermark for contacts.
--
-- GUARDS (each raises, so nothing is written): the org is not exactly one; the known-answer check fails; an enabled
-- UPDATE trigger on contacts is not one of the six the guard lists (named above); an active campaign route listens
-- for an email_dec9 tag; any contact in the org already carries an email_dec9_ tag (tags or auto_tags); any contact would
-- get other than exactly one tag; after the write, any group-set contact has other than exactly one email_dec9_ tag,
-- any contact outside the set has one, or any entry_events row was queued by this transaction.
-- NOTICE before commit: contacts per group and the total.
--
-- READ-BACK (after commit):
--   select t.tag, count(*) from public.contacts c cross join lateral unnest(c.tags) t(tag)
--    join public.organizations g on g.id = c.org_id and g.slug = 'neuro-progeny'
--    where t.tag like 'email\_dec9\_%' group by t.tag order by t.tag;

begin;

select set_config('app.suppress_enrollment_trigger', 'on', true);

do $$
declare
  v_org uuid; n int; v_bad text;
  v_total int; v_h0 int; v_h1 int; v_h7 int; v_h5 int; v_h6 int;
begin
  -- the org, exactly one, as hub_253 resolves it
  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'cyy_dec9_hook_split: expected exactly one Neuro Progeny org (slug neuro-progeny), found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';

  -- known-answer check of the group arithmetic (expected values computed outside Postgres)
  select string_agg(format('%s gave %s, expected %s', x.addr, (('x' || left(md5(lower(btrim(x.addr))), 8))::bit(32)::bigint % 5), x.want), '; ')
    into v_bad
    from (values ('a@example.com', 1), ('  B@Example.COM ', 1), ('c@example.org', 3), ('d@example.net', 4),
                 ('f@example.com', 4), ('zz@example.com', 2), ('x1@example.com', 0)) as x(addr, want)
   where (('x' || left(md5(lower(btrim(x.addr))), 8))::bit(32)::bigint % 5) <> x.want;
  if v_bad is not null then raise exception 'cyy_dec9_hook_split: the group arithmetic differs on this server: %', v_bad; end if;

  -- every enabled UPDATE trigger on contacts must be one this file has read
  select string_agg(t.tgname, ', ' order by t.tgname) into v_bad
    from pg_trigger t
   where t.tgrelid = 'public.contacts'::regclass and not t.tgisinternal and t.tgenabled <> 'D' and (t.tgtype & 16) <> 0
     and t.tgname not in ('trg_contact_tag_change', 'hub_contacts_entry_events', 'hub_contacts_legacy_pipeline_write',
                          'trg_updated_at', 'trg_pipeline_timeline', 'trg_outreach_score');
  if v_bad is not null then raise exception 'cyy_dec9_hook_split: contacts has an UPDATE trigger this file has not read: %', v_bad; end if;

  -- no campaign route listens for these tags
  select count(*) into n from public.campaign_routes r where r.org_id = v_org and r.active and r.source_key like 'tag:email-dec9%';
  if n <> 0 then raise exception 'cyy_dec9_hook_split: % active campaign route(s) listen for an email_dec9 tag', n; end if;

  -- nobody carries an email_dec9_ tag yet
  select count(*) into n from public.contacts c
   where c.org_id = v_org and exists (select 1 from unnest(coalesce(c.tags, '{}') || coalesce(c.auto_tags, '{}')) t(tag) where t.tag like 'email\_dec9\_%');
  if n <> 0 then raise exception 'cyy_dec9_hook_split: % contact(s) already carry an email_dec9_ tag; run the rollback first or stop', n; end if;

  -- the group set and each contact's one tag
  create temp table cyy_split on commit drop as
    select c.id,
           (array['email_dec9_h0', 'email_dec9_h1', 'email_dec9_h7', 'email_dec9_h5', 'email_dec9_h6'])
             [1 + (('x' || left(md5(lower(btrim(c.email))), 8))::bit(32)::bigint % 5)::int] as tag
      from public.contacts c
     where c.org_id = v_org and c.merged_into_id is null and c.archived_at is null
       and 'SNW' = any (coalesce(c.tags, '{}') || coalesce(c.auto_tags, '{}'))
       and btrim(coalesce(c.email, '')) <> '';
  select count(*) into n from cyy_split where tag is null;
  if n <> 0 then raise exception 'cyy_dec9_hook_split: % contact(s) got no group', n; end if;
  select count(*) into n from (select id from cyy_split group by id having count(*) <> 1) d;
  if n <> 0 then raise exception 'cyy_dec9_hook_split: % contact(s) would get more than one tag', n; end if;

  -- the write: one tag appended, nothing else
  update public.contacts c set tags = coalesce(c.tags, '{}') || array[s.tag]
    from cyy_split s where c.id = s.id and c.org_id = v_org;
  get diagnostics n = row_count;
  if n <> (select count(*) from cyy_split) then raise exception 'cyy_dec9_hook_split: updated % rows, expected %', n, (select count(*) from cyy_split); end if;

  -- checks before commit
  select count(*) into n from cyy_split s join public.contacts c on c.id = s.id
   where (select count(*) from unnest(c.tags) t(tag) where t.tag like 'email\_dec9\_%') <> 1
      or not (s.tag = any (c.tags));
  if n <> 0 then raise exception 'cyy_dec9_hook_split: % group-set contact(s) do not carry exactly their one email_dec9_ tag', n; end if;
  select count(*) into n from public.contacts c
   where c.org_id = v_org and c.id not in (select id from cyy_split)
     and exists (select 1 from unnest(coalesce(c.tags, '{}')) t(tag) where t.tag like 'email\_dec9\_%');
  if n <> 0 then raise exception 'cyy_dec9_hook_split: % contact(s) outside the group set carry an email_dec9_ tag', n; end if;
  select count(*) into n from public.entry_events e where e.created_at = now();
  if n <> 0 then raise exception 'cyy_dec9_hook_split: % entry_events row(s) were queued by this transaction', n; end if;

  select count(*), count(*) filter (where tag = 'email_dec9_h0'), count(*) filter (where tag = 'email_dec9_h1'),
         count(*) filter (where tag = 'email_dec9_h7'), count(*) filter (where tag = 'email_dec9_h5'),
         count(*) filter (where tag = 'email_dec9_h6')
    into v_total, v_h0, v_h1, v_h7, v_h5, v_h6 from cyy_split;
  raise notice 'cyy_dec9_hook_split: h0 %, h1 %, h7 %, h5 %, h6 %, total % contacts tagged', v_h0, v_h1, v_h7, v_h5, v_h6, v_total;
end $$;

commit;
