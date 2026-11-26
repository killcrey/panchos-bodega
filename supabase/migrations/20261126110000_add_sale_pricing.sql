-- Per-product sale pricing. A sale is a sale_price_cents below price_cents,
-- active between sale_starts_at and sale_ends_at (either may be null). The
-- checkout edge function re-reads these server-side; the storefront only uses
-- them to show the marked-down price.
alter table public.products
  add column if not exists sale_price_cents integer check (sale_price_cents is null or sale_price_cents > 0),
  add column if not exists sale_starts_at timestamptz,
  add column if not exists sale_ends_at timestamptz;

-- anon had its table-wide SELECT revoked (20261006220000), so each public
-- column is granted individually.
grant select (sale_price_cents, sale_starts_at, sale_ends_at) on public.products to anon;
