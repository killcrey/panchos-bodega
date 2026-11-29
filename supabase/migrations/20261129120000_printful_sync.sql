-- Printful order-status sync (see supabase/functions/printful-sync).
-- printful_order_status now holds Printful's REAL status (draft, pending,
-- inprocess, partial, fulfilled, onhold, canceled, failed); 'failed' with no
-- printful_order_id still means OUR submission never reached Printful.
alter table public.orders
  add column if not exists printful_status_checked_at timestamptz,
  add column if not exists printful_alerted_status text;

-- Safety-net sync every 6 hours (the webhook is the primary path; this only
-- catches missed webhooks and auto-confirms stuck drafts). The function takes no
-- JWT (verify_jwt = false) but REQUIRES the shared secret (?s=). The secret is NOT
-- in this file: the cron command reads it from Supabase Vault at run time, so
-- after the migration the owner stores it once:
--   select vault.create_secret('<same value as PRINTFUL_WEBHOOK_SECRET>', 'printful_sync_secret');
-- Until that exists the URL is null and the job does nothing.
create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$
begin
  perform cron.unschedule('printful-sync-hourly'); -- name used in an earlier draft
exception when others then
  null;
end $$;

do $$
begin
  perform cron.unschedule('printful-sync-6h');
exception when others then
  null; -- not scheduled yet
end $$;

select cron.schedule(
  'printful-sync-6h',
  '7 */6 * * *',
  $cron$
  select net.http_post(
    url := 'https://defanfglngsszhyurpfn.supabase.co/functions/v1/printful-sync?mode=sync&s=' ||
           (select decrypted_secret from vault.decrypted_secrets where name = 'printful_sync_secret' limit 1),
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
  $cron$
);
