-- 2026-12-10_cyy_dec9_hold_unverified.sql  (data fix, not a migration: no schema change)
--
-- STATUS: PROPOSED 2026-12-10 (inbox 020 item 3). Not applied anywhere. Apply on its own go, production, one
-- transaction, AFTER 2026-12-10_email_verification_tag.sql and BEFORE 2026-12-10_cyy_dec9_requeue_429.sql. Rollback:
-- 2026-12-10_cyy_dec9_hold_unverified.rollback.sql.
--
-- PURPOSE: Shane ruled that the 192 addresses NeverBounce returned as unknown are held, not dropped: out of today's
-- sends and out of the remaining rounds of these five broadcasts, so they can go in a separate later batch, and with
-- no block on other email to them. So the hold is on these five broadcasts' rows only, not a suppression.
--
-- HOW A ROW IS HELD: its hub_broadcast_sends row becomes status pending, batch_number 0, message_send_id null,
-- retry_at null. Batch 0 is the dry run's batch. A sending or paused broadcast works in the send phase, and the send
-- phase never sees batch 0 (src/lib/campaigns/broadcasts):
--   dueRows takes only batch_number >= 1 (supabase-store.ts), so the row is never worked;
--   releaseRows takes only batch_number is null, so no Release picks it up;
--   summarize(rows, 'send') drops batch 0 before counting (rules.ts), so it is not unreleased, not open, not in the
--     batch-done count (a round never stalls on it), and the broadcast can still finish;
--   the Results tiles count linked messages only, and a held row has none.
-- The page's progress counts drop by the held rows (they are simply not shown). A sending or paused broadcast never
-- goes back to batch 0 for a dry run: resetRows runs only at the start of a dry run or of sending, from draft or
-- dry_run. The harness pins this (scripts/campaigns/broadcast-429-tamper.cjs check RE).
-- Reversible as one group: no row of a broadcast in the send phase is ever pending at batch 0 except by this file
-- (guarded below), so the rollback finds exactly these rows.
--
-- WHICH ROWS: rows of the five CYY Dec 9 broadcasts whose contact (resolved through merges) carries "Email
-- unverified", and that are unsent: pending or deferred with no message, or failed with a resend_429 message that
-- nothing accepted (one of the 69).
--
-- READ-ONLY COUNT (run first; expected 192 in all; the coordinator posts the split before the go):
--   select b.name, count(*)
--     from public.hub_broadcast_sends r
--     join public.hub_broadcasts b on b.id = r.broadcast_id
--     join public.organizations o on o.id = b.org_id and o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny'
--     join public.contacts c on c.id = public.hub_resolve_contact(r.contact_id)
--    where b.name in ('CYY Dec 9 H0', 'CYY Dec 9 H1', 'CYY Dec 9 H7', 'CYY Dec 9 H5', 'CYY Dec 9 H6')
--      and 'Email unverified' = any (coalesce(c.tags, '{}'))
--      and ((r.status in ('pending', 'deferred') and r.message_send_id is null and r.batch_number is distinct from 0)
--           or (r.status = 'failed' and exists (select 1 from public.message_sends m where m.id = r.message_send_id
--                 and m.status = 'failed' and m.error_code = 'resend_429' and m.external_message_id is null and m.sent_at is null)))
--    group by b.name order by b.name;
--
-- WRITES: hub_broadcast_sends only: status, batch_number, message_send_id, retry_at, updated_at on the selected rows.
-- A held resend_429 row lets go of its failed message, which stays in message_sends as history.
--
-- GUARDS (each raises): the org is not exactly one; a broadcast name is not exactly one row or is not paused; no
-- contact carries "Email unverified" (the tag file has not run); a row of the five is already pending at batch 0 (held
-- before); the count is not v_expected; a selected person already has a message for that broadcast that went out
-- or may have; the update touches other than the selected rows. The order against the re-queue is guarded from the
-- other side: the re-queue refuses to run before the hold. (Had a held person's 429 row been re-queued first, it would
-- be deferred with no message, and this file would still select and hold it.)
--
-- READ-BACK (after commit): the read-only count returns no rows, and
--   select b.name, count(*) from public.hub_broadcast_sends r join public.hub_broadcasts b on b.id = r.broadcast_id
--    where b.name in ('CYY Dec 9 H0', 'CYY Dec 9 H1', 'CYY Dec 9 H7', 'CYY Dec 9 H5', 'CYY Dec 9 H6')
--      and r.status = 'pending' and r.batch_number = 0 and r.message_send_id is null group by 1 order by 1;
-- returns the same split, 192 in all.

