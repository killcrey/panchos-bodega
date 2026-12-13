-- The storefront now shows which free download comes with an item, so it selects
-- this column. anon reads products column by column: without this grant every
-- public product query fails (see 20261212010000).
grant select (includes_download_of) on public.products to anon;
