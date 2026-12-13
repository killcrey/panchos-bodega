-- CDs / cassettes made and shipped by Kunaki (see supabase/functions/kunaki-sync).
-- APPLY BEFORE pushing the frontend: the storefront selects these columns.
--
-- products.kunaki_ids            Kunaki product ids this listing ships (a bundle has two)
-- products.includes_download_of  album products whose CURRENT files the buyer also gets
alter table public.products
  add column if not exists kunaki_ids text[],
  add column if not exists includes_download_of uuid[];

alter table public.orders
  add column if not exists kunaki_status text,          -- ready | sending | submitted | failed | check
  add column if not exists kunaki_items jsonb,          -- [[productId, quantity], ...]
  add column if not exists kunaki_shipping text,        -- exact ShippingDescription the buyer paid for
  add column if not exists kunaki_order_id text,
  add column if not exists kunaki_error text,
  add column if not exists kunaki_sent_at timestamptz,
  add column if not exists kunaki_remote_status text,   -- APPROVED | DECLINED | PENDING | PROCESSING | SHIPPED
  add column if not exists kunaki_tracking_type text,
  add column if not exists kunaki_tracking_id text,
  add column if not exists kunaki_checked_at timestamptz,
  add column if not exists kunaki_alerted text;

-- Six listings, all UNPUBLISHED and without a checkout ID: nothing can be bought
-- until an admin generates the ID and publishes each one (after its proof is approved).
with albums as (
  select
    (select id from public.products where slug = 'memories-of-home') as moh_id,
    (select cover_art_url from public.products where slug = 'memories-of-home') as moh_cover,
    (select id from public.products where slug = 'the-invisible-panchos-layers-download') as lay_id,
    (select cover_art_url from public.products where slug = 'the-invisible-panchos-layers-download') as lay_cover
),
listings(slug, title, price_cents, kunaki_ids, album, description) as (
  values
    ('memories-of-home-cd', 'THE INVISIBLE PANCHOS- MEMORIES OF HOME: THE EXTENDED CUT (CD + DOWNLOAD)', 1500,
      array['PX00Z99D4G'], 'moh', 'Memories Of Home (The Extended Cut) on compact disc. Includes a free download of the album.'),
    ('memories-of-home-cassette', 'THE INVISIBLE PANCHOS- MEMORIES OF HOME: THE EXTENDED CUT (CASSETTE + DOWNLOAD)', 1800,
      array['PX00ZPGRNB'], 'moh', 'Memories Of Home (The Extended Cut) on cassette. Includes a free download of the album.'),
    ('layers-compact-disc', 'THE INVISIBLE PANCHOS- LAYERS (CD + DOWNLOAD)', 1500,
      array['PX00ZG9EXL'], 'lay', 'LAYERS on compact disc. Includes a free download of the album.'),
    ('layers-cassette', 'THE INVISIBLE PANCHOS- LAYERS (CASSETTE + DOWNLOAD)', 1800,
      array['PX00ZO7HGM'], 'lay', 'LAYERS on cassette. Includes a free download of the album.'),
    ('two-cd-pack', 'THE INVISIBLE PANCHOS- 2 CD PACK: MEMORIES OF HOME + LAYERS (+ DOWNLOADS)', 2700,
      array['PX00Z99D4G', 'PX00ZG9EXL'], 'both', 'Both CDs: Memories Of Home (The Extended Cut) and LAYERS. Includes free downloads of both albums.'),
    ('two-cassette-pack', 'THE INVISIBLE PANCHOS- 2 CASSETTE PACK: MEMORIES OF HOME + LAYERS (+ DOWNLOADS)', 3200,
      array['PX00ZPGRNB', 'PX00ZO7HGM'], 'both', 'Both cassettes: Memories Of Home (The Extended Cut) and LAYERS. Includes free downloads of both albums.')
)
insert into public.products
  (slug, title, price_cents, category, pricing_mode, published, description, cover_art_url, gallery_images, kunaki_ids, includes_download_of)
select
  l.slug, l.title, l.price_cents, 'music', 'standard', false, l.description,
  case l.album when 'lay' then a.lay_cover else a.moh_cover end,
  case l.album when 'both' then jsonb_build_array(a.moh_cover, a.lay_cover) else null end,
  l.kunaki_ids,
  case l.album
    when 'moh' then array[a.moh_id]
    when 'lay' then array[a.lay_id]
    else array[a.moh_id, a.lay_id]
  end
from listings l cross join albums a
where a.moh_id is not null and a.lay_id is not null
  and not exists (select 1 from public.products p where p.slug = l.slug);

-- Hourly status check (Kunaki has no webhooks). Same Vault secret as printful-sync,
-- read at run time; none in this file. The function returns at once when there is
-- no open order.
create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$
begin
  perform cron.unschedule('kunaki-sync-1h');
exception when others then
  null; -- not scheduled yet
end $$;

select cron.schedule(
  'kunaki-sync-1h',
  '23 * * * *',
  $cron$
  select net.http_post(
    url := 'https://defanfglngsszhyurpfn.supabase.co/functions/v1/kunaki-sync?mode=sync&s=' ||
           (select decrypted_secret from vault.decrypted_secrets where name = 'printful_sync_secret' limit 1),
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
  $cron$
);
