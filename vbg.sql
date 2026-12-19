-- Modather Hub: video background storage
-- Run once in Supabase: SQL Editor -> New query -> paste -> Run

-- 1) private bucket "vbg" (max 50 MB per file; raise it only if your Supabase plan allows)
insert into storage.buckets (id, name, public, file_size_limit)
values ('vbg', 'vbg', false, 52428800)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit;

-- 2) each signed-in user can only touch files inside the folder named with their own user id
drop policy if exists "vbg select own" on storage.objects;
drop policy if exists "vbg insert own" on storage.objects;
drop policy if exists "vbg update own" on storage.objects;
drop policy if exists "vbg delete own" on storage.objects;

create policy "vbg select own" on storage.objects
  for select to authenticated
  using (bucket_id = 'vbg' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "vbg insert own" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'vbg' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "vbg update own" on storage.objects
  for update to authenticated
  using (bucket_id = 'vbg' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'vbg' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "vbg delete own" on storage.objects
  for delete to authenticated
  using (bucket_id = 'vbg' and (storage.foldername(name))[1] = auth.uid()::text);
