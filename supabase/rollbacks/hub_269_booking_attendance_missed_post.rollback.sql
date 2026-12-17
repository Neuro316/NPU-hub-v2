-- Rollback of hub_269: drops the posted marker. With the column gone nothing is posted (the read fails closed).
begin;
alter table public.hub_booking_attendance drop column if exists missed_posted_at;
commit;
