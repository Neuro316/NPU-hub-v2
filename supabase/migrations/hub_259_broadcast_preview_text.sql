-- hub_259_broadcast_preview_text.sql
--
-- STATUS: APPLIED 2026-12-04 by the Hub chat: nonprod (cpasntagxhxitavivwlb) ledger version 20261204150449, then
-- production (htfrfaxlcuyawtlztxxm) ledger version 20261204150632, each followed by NOTIFY pgrst and a read-back
-- (preview_text 0 rows).
-- Hub band. hub_258 is the last applied (2026-12-03); no file or branch uses 259.
--
-- PURPOSE: Cameron's ruling of Dec 4 2026 (hub-campaigns-chat-inbox 014 item 1). One nullable column on hub_broadcasts:
--   preview_text   the line an inbox shows after the subject. The renderer emits it as a hidden preheader at the top
--                  of the HTML (src/lib/marketing/render.ts previewText); the plain-text part is unchanged.
--   The app runs without it: a draft with no preview text saves as today, and a draft WITH preview text is refused
--   with "Preview text is not switched on yet (migration hub_259)" until this is applied. So a rollback only takes
--   the preview line away again; no send depends on it.
--
-- ACCESS: unchanged. hub_broadcasts keeps its existing RLS and grants; a new column inherits them.
--
-- READ-BACK:
--   select version, name from supabase_migrations.schema_migrations where name = 'hub_259_broadcast_preview_text';  -- 1 row
--   select data_type, is_nullable, column_default from information_schema.columns
--    where table_schema = 'public' and table_name = 'hub_broadcasts' and column_name = 'preview_text';             -- text, YES, null
--   select count(*) from public.hub_broadcasts where preview_text is not null;                                     -- 0
--
-- ROLLBACK:
--   begin;
--   alter table public.hub_broadcasts drop column if exists preview_text;
--   delete from supabase_migrations.schema_migrations where name = 'hub_259_broadcast_preview_text';
--   commit;
--   NOTIFY pgrst, 'reload schema';

begin;

alter table public.hub_broadcasts add column if not exists preview_text text;

comment on column public.hub_broadcasts.preview_text is
  'Inbox preview line, emitted as a hidden preheader in the HTML (hub_259). Null: no preheader.';

commit;

NOTIFY pgrst, 'reload schema';
