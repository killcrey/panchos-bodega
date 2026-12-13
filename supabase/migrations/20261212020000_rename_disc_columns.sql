-- Rename the disc columns so no vendor name reaches the browser. Step 1 of 2: add
-- the new names beside the old so the live site keeps working until the new
-- frontend is out; 20261212030000 drops the old ones.
alter table public.products add column if not exists disc_ids text[];
update public.products set disc_ids = kunaki_ids where kunaki_ids is not null and disc_ids is null;
-- anon reads products column by column; without this the storefront loads nothing.
grant select (disc_ids) on public.products to anon;

alter table public.orders
  add column if not exists disc_status text,          -- ready | sending | submitted | failed | check
  add column if not exists disc_items jsonb,          -- [[productId, quantity], ...]
  add column if not exists disc_shipping text,        -- exact ShippingDescription the buyer paid for
  add column if not exists disc_order_id text,
  add column if not exists disc_error text,
  add column if not exists disc_sent_at timestamptz,
  add column if not exists disc_remote_status text,   -- APPROVED | DECLINED | PENDING | PROCESSING | SHIPPED
  add column if not exists disc_tracking_type text,
  add column if not exists disc_tracking_id text,
  add column if not exists disc_checked_at timestamptz,
  add column if not exists disc_alerted text;

do $$
begin
  perform cron.unschedule('kunaki-sync-1h');
exception when others then
  null; -- already gone
end $$;

select cron.schedule(
  'disc-sync-1h',
  '23 * * * *',
  $cron$
  select net.http_post(
    url := 'https://defanfglngsszhyurpfn.supabase.co/functions/v1/disc-sync?mode=sync&s=' ||
           (select decrypted_secret from vault.decrypted_secrets where name = 'printful_sync_secret' limit 1),
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
  $cron$
);
