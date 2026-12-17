-- hub_269: who made every call and note.
-- Apply nonprod (cpasntagxhxitavivwlb) first, then production (htfrfaxlcuyawtlztxxm). Additive: no row is changed,
-- nothing is backfilled. APPLY BEFORE THE CODE IS MERGED: the code writes these columns.
--
-- call_logs.team_member_id and contact_notes.author_id are foreign keys to team_members, and most staff have no
-- team_members row. actor_user_id is the auth user, the id contact_pipeline_positions.moved_by and
-- contact_timeline.actor_id already hold. No foreign key: deleting a login must not erase who did it.
begin;

alter table public.call_logs     add column actor_user_id uuid, add column actor_source text;
alter table public.contact_notes add column actor_user_id uuid, add column actor_source text;

-- A signed-in browser (or a route using the user's own session) cannot name someone else as the actor, or change
-- who it was. Service-role writes (auth.uid() is null) are kept as sent.
create function public.hub_stamp_actor() returns trigger language plpgsql set search_path = '' as $$
begin
  if auth.uid() is not null then
    if tg_op = 'INSERT' then
      new.actor_user_id := auth.uid();
      new.actor_source := coalesce(new.actor_source, 'hub_ui');
    else
      new.actor_user_id := old.actor_user_id;
      new.actor_source := old.actor_source;
    end if;
  end if;
  return new;
end $$;

create trigger hub_stamp_actor before insert or update on public.call_logs
  for each row execute function public.hub_stamp_actor();
create trigger hub_stamp_actor before insert or update on public.contact_notes
  for each row execute function public.hub_stamp_actor();

-- The call's history row (written by trg_call_timeline with no actor) takes the call's actor, at insert and when
-- the answering person is recorded later. The name sorts after trg_call_timeline, so the row already exists.
create function public.hub_call_actor_timeline() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.actor_user_id is not null then
    update public.contact_timeline set actor_type = 'user', actor_id = new.actor_user_id
     where source_table = 'call_logs' and source_id = new.id and contact_id = new.contact_id;
  end if;
  return null;
end $$;

create trigger trg_hub_call_actor_timeline after insert or update of actor_user_id on public.call_logs
  for each row execute function public.hub_call_actor_timeline();

revoke all on function public.hub_stamp_actor() from public, anon, authenticated;
revoke all on function public.hub_call_actor_timeline() from public, anon, authenticated;

commit;

notify pgrst, 'reload schema';

-- Read-back (expect 4 columns, 3 triggers, 0 rows with an actor at apply time):
-- select table_name, column_name, data_type from information_schema.columns
--  where table_schema = 'public' and table_name in ('call_logs','contact_notes') and column_name like 'actor\_%' order by 1, 2;
-- select tgrelid::regclass, tgname, tgenabled from pg_trigger
--  where tgname in ('hub_stamp_actor','trg_hub_call_actor_timeline') order by 1, 2;
-- select (select count(*) from public.call_logs where actor_user_id is not null) as calls,
--        (select count(*) from public.contact_notes where actor_user_id is not null) as notes;
-- select version, name from supabase_migrations.schema_migrations where name = 'hub_269_call_note_actor';
