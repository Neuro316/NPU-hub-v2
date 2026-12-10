-- 2026-12-10_cyy_dec9_leave_out.sql  (data fix, not a migration: no schema change)
--
-- STATUS: PROPOSED 2026-12-10 (inbox 020 item 4). Not applied anywhere. Apply on its own go, production, one
-- transaction, BEFORE 2026-12-10_cyy_dec9_requeue_429.sql. Rollback: 2026-12-10_cyy_dec9_leave_out.rollback.sql.
--
-- PURPOSE: Shane left two addresses out of the five CYY Dec 9 broadcasts (a staff address and a role address). The
-- staff address gets no suppression: only its one row on these broadcasts changes. The role address may be
-- suppressed as well, and is, when its input row says so.
--
-- INPUT, pasted by the coordinator into the INSERT below before running (this committed file holds no address):
-- exactly the two addresses, one per line, ('<email>', <suppress>), where <suppress> is true for the role address and
-- false for the staff address. Remove the placeholder row. Matching is on lower(btrim(email)) of the row's contact,
-- resolved through merges.
--
-- HOW A ROW IS LEFT OUT: status denied, batch_number 0, message_send_id null, retry_at null. Denied is final (never
-- worked, never released, not open), and batch 0 is outside the send phase entirely, as for the hold
-- (2026-12-10_cyy_dec9_hold_unverified.sql explains, and check RE of scripts/campaigns/broadcast-429-tamper.cjs pins
-- it). The gate's own denials stay at their batch, so "denied at batch 0" is this file's marker and nothing else's.
--
-- WRITES: hub_broadcast_sends (status, batch_number, message_send_id, retry_at, updated_at) on the matched rows, and
-- public.suppressions for the input rows marked true only: channel email, scope all, reason manual, source
-- 'cyy_dec9_leave_out_2026_12_10'. Nothing else.
--
-- GUARDS (each raises): the org is not exactly one; a broadcast name is not exactly one row or is not paused; the
-- placeholder row is still there; the input is not exactly v_expected distinct addresses; an address matches other
-- than exactly one unsent row of the five; a row of the five is already denied at batch 0; a matched person already
-- has a message for that broadcast that went out or may have; a suppression with this source already exists.
-- NOTICE: rows left out, suppressions written.
--
-- READ-BACK (after commit; expected 2 rows, 1 suppression):
--   select b.name, count(*) from public.hub_broadcast_sends r join public.hub_broadcasts b on b.id = r.broadcast_id
--    where b.name like 'CYY Dec 9 H%' and r.status = 'denied' and r.batch_number = 0 group by 1 order by 1;
--   select count(*) from public.suppressions s where s.source = 'cyy_dec9_leave_out_2026_12_10' and s.lifted_at is null;

begin;

create temp table cyy_leave_out_input (email text not null, suppress boolean not null) on commit drop;

insert into cyy_leave_out_input (email, suppress) values
-- PASTE the two addresses here, ('<email>', true|false), and delete the placeholder line below.
  ('REPLACE_ME', false)
;

do $$
declare
  v_org uuid; n int; v_bad text; v_rows int; v_sup int;
  v_names text[] := array['CYY Dec 9 H0', 'CYY Dec 9 H1', 'CYY Dec 9 H7', 'CYY Dec 9 H5', 'CYY Dec 9 H6'];
  v_expected int := 2;
