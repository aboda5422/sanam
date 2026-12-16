-- Offers schedule + real bestsellers + one-click reorder (ported/adapted from the reference implementation)
-- 1) offer schedule columns (products = storefront row, product_branch = catalog overlay)
-- 2) catalog_branch_products exposes the schedule columns (appended at the end)
-- 3) expire_product_offers() restores list price after offer_ends_at (+ pg_cron every 5 min)
-- 4) get_branch_bestsellers(): delivered order_items quantities per branch, last N days
-- 5) get_my_reorder_products() / get_reorder_lines(): order-again rail + one-click reorder

-- ---------------------------------------------------------------- 1) schedule columns
ALTER TABLE public.product_branch
  ADD COLUMN IF NOT EXISTS offer_starts_at timestamptz,
  ADD COLUMN IF NOT EXISTS offer_ends_at timestamptz,
  ADD COLUMN IF NOT EXISTS offer_enabled boolean NOT NULL DEFAULT true;

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS offer_starts_at timestamptz,
  ADD COLUMN IF NOT EXISTS offer_ends_at timestamptz,
  ADD COLUMN IF NOT EXISTS offer_enabled boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN public.product_branch.offer_starts_at IS 'When the branch offer becomes visible/charged (null = immediately)';
COMMENT ON COLUMN public.product_branch.offer_ends_at   IS 'When the offer auto-clears back to list price';
COMMENT ON COLUMN public.product_branch.offer_enabled   IS 'Admin toggle; false hides the offer even inside the window';

CREATE INDEX IF NOT EXISTS idx_product_branch_offer_ends
  ON public.product_branch (offer_ends_at) WHERE offer_ends_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_products_offer_ends
  ON public.products (offer_ends_at) WHERE offer_ends_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_products_branch_name
  ON public.products (branch_id, name);
-- home rails: live offers / labelled products scan per branch
CREATE INDEX IF NOT EXISTS idx_products_branch_offer
  ON public.products (branch_id, sort_order) WHERE original_price IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_products_branch_label
  ON public.products (branch_id, sort_order) WHERE extra_label IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_order_items_product
  ON public.order_items (product_id);
CREATE INDEX IF NOT EXISTS idx_orders_branch_delivered
  ON public.orders (branch_id, delivered_at) WHERE status = 'delivered';

-- ---------------------------------------------------------------- 2) view
CREATE OR REPLACE VIEW public.catalog_branch_products AS
 SELECT COALESCE(pb.legacy_product_id, pb.product_id) AS id,
    pb.product_id AS catalog_id,
    pb.legacy_product_id,
    pb.branch_id,
    p.name,
    p.name_en,
    pb.price,
    pb.original_price,
    p.image,
    COALESCE(pb.category_id, p.category_id) AS category_id,
    p.unit,
    p.description,
    pb.is_active,
    pb.is_featured,
    pb.sort_order,
    p.barcode,
    p.brand,
    p.origin_country,
    p.size_label,
    p.product_form,
    p.gallery_urls,
    p.extra_label,
    pb.stock_quantity,
    pb.cost_price,
    p.external_id,
    COALESCE(pb.offer_channel, p.offer_channel) AS offer_channel,
    p.alt_unit,
    p.alt_barcode,
    p.alt_image,
    p.units_per_pack,
    pb.alt_price,
    pb.alt_original_price,
    pb.offer_unit,
    (((COALESCE(pb.offer_unit, 'primary'::text) = ANY (ARRAY['primary'::text, 'both'::text])) AND (pb.original_price IS NOT NULL) AND (pb.original_price > pb.price)) OR ((pb.offer_unit = ANY (ARRAY['alt'::text, 'both'::text])) AND (pb.alt_original_price IS NOT NULL) AND (pb.alt_original_price > pb.alt_price))) AS has_offer,
    (EXISTS ( SELECT 1
           FROM product_branch x
          WHERE ((x.product_id = pb.product_id) AND x.is_active))) AS catalog_is_active,
    p.created_at,
    pb.updated_at,
    pb.offer_starts_at,
    pb.offer_ends_at,
    pb.offer_enabled
   FROM (product_branch pb
     JOIN products p ON ((p.id = pb.product_id)));

