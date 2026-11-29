-- Printful order-status sync (see supabase/functions/printful-sync).
-- printful_order_status now holds Printful's REAL status (draft, pending,
-- inprocess, partial, fulfilled, onhold, canceled, failed); 'failed' with no
-- printful_order_id still means OUR submission never reached Printful.
alter table public.orders
  add column if not exists printful_status_checked_at timestamptz,
  add column if not exists printful_alerted_status text;

-- Safety-net sync every 6 hours (the webhook is the primary path; this only
-- catches missed webhooks and auto-confirms stuck drafts). The function needs no JWT (verify_jwt = false) and throttles
-- itself, so the schedule carries no secret. Project URL is public.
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
    url := 'https://defanfglngsszhyurpfn.supabase.co/functions/v1/printful-sync?mode=sync',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
  $cron$
);