begin
  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'cyy_dec9_leave_out: expected exactly one Neuro Progeny org, found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';

  select string_agg(format('%s: %s row(s), status %s', x.name, coalesce(c.n, 0), coalesce(c.st, '-')), '; ') into v_bad
    from unnest(v_names) x(name)
    left join (select b.name, count(*) as n, string_agg(b.status, ',') as st from public.hub_broadcasts b
                where b.org_id = v_org and b.name = any (v_names) group by b.name) c on c.name = x.name
   where coalesce(c.n, 0) <> 1 or c.st <> 'paused';
  if v_bad is not null then raise exception 'cyy_dec9_leave_out: broadcasts not as expected (exactly one each, paused): %', v_bad; end if;

  if exists (select 1 from cyy_leave_out_input where email = 'REPLACE_ME') then
    raise exception 'cyy_dec9_leave_out: the placeholder row is still in the input; paste the two addresses and remove it';
  end if;
  select count(distinct lower(btrim(email))) into n from cyy_leave_out_input;
  if n <> v_expected or (select count(*) from cyy_leave_out_input) <> v_expected then
    raise exception 'cyy_dec9_leave_out: expected exactly % distinct address(es) in the input', v_expected;
  end if;

  select count(*) into n from public.hub_broadcast_sends r join public.hub_broadcasts b on b.id = r.broadcast_id
   where b.org_id = v_org and b.name = any (v_names) and r.status = 'denied' and r.batch_number = 0;
  if n <> 0 then raise exception 'cyy_dec9_leave_out: % row(s) of the five are already left out (denied at batch 0)', n; end if;

  select count(*) into n from public.suppressions s where s.org_id = v_org and s.source = 'cyy_dec9_leave_out_2026_12_10';
  if n <> 0 then raise exception 'cyy_dec9_leave_out: % suppression(s) from this source already exist; run the rollback first', n; end if;

  -- each input address and its unsent rows on the five
  create temp table cyy_leave_out on commit drop as
    select r.id, r.broadcast_id, r.contact_id, r.message_send_id, lower(btrim(i.email)) as address
      from cyy_leave_out_input i
      join public.contacts c on c.org_id = v_org and lower(btrim(c.email)) = lower(btrim(i.email))
      join public.hub_broadcast_sends r on public.hub_resolve_contact(r.contact_id) = c.id
      join public.hub_broadcasts b on b.id = r.broadcast_id and b.org_id = v_org and b.name = any (v_names)
     where ((r.status in ('pending', 'deferred') and r.message_send_id is null and r.batch_number is distinct from 0)
            or (r.status = 'failed' and exists (select 1 from public.message_sends m where m.id = r.message_send_id
                  and m.status = 'failed' and m.error_code = 'resend_429' and m.external_message_id is null and m.sent_at is null)));

  select string_agg(format('input row %s matched %s row(s)', x.k, coalesce(c.n, 0)), '; ') into v_bad
    from (select lower(btrim(email)) as address, row_number() over (order by lower(btrim(email))) as k from cyy_leave_out_input) x
    left join (select address, count(distinct id) as n from cyy_leave_out group by address) c on c.address = x.address
   where coalesce(c.n, 0) <> 1;
  if v_bad is not null then raise exception 'cyy_dec9_leave_out: each address must match exactly one unsent row of the five: %', v_bad; end if;

  select count(*) into n from cyy_leave_out q
   where exists (select 1 from public.message_sends m
                  where m.dedupe_key = 'broadcast:' || q.broadcast_id::text || ':send:contact:' || q.contact_id::text
                    and (m.status in ('sending', 'sent') or m.external_message_id is not null or m.sent_at is not null));
  if n <> 0 then raise exception 'cyy_dec9_leave_out: % matched row(s) already have a message that went out or may have', n; end if;

  update public.hub_broadcast_sends r
     set status = 'denied', batch_number = 0, message_send_id = null, retry_at = null, updated_at = now()
    from (select distinct id, message_send_id from cyy_leave_out) q
   where r.id = q.id and r.message_send_id is not distinct from q.message_send_id;
  get diagnostics v_rows = row_count;
  if v_rows <> v_expected then raise exception 'cyy_dec9_leave_out: updated % rows, expected %', v_rows, v_expected; end if;

  insert into public.suppressions (org_id, channel, address, scope, reason, source)
  select v_org, 'email', lower(btrim(i.email)), 'all', 'manual', 'cyy_dec9_leave_out_2026_12_10'
    from cyy_leave_out_input i where i.suppress
  on conflict do nothing;
  get diagnostics v_sup = row_count;

  raise notice 'cyy_dec9_leave_out: % row(s) left out, % suppression(s) written', v_rows, v_sup;
end $$;

commit;
