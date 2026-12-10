-- 2026-12-10_cyy_dec9_requeue_429.rollback.sql  (data fix rollback)
--
-- STATUS: PROPOSED 2026-12-10. Undoes 2026-12-10_cyy_dec9_requeue_429.sql for every row it re-queued that has not been
-- worked since. Run on its own go, as one transaction, while the five broadcasts are still paused.
--
-- A re-queued row is deferred with no message. This links it back to its failed resend_429 message and sets it failed
-- again, exactly as the engine left it on Dec 9. A row that has been worked since (it has a message again, or it is no
-- longer deferred) is left alone and counted, because it now holds a newer outcome. Touches hub_broadcast_sends only.
-- Held rows (pending at batch 0) and left-out rows (denied at batch 0) are never deferred, so this never touches them.

begin;

do $$
declare
  v_org uuid; n int; v_rows int; v_worked int;
  v_names text[] := array['CYY Dec 9 H0', 'CYY Dec 9 H1', 'CYY Dec 9 H7', 'CYY Dec 9 H5', 'CYY Dec 9 H6'];
begin
  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'cyy_dec9_requeue_429 rollback: expected exactly one Neuro Progeny org, found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';

  select count(*) into n from public.hub_broadcasts b where b.org_id = v_org and b.name = any (v_names) and b.status <> 'paused';
  if n <> 0 then raise exception 'cyy_dec9_requeue_429 rollback: % of the five broadcasts are not paused; pause them first', n; end if;

  -- each deferred row with no message, and its latest failed resend_429 message with nothing newer for the same key
  create temp table cyy_requeue_back on commit drop as
    select r.id, m.id as message_send_id
      from public.hub_broadcast_sends r
      join public.hub_broadcasts b on b.id = r.broadcast_id and b.org_id = v_org and b.name = any (v_names)
      join lateral (select m.id, m.status, m.error_code, m.external_message_id from public.message_sends m
                     where m.dedupe_key = 'broadcast:' || r.broadcast_id::text || ':send:contact:' || r.contact_id::text
                     order by m.claimed_at desc limit 1) m on true
     where r.org_id = v_org and r.status = 'deferred' and r.message_send_id is null
       and m.status = 'failed' and m.error_code = 'resend_429' and m.external_message_id is null;

  update public.hub_broadcast_sends r
     set status = 'failed', message_send_id = q.message_send_id, retry_at = null, updated_at = now()
    from cyy_requeue_back q
   where r.id = q.id and r.status = 'deferred' and r.message_send_id is null;
  get diagnostics v_rows = row_count;

  -- rows of the five that hold a newer outcome than their resend_429 failure, left alone
  select count(*) into v_worked
    from public.hub_broadcast_sends r
    join public.hub_broadcasts b on b.id = r.broadcast_id and b.org_id = v_org and b.name = any (v_names)
   where exists (select 1 from public.message_sends m
                  where m.dedupe_key = 'broadcast:' || r.broadcast_id::text || ':send:contact:' || r.contact_id::text
                    and m.status = 'failed' and m.error_code = 'resend_429')
     and r.status <> 'failed';

  raise notice 'cyy_dec9_requeue_429 rollback: % row(s) set back to failed; % row(s) with a newer outcome left alone', v_rows, v_worked;
end $$;

commit;