-- ---------------------------------------------------------------- 3) expire function
CREATE OR REPLACE FUNCTION public.expire_product_offers(p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer := 0;
  v_row record;
  v_touch_primary boolean;
  v_touch_alt boolean;
BEGIN
  PERFORM set_config('app.catalog_sync', '1', true);

  FOR v_row IN
    SELECT
      pb.id,
      pb.legacy_product_id,
      pb.original_price,
      pb.price,
      pb.alt_price,
      pb.alt_original_price,
      pb.offer_unit
    FROM public.product_branch pb
    WHERE pb.offer_ends_at IS NOT NULL
      AND pb.offer_ends_at <= p_now
    FOR UPDATE OF pb
  LOOP
    v_touch_primary := coalesce(v_row.offer_unit, 'primary') IN ('primary', 'both')
      AND v_row.original_price IS NOT NULL
      AND v_row.original_price > v_row.price;
    v_touch_alt := coalesce(v_row.offer_unit, 'primary') IN ('alt', 'both')
      AND v_row.alt_original_price IS NOT NULL
      AND v_row.alt_original_price > coalesce(v_row.alt_price, 0);

    UPDATE public.product_branch
    SET
      price = CASE WHEN v_touch_primary THEN original_price ELSE price END,
      original_price = CASE WHEN v_touch_primary THEN NULL ELSE original_price END,
      alt_price = CASE WHEN v_touch_alt THEN alt_original_price ELSE alt_price END,
      alt_original_price = CASE WHEN v_touch_alt THEN NULL ELSE alt_original_price END,
      -- an offer that survives on the other unit keeps its channel/unit
      offer_channel = CASE
        WHEN (v_touch_primary AND alt_original_price > coalesce(alt_price, 0) AND NOT v_touch_alt)
          OR (v_touch_alt AND original_price > price AND NOT v_touch_primary)
          THEN offer_channel
        ELSE NULL
      END,
      offer_unit = CASE
        WHEN v_touch_primary AND NOT v_touch_alt AND alt_original_price > coalesce(alt_price, 0) THEN 'alt'
        WHEN v_touch_alt AND NOT v_touch_primary AND original_price > price THEN 'primary'
        ELSE NULL
      END,
      offer_ends_at = NULL,
      offer_starts_at = NULL,
      offer_enabled = true,
      updated_at = now()
    WHERE id = v_row.id;

    IF v_row.legacy_product_id IS NOT NULL THEN
      UPDATE public.products p
      SET
        price = CASE WHEN v_touch_primary THEN coalesce(p.original_price, p.price) ELSE p.price END,
        original_price = CASE WHEN v_touch_primary THEN NULL ELSE p.original_price END,
        alt_price = CASE WHEN v_touch_alt THEN coalesce(p.alt_original_price, p.alt_price) ELSE p.alt_price END,
        alt_original_price = CASE WHEN v_touch_alt THEN NULL ELSE p.alt_original_price END,
        offer_channel = CASE WHEN v_touch_primary OR v_touch_alt THEN NULL ELSE p.offer_channel END,
        offer_unit = CASE WHEN v_touch_primary OR v_touch_alt THEN NULL ELSE p.offer_unit END,
        offer_ends_at = NULL,
        offer_starts_at = NULL,
        offer_enabled = true
      WHERE p.id = v_row.legacy_product_id;
    END IF;

    v_count := v_count + 1;
  END LOOP;

  RETURN jsonb_build_object('success', true, 'expired', v_count);
END;
$$;

REVOKE ALL ON FUNCTION public.expire_product_offers(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.expire_product_offers(timestamptz) TO authenticated, service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'expire-product-offers';
    PERFORM cron.schedule('expire-product-offers', '*/5 * * * *', 'SELECT public.expire_product_offers();');
  END IF;
END $$;

-- ---------------------------------------------------------------- 4) item -> branch product resolver
-- An order line may carry: a legacy product id of any branch, a canonical id, a barcode,
-- or (after ON DELETE SET NULL on re-imports) only the product name.
CREATE OR REPLACE FUNCTION public.resolve_branch_product(
  p_branch_id uuid,
  p_product_id uuid,
  p_barcode text,
  p_name text
) RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT coalesce(
    (
      SELECT pb.legacy_product_id
      FROM public.product_id_map m
      JOIN public.product_branch pb
        ON pb.product_id = m.canonical_product_id AND pb.branch_id = p_branch_id
      WHERE p_product_id IS NOT NULL
        AND m.legacy_product_id = p_product_id
        AND pb.legacy_product_id IS NOT NULL
      LIMIT 1
    ),
    (
      SELECT pb.legacy_product_id
      FROM public.product_branch pb
      WHERE p_product_id IS NOT NULL
        AND pb.product_id = p_product_id
        AND pb.branch_id = p_branch_id
        AND pb.legacy_product_id IS NOT NULL
      LIMIT 1
    ),
    (
      SELECT p.id FROM public.products p
      WHERE p_product_id IS NOT NULL AND p.id = p_product_id AND p.branch_id = p_branch_id
    ),
    (
      SELECT p.id FROM public.products p
      WHERE nullif(btrim(coalesce(p_barcode, '')), '') IS NOT NULL
        AND p.branch_id = p_branch_id
        AND btrim(p.barcode) = btrim(p_barcode)
      ORDER BY p.is_active DESC, p.stock_quantity DESC
      LIMIT 1
    ),
    (
      SELECT p.id FROM public.products p
      WHERE nullif(btrim(coalesce(p_name, '')), '') IS NOT NULL
        AND p.branch_id = p_branch_id
        AND p.name = p_name
      ORDER BY p.is_active DESC, p.stock_quantity DESC
      LIMIT 1
    )
  );
$$;

REVOKE ALL ON FUNCTION public.resolve_branch_product(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_branch_product(uuid, uuid, text, text) TO authenticated, service_role;

-- ---------------------------------------------------------------- 5) bestsellers
-- Aggregates delivered order quantities per branch for the last N days.
-- Returns only ids + counters (no PII), so it is safe for anon storefront visitors.
CREATE OR REPLACE FUNCTION public.get_branch_bestsellers(
  p_branch_id uuid,
  p_days integer DEFAULT 30,
  p_limit integer DEFAULT 14
)
RETURNS TABLE (product_id uuid, total_qty bigint, orders_count bigint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH src AS (
    SELECT oi.product_id, oi.barcode, oi.product_name, oi.quantity, o.id AS order_id
    FROM public.order_items oi
    JOIN public.orders o ON o.id = oi.order_id
    WHERE o.branch_id = p_branch_id
      AND o.status = 'delivered'
      AND coalesce(o.delivered_at, o.created_at)
          >= now() - make_interval(days => greatest(coalesce(p_days, 30), 1))
  ),
  resolved AS (
    SELECT
      public.resolve_branch_product(p_branch_id, s.product_id, s.barcode, s.product_name) AS pid,
      s.quantity,
      s.order_id
    FROM src s
  )
  SELECT r.pid AS product_id,
         sum(r.quantity)::bigint AS total_qty,
         count(DISTINCT r.order_id)::bigint AS orders_count
  FROM resolved r
  JOIN public.products p ON p.id = r.pid
  WHERE r.pid IS NOT NULL
    AND p.is_active
    AND coalesce(p.stock_quantity, 0) > 0
  GROUP BY r.pid
  ORDER BY sum(r.quantity) DESC, count(DISTINCT r.order_id) DESC
  LIMIT greatest(coalesce(p_limit, 14), 1);
$$;

REVOKE ALL ON FUNCTION public.get_branch_bestsellers(uuid, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_branch_bestsellers(uuid, integer, integer) TO anon, authenticated, service_role;

-- ---------------------------------------------------------------- 6) order again rail
CREATE OR REPLACE FUNCTION public.get_my_reorder_products(
  p_branch_id uuid,
  p_limit integer DEFAULT 12
)
RETURNS TABLE (product_id uuid, last_ordered_at timestamptz, times_ordered bigint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH src AS (
    SELECT oi.product_id, oi.barcode, oi.product_name, o.id AS order_id,
           coalesce(o.delivered_at, o.created_at) AS at
    FROM public.order_items oi
    JOIN public.orders o ON o.id = oi.order_id
    WHERE auth.uid() IS NOT NULL
      AND o.user_id = auth.uid()
      AND o.status = 'delivered'
  ),
  resolved AS (
    SELECT public.resolve_branch_product(p_branch_id, s.product_id, s.barcode, s.product_name) AS pid,
           s.order_id, s.at
    FROM src s
  )
  SELECT r.pid AS product_id,
         max(r.at) AS last_ordered_at,
         count(DISTINCT r.order_id)::bigint AS times_ordered
  FROM resolved r
  JOIN public.products p ON p.id = r.pid
  WHERE r.pid IS NOT NULL
    AND p.is_active
    AND coalesce(p.stock_quantity, 0) > 0
  GROUP BY r.pid
  ORDER BY count(DISTINCT r.order_id) DESC, max(r.at) DESC
  LIMIT greatest(coalesce(p_limit, 12), 1);
$$;

REVOKE ALL ON FUNCTION public.get_my_reorder_products(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_my_reorder_products(uuid, integer) TO authenticated, service_role;

-- ---------------------------------------------------------------- 7) one-click reorder
-- Lines of one of MY orders, resolved to the products of the branch the customer is browsing.
CREATE OR REPLACE FUNCTION public.get_reorder_lines(
  p_order_id uuid,
  p_branch_id uuid
)
RETURNS TABLE (
  order_item_id uuid,
  product_name text,
  quantity integer,
  product_id uuid
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT oi.id AS order_item_id,
         oi.product_name,
         oi.quantity,
         public.resolve_branch_product(p_branch_id, oi.product_id, oi.barcode, oi.product_name) AS product_id
  FROM public.order_items oi
  JOIN public.orders o ON o.id = oi.order_id
  WHERE o.id = p_order_id
    AND auth.uid() IS NOT NULL
    AND o.user_id = auth.uid()
  ORDER BY oi.created_at, oi.id;
$$;

REVOKE ALL ON FUNCTION public.get_reorder_lines(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_reorder_lines(uuid, uuid) TO authenticated, service_role;

-- Supabase default privileges also grant EXECUTE to anon on new functions: lock down everything except the public bestsellers RPC.
REVOKE ALL ON FUNCTION public.expire_product_offers(timestamptz) FROM anon;
REVOKE ALL ON FUNCTION public.resolve_branch_product(uuid, uuid, text, text) FROM anon;
REVOKE ALL ON FUNCTION public.get_my_reorder_products(uuid, integer) FROM anon;
REVOKE ALL ON FUNCTION public.get_reorder_lines(uuid, uuid) FROM anon;

NOTIFY pgrst, 'reload schema';