begin;

do $$
declare
  v_org uuid; n int; v_bad text;
  v_names text[] := array['CYY Dec 9 H0', 'CYY Dec 9 H1', 'CYY Dec 9 H7', 'CYY Dec 9 H5', 'CYY Dec 9 H6'];
  v_expected int := 192;   -- NeverBounce unknown (inbox 020)
begin
  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'cyy_dec9_hold_unverified: expected exactly one Neuro Progeny org, found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';

  select string_agg(format('%s: %s row(s), status %s', x.name, coalesce(c.n, 0), coalesce(c.st, '-')), '; ') into v_bad
    from unnest(v_names) x(name)
    left join (select b.name, count(*) as n, string_agg(b.status, ',') as st from public.hub_broadcasts b
                where b.org_id = v_org and b.name = any (v_names) group by b.name) c on c.name = x.name
   where coalesce(c.n, 0) <> 1 or c.st <> 'paused';
  if v_bad is not null then raise exception 'cyy_dec9_hold_unverified: broadcasts not as expected (exactly one each, paused): %', v_bad; end if;

  select count(*) into n from public.contacts c where c.org_id = v_org and 'Email unverified' = any (coalesce(c.tags, '{}'));
  if n = 0 then raise exception 'cyy_dec9_hold_unverified: no contact carries "Email unverified"; run the tag file first'; end if;

  select count(*) into n from public.hub_broadcast_sends r join public.hub_broadcasts b on b.id = r.broadcast_id
   where b.org_id = v_org and b.name = any (v_names) and r.status = 'pending' and r.batch_number = 0;
  if n <> 0 then raise exception 'cyy_dec9_hold_unverified: % row(s) of the five are already held (pending at batch 0)', n; end if;

  create temp table cyy_hold on commit drop as
    select r.id, r.broadcast_id, r.contact_id, r.message_send_id, b.name
      from public.hub_broadcast_sends r
      join public.hub_broadcasts b on b.id = r.broadcast_id and b.org_id = v_org and b.name = any (v_names)
      join public.contacts c on c.id = public.hub_resolve_contact(r.contact_id)
     where r.org_id = v_org and 'Email unverified' = any (coalesce(c.tags, '{}'))
       and ((r.status in ('pending', 'deferred') and r.message_send_id is null and r.batch_number is distinct from 0)
            or (r.status = 'failed' and exists (select 1 from public.message_sends m where m.id = r.message_send_id
                  and m.status = 'failed' and m.error_code = 'resend_429' and m.external_message_id is null and m.sent_at is null)));

  select count(*) into n from cyy_hold;
  if n <> v_expected then raise exception 'cyy_dec9_hold_unverified: % row(s) selected, expected %', n, v_expected; end if;

  select count(*) into n from cyy_hold q
   where exists (select 1 from public.message_sends m
                  where m.dedupe_key = 'broadcast:' || q.broadcast_id::text || ':send:contact:' || q.contact_id::text
                    and (m.status in ('sending', 'sent') or m.external_message_id is not null or m.sent_at is not null));
  if n <> 0 then raise exception 'cyy_dec9_hold_unverified: % selected row(s) already have a message that went out or may have', n; end if;

  update public.hub_broadcast_sends r
     set status = 'pending', batch_number = 0, message_send_id = null, retry_at = null, updated_at = now()
    from cyy_hold q
   where r.id = q.id and r.message_send_id is not distinct from q.message_send_id;
  get diagnostics n = row_count;
  if n <> (select count(*) from cyy_hold) then raise exception 'cyy_dec9_hold_unverified: updated % rows, expected %', n, (select count(*) from cyy_hold); end if;

  raise notice 'cyy_dec9_hold_unverified: % row(s) held: %', n,
    (select string_agg(format('%s %s', x.name, (select count(*) from cyy_hold q where q.name = x.name)), ', ') from unnest(v_names) x(name));
end $$;

commit;
