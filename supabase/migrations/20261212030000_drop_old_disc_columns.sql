-- Step 2 of the rename (see 20261212020000): the live site and functions no
-- longer read the old names. No disc order existed when these were dropped.
alter table public.products drop column if exists kunaki_ids;
alter table public.orders
  drop column if exists kunaki_status,
  drop column if exists kunaki_items,
  drop column if exists kunaki_shipping,
  drop column if exists kunaki_order_id,
  drop column if exists kunaki_error,
  drop column if exists kunaki_sent_at,
  drop column if exists kunaki_remote_status,
  drop column if exists kunaki_tracking_type,
  drop column if exists kunaki_tracking_id,
  drop column if exists kunaki_checked_at,
  drop column if exists kunaki_alerted;
