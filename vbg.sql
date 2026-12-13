-- Run this ONCE in Supabase: SQL Editor -> New query -> paste -> Run.
-- Creates a private storage bucket "vbg" for the video backgrounds.
-- Every account can read and write only its own folder (the folder name is the account id).
insert into storage.buckets (id, name, public, file_size_limit)
values ('vbg', 'vbg', false, 52428800)
on conflict (id) do update set public = false, file_size_limit = 52428800;

drop policy if exists "vbg read own"   on storage.objects;
drop policy if exists "vbg insert own" on storage.objects;
drop policy if exists "vbg update own" on storage.objects;
drop policy if exists "vbg delete own" on storage.objects;

create policy "vbg read own"   on storage.objects for select to authenticated
  using (bucket_id = 'vbg' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "vbg insert own" on storage.objects for insert to authenticated
  with check (bucket_id = 'vbg' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "vbg update own" on storage.objects for update to authenticated
  using (bucket_id = 'vbg' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'vbg' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "vbg delete own" on storage.objects for delete to authenticated
  using (bucket_id = 'vbg' and (storage.foldername(name))[1] = auth.uid()::text);
