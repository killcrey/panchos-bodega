-- anon reads products column by column (20261006220000). The storefront selects
-- kunaki_ids, so without this every public product query fails with
-- "permission denied" (2026-12-12 outage right after the CD/cassette deploy).
grant select (kunaki_ids) on public.products to anon;
