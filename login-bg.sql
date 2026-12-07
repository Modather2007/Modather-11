-- شغّله مرة واحدة: Supabase > SQL Editor > New query > Run  (آمن لو شغلته أكتر من مرة)
-- الصفوف: 'main' = الخلفية ، 'logo' = الأيقونة الدائرية ، 'ui' = شكل صفحة الدخول (ألوان ونصوص)
create table if not exists public.login_bg (
  id text primary key,
  d text not null,
  updated_at timestamptz not null default now()
);
alter table public.login_bg enable row level security;
-- الصلاحيات (هي اللي كانت ناقصة: بدونها الزوار يأخذوا permission denied)
grant select on public.login_bg to anon, authenticated;
grant insert, update, delete on public.login_bg to authenticated;
drop policy if exists lb_read on public.login_bg;
drop policy if exists lb_ins  on public.login_bg;
drop policy if exists lb_upd  on public.login_bg;
drop policy if exists lb_del  on public.login_bg;
-- القراءة للجميع (حتى قبل تسجيل الدخول) لأن الصفحة عامة
create policy lb_read on public.login_bg for select to anon, authenticated using (true);
-- الكتابة للأدمن فقط (نفس إيميل modather المستخدم في pic-lib.sql)
create policy lb_ins on public.login_bg for insert to authenticated
  with check ((auth.jwt() ->> 'email') = 'dseero2007+u2b84644c2f9a0baeea0406c2@gmail.com');
create policy lb_upd on public.login_bg for update to authenticated
  using      ((auth.jwt() ->> 'email') = 'dseero2007+u2b84644c2f9a0baeea0406c2@gmail.com')
  with check ((auth.jwt() ->> 'email') = 'dseero2007+u2b84644c2f9a0baeea0406c2@gmail.com');
create policy lb_del on public.login_bg for delete to authenticated
  using ((auth.jwt() ->> 'email') = 'dseero2007+u2b84644c2f9a0baeea0406c2@gmail.com');
