-- Run once in Supabase -> SQL Editor. Safe to run again.
-- Exercise picture library: every signed-in account can READ it, only the admin account (Modather) can ADD / RENAME / DELETE.
-- No Edge Function and no deploy needed: the app talks to this table directly.
create table if not exists public.pic_lib (
  id text primary key,
  cat text not null check (cat in ('abs','arm','back','bench','leg','shoulder')),
  name text not null default '',
  d text not null,                       -- the picture as a small data URL
  updated_at timestamptz not null default now()
);
create index if not exists pic_lib_cat on public.pic_lib (cat, name);
alter table public.pic_lib drop constraint if exists pic_lib_d_ok;
alter table public.pic_lib add constraint pic_lib_d_ok check (d ~ '^data:image/(jpeg|png|webp);base64,' and length(d) < 600000);

alter table public.pic_lib enable row level security;
drop policy if exists pic_read on public.pic_lib;
drop policy if exists pic_ins  on public.pic_lib;
drop policy if exists pic_upd  on public.pic_lib;
drop policy if exists pic_del  on public.pic_lib;
create policy pic_read on public.pic_lib for select to authenticated using (true);
-- the admin's login email (same address the app builds for the username "modather")
create policy pic_ins on public.pic_lib for insert to authenticated
  with check ((auth.jwt() ->> 'email') = 'dseero2007+u2b84644c2f9a0baeea0406c2@gmail.com');
create policy pic_upd on public.pic_lib for update to authenticated
  using      ((auth.jwt() ->> 'email') = 'dseero2007+u2b84644c2f9a0baeea0406c2@gmail.com')
  with check ((auth.jwt() ->> 'email') = 'dseero2007+u2b84644c2f9a0baeea0406c2@gmail.com');
create policy pic_del on public.pic_lib for delete to authenticated
  using ((auth.jwt() ->> 'email') = 'dseero2007+u2b84644c2f9a0baeea0406c2@gmail.com');
