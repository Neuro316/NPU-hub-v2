-- 2026-12-10_cyy_dec9_leave_out.rollback.sql  (data fix rollback)
--
-- STATUS: PROPOSED 2026-12-10 (inbox 020). Undoes 2026-12-10_cyy_dec9_leave_out.sql: every row of the five CYY Dec 9
-- broadcasts that is denied at batch 0 (only that file writes it; its apply guards it) goes back to what it was, and
-- the suppressions with source 'cyy_dec9_leave_out_2026_12_10' are deleted. No address is needed. Run on its own go,
-- while the five broadcasts are paused.
--   one of the 69 (its latest message for the broadcast is failed resend_429, nothing accepted): status failed,
--     batch_number 1, linked to that message again;
--   otherwise: status pending, batch_number null.
-- Touches hub_broadcast_sends and public.suppressions only.

begin;

do $$
declare
  v_org uuid; n int; v_failed int; v_pending int; v_sup int;
  v_names text[] := array['CYY Dec 9 H0', 'CYY Dec 9 H1', 'CYY Dec 9 H7', 'CYY Dec 9 H5', 'CYY Dec 9 H6'];
begin
  select count(*) into n from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';
  if n <> 1 then raise exception 'cyy_dec9_leave_out rollback: expected exactly one Neuro Progeny org, found %', n; end if;
  select o.id into v_org from public.organizations o where o.slug = 'neuro-progeny' and o.name = 'Neuro Progeny';

  select count(*) into n from public.hub_broadcasts b where b.org_id = v_org and b.name = any (v_names) and b.status <> 'paused';
  if n <> 0 then raise exception 'cyy_dec9_leave_out rollback: % of the five broadcasts are not paused; pause them first', n; end if;

  create temp table cyy_leave_out_back on commit drop as
    select r.id, m.id as failed_message_id
      from public.hub_broadcast_sends r
      join public.hub_broadcasts b on b.id = r.broadcast_id and b.org_id = v_org and b.name = any (v_names)
      left join lateral (select m.id, m.status, m.error_code, m.external_message_id from public.message_sends m
                          where m.dedupe_key = 'broadcast:' || r.broadcast_id::text || ':send:contact:' || r.contact_id::text
                          order by m.claimed_at desc limit 1) m
             on m.status = 'failed' and m.error_code = 'resend_429' and m.external_message_id is null
     where r.org_id = v_org and r.status = 'denied' and r.batch_number = 0 and r.message_send_id is null;

  update public.hub_broadcast_sends r
     set status = 'failed', batch_number = 1, message_send_id = q.failed_message_id, retry_at = null, updated_at = now()
    from cyy_leave_out_back q
   where r.id = q.id and q.failed_message_id is not null and r.status = 'denied' and r.batch_number = 0;
  get diagnostics v_failed = row_count;

  update public.hub_broadcast_sends r
     set status = 'pending', batch_number = null, retry_at = null, updated_at = now()
    from cyy_leave_out_back q
   where r.id = q.id and q.failed_message_id is null and r.status = 'denied' and r.batch_number = 0;
  get diagnostics v_pending = row_count;

  delete from public.suppressions s
   where s.org_id = v_org and s.channel = 'email' and s.reason = 'manual' and s.source = 'cyy_dec9_leave_out_2026_12_10';
  get diagnostics v_sup = row_count;

  raise notice 'cyy_dec9_leave_out rollback: % row(s) back to failed, % back to pending unreleased, % suppression(s) deleted', v_failed, v_pending, v_sup;
end $$;

commit;
