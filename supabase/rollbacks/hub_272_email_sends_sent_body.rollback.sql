-- hub_272_email_sends_sent_body.rollback.sql
--
-- ROLLBACK for supabase/migrations/hub_272_email_sends_sent_body.sql. NOT run anywhere; runs only on a go.
-- DROPS the four columns, so every stored email body is lost. Export first if the bodies matter:
--   select id, contact_id, sent_at, subject, from_email, sent_by_name, body_html from public.email_sends where body_html is not null;
-- Ship the code revert (or keep the code unmerged) first: the merged code writes these columns.
--
-- READ-BACK:
--   select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'email_sends'
--     and column_name in ('body_html','from_email','sent_by','sent_by_name');                                   -- 0
--   select count(*) from supabase_migrations.schema_migrations where name = 'hub_272_email_sends_sent_body';   -- 0

begin;
alter table public.email_sends drop column if exists sent_by_name;
alter table public.email_sends drop column if exists sent_by;
alter table public.email_sends drop column if exists from_email;
alter table public.email_sends drop column if exists body_html;
delete from supabase_migrations.schema_migrations where name = 'hub_272_email_sends_sent_body';
commit;
