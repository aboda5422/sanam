-- Facets for the storefront category filters (brand / unit / price range).
-- Computed in SQL over catalog_branch_products so the grid never has to download the
-- whole category just to build its filter options.

CREATE OR REPLACE FUNCTION public.category_filter_facets(
  p_branch_id uuid,
  p_category_id uuid,
  p_in_stock_only boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_result jsonb;
BEGIN
  IF p_branch_id IS NULL OR p_category_id IS NULL THEN
    RETURN jsonb_build_object(
      'brands', '[]'::jsonb, 'units', '[]'::jsonb,
      'min_price', 0, 'max_price', 0, 'offers_count', 0, 'total', 0
    );
  END IF;

  WITH rows AS (
    SELECT v.brand, v.unit, v.price, v.has_offer, v.stock_quantity
    FROM public.catalog_branch_products v
    WHERE v.branch_id = p_branch_id
      AND v.category_id = p_category_id
      AND v.is_active
      AND (NOT COALESCE(p_in_stock_only, true) OR v.stock_quantity > 0)
      AND COALESCE(v.price, 0) > 0
  ),
  brands AS (
    SELECT jsonb_agg(x ORDER BY (x->>'count')::int DESC, x->>'name') AS list
    FROM (
      SELECT jsonb_build_object('name', btrim(brand), 'count', count(*)) AS x
      FROM rows
      WHERE NULLIF(btrim(COALESCE(brand, '')), '') IS NOT NULL
      GROUP BY btrim(brand)
      ORDER BY count(*) DESC
      LIMIT 40
    ) t
  ),
  units AS (
    SELECT jsonb_agg(x ORDER BY (x->>'count')::int DESC, x->>'name') AS list
    FROM (
      SELECT jsonb_build_object('name', btrim(unit), 'count', count(*)) AS x
      FROM rows
      WHERE NULLIF(btrim(COALESCE(unit, '')), '') IS NOT NULL
      GROUP BY btrim(unit)
      ORDER BY count(*) DESC
      LIMIT 20
    ) t
  )
  SELECT jsonb_build_object(
    'brands', COALESCE((SELECT list FROM brands), '[]'::jsonb),
    'units', COALESCE((SELECT list FROM units), '[]'::jsonb),
    'min_price', COALESCE((SELECT floor(min(price)) FROM rows), 0),
    'max_price', COALESCE((SELECT ceil(max(price)) FROM rows), 0),
    'offers_count', COALESCE((SELECT count(*) FROM rows WHERE has_offer), 0),
    'in_stock_count', COALESCE((SELECT count(*) FROM rows WHERE stock_quantity > 0), 0),
    'total', COALESCE((SELECT count(*) FROM rows), 0)
  )
  INTO v_result;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.category_filter_facets(uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.category_filter_facets(uuid, uuid, boolean)
  TO anon, authenticated, service_role;

-- Keeps the filtered grid fast (brand/price/stock scans inside one branch+category).
CREATE INDEX IF NOT EXISTS idx_product_branch_branch_category_price
  ON public.product_branch (branch_id, category_id, price)
  WHERE is_active;

NOTIFY pgrst, 'reload schema';
