-- Run once in Supabase -> SQL Editor. Safe to run again.
-- The exercise picture library: the admin uploads, every signed-in account can read (only through the accounts function).
create table if not exists public.pic_lib (
  id text primary key,
  cat text not null check (cat in ('abs','arm','back','bench','leg','shoulder')),
  name text not null default '',
  d text not null,                       -- the picture as a small JPEG data URL
  updated_at timestamptz not null default now()
);
create index if not exists pic_lib_cat on public.pic_lib (cat, name);
alter table public.pic_lib enable row level security;   -- no policies on purpose: only the accounts function (service role) can touch it
