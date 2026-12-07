-- شغّله مرة واحدة: Supabase > SQL Editor > New query > Run
create table if not exists public.login_bg (
  id text primary key,          -- 'main' = الخلفية ، 'logo' = الأيقونة الدائرية
  d text not null,              -- الصورة (data URL)
  updated_at timestamptz not null default now()
);

-- الوصول يتم فقط من الـ Edge Function (service role)، فنقفل الجدول عن الباقي
alter table public.login_bg enable row level security;
