-- 2026-12-10_cyy_dec9_requeue_429.sql  (data fix, not a migration: no schema change)
--
-- STATUS: PROPOSED 2026-12-10 (inbox 019 item 2). Not applied anywhere. Apply on its own go, on production only (the
-- 69 rows exist only there), as one transaction. Rollback: 2026-12-10_cyy_dec9_requeue_429.rollback.sql.
--
-- PURPOSE: on Dec 9, 69 rows of the five CYY Dec 9 broadcasts were refused by Resend with 429 (rate limit). Nothing
-- was sent for them: each row's message_sends row is failed, error_code resend_429, no external_message_id, no
-- sent_at. The engine then left the broadcast row failed with that message linked, and processChunk never works a row
-- that has a message_send_id, so those 69 people would never get the email. This puts exactly those rows back in the
-- queue the way the engine itself defers a row: status deferred, message_send_id null, retry_at now.
--
-- WHY IT CANNOT SEND TWICE: public.claim_send's unique index message_sends_once covers only status sending and sent
-- (hub_211). The old failed message_sends row is left as it is (history) and blocks nothing; the next attempt passes
-- public.gate_check again (consent, suppression, do not contact, cap, quiet hours) and claims a NEW message_sends row
-- with the same dedupe key, broadcast:<broadcast id>:send:contact:<contact id>, and the same Resend Idempotency-Key.
-- A row whose message has an external id, a sent_at, or any status but failed is never selected.
--
-- WHEN THE ROWS GO OUT: the broadcasts are paused, and a paused broadcast works nothing (run.ts processChunk returns
-- 'paused'; the tick lists only 'sending'). After Resume, the next 5-minute tick, or Continue this batch, works these
-- rows first: no release click is needed, because they already belong to batch 1. So apply this only after the
-- verification suppressions are in (2026-12-10_email_verification_suppress.sql), and Resume one broadcast at a time.
--
-- WRITES: hub_broadcast_sends only: status, message_send_id, retry_at, updated_at on the selected rows. No other table,
-- no other row, no email address and no contact id in this file.
--
-- READ-ONLY COUNT (run first; expected H0 13, H1 13, H7 17, H5 11, H6 15, total 69):
--   select b.name, count(*)
--     from public.hub_broadcast_sends r
--     join public.hub_broadcasts b on b.id = r.broadcast_id
--     join public.organizations o on o.id = b.org_id and o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny'
--     join public.message_sends m on m.id = r.message_send_id
--    where b.name in ('CYY Dec 9 H0', 'CYY Dec 9 H1', 'CYY Dec 9 H7', 'CYY Dec 9 H5', 'CYY Dec 9 H6')
--      and r.status = 'failed' and m.status = 'failed' and m.error_code = 'resend_429'
--      and m.external_message_id is null and m.sent_at is null
--    group by b.name order by b.name;
--
-- GUARDS (each raises, so nothing is written): the org is not exactly one; a broadcast name is not exactly one row or
-- is not paused; the per-broadcast counts differ from 13, 13, 17, 11, 15; a selected person already has a message for
-- that dedupe key in sending, sent or any status with an external id; the update touches other than the selected rows.
--
-- READ-BACK (after commit): the count above returns no rows, and
--   select b.name, r.status, count(*) from public.hub_broadcast_sends r join public.hub_broadcasts b on b.id = r.broadcast_id
--    where b.name like 'CYY Dec 9 H%' and r.status = 'deferred' and r.message_send_id is null group by 1, 2 order by 1;
-- returns H0 13, H1 13, H7 17, H5 11, H6 15 deferred.

begin;

do $$
declare
  v_org uuid; n int; v_bad text;
  v_names text[] := array['CYY Dec 9 H0', 'CYY Dec 9 H1', 'CYY Dec 9 H7', 'CYY Dec 9 H5', 'CYY Dec 9 H6'];
  v_want int[] := array[13, 13, 17, 11, 15];
begin
  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'cyy_dec9_requeue_429: expected exactly one Neuro Progeny org, found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';

  -- the five broadcasts, each exactly once, each paused
  select string_agg(format('%s: %s row(s), status %s', x.name, coalesce(c.n, 0), coalesce(c.st, '-')), '; ') into v_bad
    from unnest(v_names) x(name)
    left join (select b.name, count(*) as n, string_agg(b.status, ',') as st from public.hub_broadcasts b
                where b.org_id = v_org and b.name = any (v_names) group by b.name) c on c.name = x.name
   where coalesce(c.n, 0) <> 1 or c.st <> 'paused';
  if v_bad is not null then raise exception 'cyy_dec9_requeue_429: broadcasts not as expected (exactly one each, paused): %', v_bad; end if;

  -- the rows: failed, linked to a failed resend_429 message that nothing accepted
  create temp table cyy_requeue on commit drop as
    select r.id, r.broadcast_id, r.contact_id, r.message_send_id, b.name
      from public.hub_broadcast_sends r
      join public.hub_broadcasts b on b.id = r.broadcast_id and b.org_id = v_org and b.name = any (v_names)
      join public.message_sends m on m.id = r.message_send_id
     where r.org_id = v_org and r.status = 'failed'
       and m.status = 'failed' and m.error_code = 'resend_429' and m.external_message_id is null and m.sent_at is null;

  select string_agg(format('%s got %s, expected %s', x.name, coalesce(c.n, 0), x.want), '; ') into v_bad
    from unnest(v_names, v_want) x(name, want)
    left join (select q.name, count(*) as n from cyy_requeue q group by q.name) c on c.name = x.name
   where coalesce(c.n, 0) <> x.want;
  if v_bad is not null then raise exception 'cyy_dec9_requeue_429: row counts differ from the read-back: %', v_bad; end if;

  -- nobody selected has a message for this broadcast that went out or may have gone out
  select count(*) into n from cyy_requeue q
   where exists (select 1 from public.message_sends m
                  where m.dedupe_key = 'broadcast:' || q.broadcast_id::text || ':send:contact:' || q.contact_id::text
                    and (m.status in ('sending', 'sent') or m.external_message_id is not null or m.sent_at is not null));
  if n <> 0 then raise exception 'cyy_dec9_requeue_429: % selected row(s) already have a message that went out or may have', n; end if;

  -- the write: the engine's own deferral, nothing else
  update public.hub_broadcast_sends r
     set status = 'deferred', message_send_id = null, retry_at = now(), updated_at = now()
    from cyy_requeue q
   where r.id = q.id and r.status = 'failed' and r.message_send_id = q.message_send_id;
  get diagnostics n = row_count;
  if n <> (select count(*) from cyy_requeue) then raise exception 'cyy_dec9_requeue_429: updated % rows, expected %', n, (select count(*) from cyy_requeue); end if;

  raise notice 'cyy_dec9_requeue_429: % row(s) deferred for retry: %', n,
    (select string_agg(format('%s %s', x.name, (select count(*) from cyy_requeue q where q.name = x.name)), ', ') from unnest(v_names) x(name));
end $$;

commit;
