-- شغّله مرة واحدة: Supabase > SQL Editor > New query > Run  (آمن لو شغلته أكتر من مرة)
-- بيعمل مخزن عام "loginvid" لفيديو خلفية صفحة الدخول: الكل يقدر يشوفه (حتى قبل تسجيل الدخول)، والأدمن بس يرفع ويمسح.
insert into storage.buckets (id, name, public, file_size_limit)
values ('loginvid', 'loginvid', true, 20971520)
on conflict (id) do update set public = true, file_size_limit = 20971520;

drop policy if exists "loginvid read"   on storage.objects;
drop policy if exists "loginvid insert" on storage.objects;
drop policy if exists "loginvid update" on storage.objects;
drop policy if exists "loginvid delete" on storage.objects;

create policy "loginvid read" on storage.objects for select to anon, authenticated
  using (bucket_id = 'loginvid');
create policy "loginvid insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'loginvid' and (auth.jwt() ->> 'email') = 'dseero2007+u2b84644c2f9a0baeea0406c2@gmail.com');
create policy "loginvid update" on storage.objects for update to authenticated
  using      (bucket_id = 'loginvid' and (auth.jwt() ->> 'email') = 'dseero2007+u2b84644c2f9a0baeea0406c2@gmail.com')
  with check (bucket_id = 'loginvid' and (auth.jwt() ->> 'email') = 'dseero2007+u2b84644c2f9a0baeea0406c2@gmail.com');
create policy "loginvid delete" on storage.objects for delete to authenticated
  using (bucket_id = 'loginvid' and (auth.jwt() ->> 'email') = 'dseero2007+u2b84644c2f9a0baeea0406c2@gmail.com');
