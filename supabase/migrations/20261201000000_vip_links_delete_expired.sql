-- Admin "Delete Expired Links": allow deleting vip_links rows, but ONLY ones
-- whose expires_at has passed. The original "for all" policy would have let any
-- delete through, so it is replaced by per-command policies; delete is limited to
-- expired rows (a live link can never be deleted, only shut off).
drop policy if exists "Admins can manage vip links" on public.vip_links;

create policy "Admins can read vip links" on public.vip_links
  for select to authenticated using (true);
create policy "Admins can make vip links" on public.vip_links
  for insert to authenticated with check (true);
create policy "Admins can edit vip links" on public.vip_links
  for update to authenticated using (true) with check (true);
create policy "Admins can delete expired vip links" on public.vip_links
  for delete to authenticated using (expires_at <= now());

grant delete on public.vip_links to authenticated;
