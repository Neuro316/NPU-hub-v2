-- Rollback of hub_270. REVERT AND DEPLOY THE CODE FIRST: it writes these columns, and calls and notes would fail.
-- This drops who-did-it values recorded since the apply.
begin;
drop trigger if exists trg_hub_call_actor_timeline on public.call_logs;
drop trigger if exists hub_stamp_actor on public.call_logs;
drop trigger if exists hub_stamp_actor on public.contact_notes;
drop function if exists public.hub_call_actor_timeline();
drop function if exists public.hub_stamp_actor();
alter table public.call_logs     drop column if exists actor_user_id, drop column if exists actor_source;
alter table public.contact_notes drop column if exists actor_user_id, drop column if exists actor_source;
commit;
notify pgrst, 'reload schema';
