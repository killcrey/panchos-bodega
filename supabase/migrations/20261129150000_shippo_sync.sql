-- Self-shipped (Shippo) order tracking sync (see supabase/functions/shippo-sync).
-- tracking_status is the carrier's last status (PRE_TRANSIT, TRANSIT, DELIVERED,
-- RETURNED, FAILURE, UNKNOWN). fulfilled_at is set automatically on the first
-- carrier scan, so "Mark Shipped" is no longer needed for these orders.
alter table public.orders
  add column if not exists tracking_status text,
  add column if not exists tracking_checked_at timestamptz,
  add column if not exists tracking_alerted_status text;

-- Safety-net poll every 6 hours (the Shippo webhook is the primary path). Same
-- shared secret as printful-sync, read from Vault at run time; none in this file.
-- Until the Vault secret exists the URL is null and the job does nothing.
create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$
begin
  perform cron.unschedule('shippo-sync-6h');
exception when others then
  null; -- not scheduled yet
end $$;

select cron.schedule(
  'shippo-sync-6h',
  '37 */6 * * *',
  $cron$
  select net.http_post(
    url := 'https://defanfglngsszhyurpfn.supabase.co/functions/v1/shippo-sync?mode=sync&s=' ||
           (select decrypted_secret from vault.decrypted_secrets where name = 'printful_sync_secret' limit 1),
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
  $cron$
);
