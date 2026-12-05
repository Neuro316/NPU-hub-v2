-- 2026-12-04_close_followup_review_cards.sql  (data fix, not a migration)
--
-- STATUS: PROPOSED, NOT RUN. Shane or Cameron gives the go in the Hub chat; the Hub chat runs it, nonprod first
-- (cpasntagxhxitavivwlb), then production (htfrfaxlcuyawtlztxxm), and reads the result back.
--
-- hub-ops inbox 004 (Shane 2026-12-04: "We don't need a board card for any of those."). Once the 004 code is live the
-- touchpoint run makes no board card: each waiting situation is posted in #np-follow-ups with a link to its drafted reply,
-- and a waiting text is the text alert's text_waiting_1h row (the text_no_reply situation is retired). This closes what
-- the old code left behind:
--   1. every open card in the "Follow-ups to review" column moves to Done, with a note. Its situation stays open (except
--      step 2), so the next run posts it in #np-follow-ups with its link
--   2. every open text_no_reply situation clears ("retired"): the text alert already carries a text that is still waiting
--   3. the pending or needs_person follow-up drafts of those text_no_reply situations become rejected (hub_261's meaning:
--      the card it belonged to cleared). Every other pending draft stays pending; it is the one the post links to
-- Each row changed carries a marker with what it was, so the rollback puts back exactly these rows.
-- Nothing is sent. No schema change. The "Follow-ups to review" column itself is left (empty); remove it by hand if wanted.
--
-- ORDER: run it AFTER the 004 code is live on production (before that, the old run would make new cards again).
-- RUN THE COUNT FIRST (read only) and put the numbers in the go message; the fix refuses to run if they changed.

-- ── COUNT (read only) ────────────────────────────────────────────────────────────────────────────────────────────
select
  (select count(*) from public.kanban_tasks t join public.kanban_columns c on c.id = t.column_id
    where c.title = 'Follow-ups to review' and t.source = 'touchpoint')                                   as open_review_cards,
  (select count(*) from public.hub_touchpoint_situations where kind = 'text_no_reply' and cleared_at is null) as open_text_no_reply,
  (select count(*) from public.hub_drafts d join public.hub_touchpoint_situations s on s.id = d.source_id
    where d.source_table = 'hub_touchpoint_situations' and d.kind = 'followup' and d.status in ('pending', 'needs_person')
      and s.kind = 'text_no_reply' and s.cleared_at is null)                                              as text_drafts_to_reject;

-- ── FIX (set the three expected numbers from the count) ──────────────────────────────────────────────────────────
begin;

do $fix$
declare
  v_cards   constant int := -1;   -- open_review_cards from the count
  v_texts   constant int := -1;   -- open_text_no_reply from the count
  v_drafts  constant int := -1;   -- text_drafts_to_reject from the count
  v_now     constant timestamptz := now();
  n int;
begin
  -- 3 first (it needs the situations still open): reject the retired text cards' open drafts
  update public.hub_drafts d
     set status = 'rejected', updated_at = v_now,
         draft_shape = coalesce(d.draft_shape, '{}'::jsonb) || jsonb_build_object('dfix_20261204_status', d.status)
    from public.hub_touchpoint_situations s
   where s.id = d.source_id and d.source_table = 'hub_touchpoint_situations' and d.kind = 'followup'
     and d.status in ('pending', 'needs_person') and s.kind = 'text_no_reply' and s.cleared_at is null;
  get diagnostics n = row_count;
  if n <> v_drafts then raise exception 'drafts: expected %, found %', v_drafts, n; end if;

  -- 2: clear the open text_no_reply situations
  update public.hub_touchpoint_situations
     set cleared_at = v_now, cleared_reason = 'retired: the text alert carries waiting texts (hub-ops inbox 004)', updated_at = v_now,
         detail = coalesce(detail, '{}'::jsonb) || jsonb_build_object('dfix_20261204', true)
   where kind = 'text_no_reply' and cleared_at is null;
  get diagnostics n = row_count;
  if n <> v_texts then raise exception 'text situations: expected %, found %', v_texts, n; end if;

  -- 1: the open review cards to their org's Done column, with a note
  update public.kanban_tasks t
     set custom_fields = coalesce(t.custom_fields, '{}'::jsonb) || jsonb_build_object('dfix_20261204_from_column', t.column_id::text,
           'dfix_20261204_completed_at', t.completed_at),
         column_id = done.id, completed_at = v_now, updated_at = v_now,
         description = trim(coalesce(t.description, '') || E'\n\nClosed: follow-ups are posted in #np-follow-ups with their drafted reply now, not as board cards.')
    from public.kanban_columns c, public.kanban_columns done
   where c.id = t.column_id and c.title = 'Follow-ups to review' and t.source = 'touchpoint'
     and done.org_id = c.org_id and done.title = 'Done';
  get diagnostics n = row_count;
  if n <> v_cards then raise exception 'cards: expected % (an org with no Done column is left out), found %', v_cards, n; end if;
end
$fix$;

-- read back: the first two should now be 0, the third equal to text_drafts_to_reject
select
  (select count(*) from public.kanban_tasks t join public.kanban_columns c on c.id = t.column_id
    where c.title = 'Follow-ups to review' and t.source = 'touchpoint')                                   as open_review_cards,
  (select count(*) from public.hub_touchpoint_situations where kind = 'text_no_reply' and cleared_at is null) as open_text_no_reply,
  (select count(*) from public.hub_drafts where draft_shape ? 'dfix_20261204_status')                    as drafts_rejected_here;

commit;

-- ── ROLLBACK (puts back exactly the rows this fix changed, by their markers) ──────────────────────────────────────
-- begin;
-- update public.kanban_tasks
--    set column_id = (custom_fields->>'dfix_20261204_from_column')::uuid,
--        completed_at = nullif(custom_fields->>'dfix_20261204_completed_at', '')::timestamptz,
--        description = regexp_replace(description, E'\n\nClosed: follow-ups are posted in #np-follow-ups with their drafted reply now, not as board cards\\.$', ''),
--        custom_fields = custom_fields - 'dfix_20261204_from_column' - 'dfix_20261204_completed_at', updated_at = now()
--  where custom_fields ? 'dfix_20261204_from_column';
-- update public.hub_touchpoint_situations
--    set cleared_at = null, cleared_reason = null, detail = detail - 'dfix_20261204', updated_at = now()
--  where detail ? 'dfix_20261204';
-- update public.hub_drafts
--    set status = draft_shape->>'dfix_20261204_status', draft_shape = draft_shape - 'dfix_20261204_status', updated_at = now()
--  where draft_shape ? 'dfix_20261204_status';
-- commit;
