-- Run once in Supabase -> SQL Editor. Safe to run again.
-- The sign-in page background picture (one row). Nobody can read or write this table directly:
-- only the "accounts" Edge Function touches it (with the service role), so no policies are added on purpose.
create table if not exists public.login_bg (
  id text primary key,
  d text not null,                       -- the picture as a small data URL
  updated_at timestamptz not null default now()
);
alter table public.login_bg drop constraint if exists login_bg_d_ok;
alter table public.login_bg add constraint login_bg_d_ok check (d ~ '^data:image/(jpeg|png|webp);base64,' and length(d) < 600000);
alter table public.login_bg enable row level security;
