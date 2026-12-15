-- Quantity offers engine ("اشترِ 2 واحصل على 1" / خصم على الكمية الإضافية).
--
-- Rules live in public.quantity_offers and are scoped to a product, a category, or the
-- whole catalog, optionally limited to specific branches and a schedule window.
-- The same computation (quantity_offer_compute) is used by the cart preview RPC and by
-- create_order_with_stock, so the client can never buy with a discount the server did
-- not calculate itself.

-- ─── 1) Rules table ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.quantity_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  description text NULL,
  -- buy N, get M (M at reward_percent off; 100 = free)
  buy_quantity integer NOT NULL DEFAULT 2 CHECK (buy_quantity >= 1),
  get_quantity integer NOT NULL DEFAULT 1 CHECK (get_quantity >= 1),
  reward_percent numeric(5,2) NOT NULL DEFAULT 100 CHECK (reward_percent > 0 AND reward_percent <= 100),
  scope_kind text NOT NULL DEFAULT 'product' CHECK (scope_kind IN ('product', 'category', 'all')),
  product_id uuid NULL REFERENCES public.products(id) ON DELETE CASCADE,
  category_id uuid NULL REFERENCES public.categories(id) ON DELETE CASCADE,
  -- NULL / empty = every branch
  branch_ids uuid[] NULL,
  starts_at timestamptz NULL,
  ends_at timestamptz NULL,
  is_active boolean NOT NULL DEFAULT true,
  /** Cap on rewarded units per order for this rule (NULL = uncapped). */
  max_rewards_per_order integer NULL CHECK (max_rewards_per_order IS NULL OR max_rewards_per_order >= 1),
  priority integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  CONSTRAINT quantity_offers_scope_target_chk CHECK (
    (scope_kind = 'product' AND product_id IS NOT NULL)
    OR (scope_kind = 'category' AND category_id IS NOT NULL)
    OR scope_kind = 'all'
  ),
  CONSTRAINT quantity_offers_window_chk CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at)
);

CREATE INDEX IF NOT EXISTS idx_quantity_offers_active
  ON public.quantity_offers (is_active, scope_kind);
CREATE INDEX IF NOT EXISTS idx_quantity_offers_product ON public.quantity_offers (product_id);
CREATE INDEX IF NOT EXISTS idx_quantity_offers_category ON public.quantity_offers (category_id);

DROP TRIGGER IF EXISTS set_quantity_offers_updated_at ON public.quantity_offers;
CREATE TRIGGER set_quantity_offers_updated_at
  BEFORE UPDATE ON public.quantity_offers
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.quantity_offers ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.quantity_offers TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON public.quantity_offers TO authenticated;

-- Storefront badges need to read live rules, nothing else.
DROP POLICY IF EXISTS "Quantity offers public read" ON public.quantity_offers;
CREATE POLICY "Quantity offers public read" ON public.quantity_offers
  FOR SELECT TO anon, authenticated
  USING (
    (
      is_active
      AND (starts_at IS NULL OR starts_at <= now())
      AND (ends_at IS NULL OR ends_at >= now())
    )
    OR public.is_super_admin(auth.uid())
    OR COALESCE(public.is_panel_user(), false)
  );

DROP POLICY IF EXISTS "Quantity offers panel manage" ON public.quantity_offers;
CREATE POLICY "Quantity offers panel manage" ON public.quantity_offers
  FOR ALL TO authenticated
  USING (
    public.is_super_admin(auth.uid())
    OR public.has_role(auth.uid(), 'store_admin'::public.app_role)
    OR public.has_role(auth.uid(), 'accountant'::public.app_role)
  )
  WITH CHECK (
    public.is_super_admin(auth.uid())
    OR public.has_role(auth.uid(), 'store_admin'::public.app_role)
    OR public.has_role(auth.uid(), 'accountant'::public.app_role)
  );

-- ─── 2) Order bookkeeping ───────────────────────────────────────────────────
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS offer_discount_amount numeric(12,2) NOT NULL DEFAULT 0;

ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS offer_free_quantity integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS offer_discount numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS quantity_offer_id uuid NULL REFERENCES public.quantity_offers(id) ON DELETE SET NULL;

-- ─── 3) Shared computation (one source of truth) ────────────────────────────
-- Returns { discount, lines: [{ product_id, quantity, unit_price, free_quantity,
--           discount, offer_id, offer_title }] } for a branch + cart payload.
CREATE OR REPLACE FUNCTION public.quantity_offer_compute(p_branch_id uuid, p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item jsonb;
  v_lines jsonb := '[]'::jsonb;
  v_total numeric := 0;
  v_pid uuid;
  v_qty integer;
  v_canonical uuid;
  v_legacy uuid;
  v_category uuid;
  v_price numeric;
  v_alt_price numeric;
  v_alt_unit text;
  v_unit text;
  v_sell text;
  v_free integer;
  v_discount numeric;
  v_offer record;
BEGIN
  IF p_branch_id IS NULL OR p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RETURN jsonb_build_object('discount', 0, 'lines', v_lines);
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
  LOOP
    v_pid := NULLIF(v_item->>'product_id', '')::uuid;
    v_qty := GREATEST(COALESCE((v_item->>'quantity')::integer, 0), 0);
    CONTINUE WHEN v_pid IS NULL OR v_qty <= 0;

    SELECT pb.product_id, pb.legacy_product_id, COALESCE(pb.category_id, p.category_id),
           pb.price, pb.alt_price, p.alt_unit
      INTO v_canonical, v_legacy, v_category, v_price, v_alt_price, v_alt_unit
      FROM public.product_branch pb
      JOIN public.products p ON p.id = pb.product_id
     WHERE pb.branch_id = p_branch_id
       AND pb.is_active
       AND (pb.legacy_product_id = v_pid OR pb.product_id = v_pid)
     ORDER BY CASE WHEN pb.legacy_product_id = v_pid THEN 0 ELSE 1 END
     LIMIT 1;

    CONTINUE WHEN v_canonical IS NULL;

    v_unit := NULLIF(btrim(COALESCE(v_item->>'unit', '')), '');
    v_sell := CASE
      WHEN COALESCE(v_item->>'sell_unit', '') = 'alt' THEN 'alt'
      WHEN v_alt_unit IS NOT NULL AND v_unit IS NOT NULL AND v_unit = btrim(v_alt_unit) THEN 'alt'
      ELSE 'primary'
    END;
    -- price always comes from the branch catalog, never from the client payload
    IF v_sell = 'alt' THEN
      v_price := COALESCE(NULLIF(v_alt_price, 0), v_price);
    END IF;
    CONTINUE WHEN COALESCE(v_price, 0) <= 0;

    SELECT o.id,
           o.title,
           o.reward_percent,
           LEAST(
             (v_qty / (o.buy_quantity + o.get_quantity)) * o.get_quantity,
             COALESCE(o.max_rewards_per_order, 2147483647)
           ) AS free_units
      INTO v_offer
      FROM public.quantity_offers o
     WHERE o.is_active
       AND (o.starts_at IS NULL OR o.starts_at <= now())
       AND (o.ends_at IS NULL OR o.ends_at >= now())
       AND (o.branch_ids IS NULL OR array_length(o.branch_ids, 1) IS NULL OR p_branch_id = ANY (o.branch_ids))
       AND (
         (o.scope_kind = 'product' AND (o.product_id = v_legacy OR o.product_id = v_canonical))
         OR (o.scope_kind = 'category' AND o.category_id = v_category)
         OR o.scope_kind = 'all'
       )
       AND v_qty >= (o.buy_quantity + o.get_quantity)
     ORDER BY
       LEAST(
         (v_qty / (o.buy_quantity + o.get_quantity)) * o.get_quantity,
         COALESCE(o.max_rewards_per_order, 2147483647)
       ) * o.reward_percent DESC,
       o.priority DESC,
       o.created_at ASC
     LIMIT 1;

    CONTINUE WHEN v_offer.id IS NULL OR COALESCE(v_offer.free_units, 0) <= 0;

    v_free := v_offer.free_units;
    v_discount := ROUND(v_free * v_price * v_offer.reward_percent / 100.0, 2);
    CONTINUE WHEN v_discount <= 0;

    v_total := v_total + v_discount;
    v_lines := v_lines || jsonb_build_array(jsonb_build_object(
      'product_id', v_pid,
      'quantity', v_qty,
      'unit_price', v_price,
      'free_quantity', v_free,
      'discount', v_discount,
      'offer_id', v_offer.id,
      'offer_title', v_offer.title
    ));
  END LOOP;

  RETURN jsonb_build_object('discount', ROUND(v_total, 2), 'lines', v_lines);
END;
$$;

REVOKE ALL ON FUNCTION public.quantity_offer_compute(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.quantity_offer_compute(uuid, jsonb) TO anon, authenticated, service_role;

-- Cart/checkout preview (same numbers the order will use).
CREATE OR REPLACE FUNCTION public.quantity_offer_preview(p_branch_id uuid, p_items jsonb)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.quantity_offer_compute(p_branch_id, p_items);
$$;

REVOKE ALL ON FUNCTION public.quantity_offer_preview(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.quantity_offer_preview(uuid, jsonb) TO anon, authenticated, service_role;

-- ─── 4) Order creation enforces the offer server-side ───────────────────────
CREATE OR REPLACE FUNCTION public.create_order_with_stock(p_order jsonb, p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_branch_id uuid;
  v_order public.orders%ROWTYPE;
  v_item jsonb;
  v_product_id uuid;
  v_qty integer;
  v_name text;
  v_image text;
  v_unit_price numeric;
  v_unit text;
  v_barcode text;
  v_sell text;
  v_pack integer;
  v_alt_unit text;
  v_legacy uuid;
  v_canonical uuid;
  v_base integer;
  v_available integer;
  v_available_sell integer;
  v_unavailable jsonb := '[]'::jsonb;
  -- coupon / pricing
  v_uc public.user_coupons%ROWTYPE;
  v_coupon public.coupons%ROWTYPE;
  v_code text;
  v_wallet_id uuid := NULL;
  v_have_coupon boolean := false;
  v_coupon_ok boolean := false;
  v_subtotal numeric := 0;
  v_discount_amount numeric := 0;
  v_after numeric := 0;
  v_base_delivery numeric := 0;
  v_product_disc numeric := 0;
  v_waived numeric := 0;
  v_delivery numeric := 0;
  v_total numeric := 0;
  v_pct numeric;
  v_balance numeric;
  v_applied numeric;
  v_new_balance numeric;
  -- quantity offers
  v_offers jsonb := jsonb_build_object('discount', 0, 'lines', '[]'::jsonb);
  v_offer_disc numeric := 0;
  v_offer_line jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول لإرسال الطلب';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'السلة فارغة';
  END IF;

  IF (p_order->>'user_id') IS DISTINCT FROM v_uid::text THEN
    RAISE EXCEPTION 'لا يمكن إنشاء طلب لمستخدم آخر';
  END IF;

  v_branch_id := NULLIF(p_order->>'branch_id', '')::uuid;
  IF v_branch_id IS NULL THEN
    RAISE EXCEPTION 'الفرع مطلوب';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.branches WHERE id = v_branch_id AND is_active
  ) THEN
    RAISE EXCEPTION 'الفرع غير مفعّل';
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
  LOOP
    v_product_id := NULLIF(v_item->>'product_id', '')::uuid;
    v_qty := GREATEST(COALESCE((v_item->>'quantity')::integer, 0), 0);
    IF v_product_id IS NULL OR v_qty <= 0 THEN
      RAISE EXCEPTION 'عنصر الطلب غير صالح';
    END IF;

    SELECT
      pb.legacy_product_id,
      pb.stock_quantity,
      p.units_per_pack,
      p.alt_unit,
      p.name
    INTO v_legacy, v_available, v_pack, v_alt_unit, v_name
    FROM public.product_branch pb
    JOIN public.products p ON p.id = pb.product_id
    WHERE pb.branch_id = v_branch_id
      AND pb.is_active
      AND (
        pb.legacy_product_id = v_product_id
        OR pb.product_id = v_product_id
      )
    ORDER BY CASE WHEN pb.legacy_product_id = v_product_id THEN 0 ELSE 1 END
    LIMIT 1;

    v_unit := NULLIF(btrim(coalesce(v_item->>'unit', '')), '');
    v_sell := CASE
      WHEN coalesce(v_item->>'sell_unit', '') = 'alt' THEN 'alt'
      WHEN v_alt_unit IS NOT NULL AND v_unit IS NOT NULL AND v_unit = btrim(v_alt_unit) THEN 'alt'
      ELSE 'primary'
    END;
    v_base := public.dual_unit_base_qty(v_pack, v_sell, v_qty);
    v_available_sell := CASE
      WHEN v_sell = 'alt' THEN COALESCE(v_available, 0)
      WHEN COALESCE(v_pack, 1) >= 2 THEN COALESCE(v_available, 0) / v_pack
      ELSE COALESCE(v_available, 0)
    END;

    IF v_legacy IS NULL OR COALESCE(v_available, 0) < v_base THEN
      v_unavailable := v_unavailable || jsonb_build_array(
        jsonb_build_object(
          'id', v_product_id,
          'name', COALESCE(v_name, NULLIF(v_item->>'product_name', ''), 'منتج'),
          'requested', v_qty,
          'available', COALESCE(v_available_sell, 0)
        )
      );
    END IF;
  END LOOP;

  IF jsonb_array_length(v_unavailable) > 0 THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'out_of_stock',
      'unavailable', v_unavailable
    );
  END IF;

  -- ---------- Pricing: quantity offers first, then coupon ----------
  v_subtotal := ROUND(GREATEST(0, COALESCE(NULLIF(p_order->>'subtotal', '')::numeric, 0)), 2);
  v_discount_amount := ROUND(GREATEST(0, COALESCE(NULLIF(p_order->>'discount_amount', '')::numeric, 0)), 2);
  v_base_delivery := ROUND(GREATEST(0, COALESCE(NULLIF(p_order->>'delivery_fee', '')::numeric, 0)), 2);
  v_total := ROUND(GREATEST(0, COALESCE(NULLIF(p_order->>'total', '')::numeric, 0)), 2);
  v_delivery := v_base_delivery;

  -- Recomputed from the live rules + branch prices; the client payload is never trusted.
  v_offers := public.quantity_offer_compute(v_branch_id, p_items);
  v_offer_disc := ROUND(GREATEST(0, COALESCE((v_offers->>'discount')::numeric, 0)), 2);
  v_offer_disc := LEAST(v_offer_disc, GREATEST(0, v_subtotal - v_discount_amount));

  v_after := ROUND(GREATEST(0, v_subtotal - v_discount_amount - v_offer_disc), 2);

  v_code := NULLIF(btrim(coalesce(p_order->>'coupon_code', '')), '');

  IF NULLIF(p_order->>'user_coupon_id', '') IS NOT NULL THEN
    PERFORM public.expire_user_coupons(v_uid);

    SELECT * INTO v_uc
    FROM public.user_coupons
    WHERE id = (p_order->>'user_coupon_id')::uuid
    FOR UPDATE;

    IF NOT FOUND OR v_uc.user_id <> v_uid THEN
      RAISE EXCEPTION 'القسيمة غير موجودة';
    END IF;
    IF v_uc.status <> 'available' OR v_uc.uses_remaining <= 0 THEN
      RAISE EXCEPTION 'القسيمة غير صالحة للاستخدام';
    END IF;
    IF v_uc.expires_at IS NOT NULL AND v_uc.expires_at < now() THEN
      RAISE EXCEPTION 'انتهت صلاحية القسيمة';
    END IF;

    v_wallet_id := v_uc.id;
    SELECT * INTO v_coupon FROM public.coupons WHERE id = v_uc.coupon_id FOR UPDATE;
    v_coupon_ok := FOUND;
    v_have_coupon := true;
  ELSIF v_code IS NOT NULL THEN
    SELECT * INTO v_coupon
    FROM public.coupons
    WHERE lower(code) = lower(v_code)
    FOR UPDATE;
    v_coupon_ok := FOUND;
    v_have_coupon := true;
  END IF;

  IF v_have_coupon THEN
    IF NOT v_coupon_ok OR v_coupon.is_active IS NOT TRUE THEN
      RAISE EXCEPTION 'كود القسيمة غير صالح';
    END IF;
    IF v_coupon.starts_at IS NOT NULL AND v_coupon.starts_at > now() THEN
      RAISE EXCEPTION 'القسيمة لم تبدأ بعد';
    END IF;
    IF v_coupon.ends_at IS NOT NULL AND v_coupon.ends_at < now() THEN
      RAISE EXCEPTION 'انتهت صلاحية القسيمة';
    END IF;
    IF v_coupon.assigned_user_id IS NOT NULL AND v_coupon.assigned_user_id <> v_uid THEN
      RAISE EXCEPTION 'هذا الكوبون مخصص لمستفيد آخر';
    END IF;
    IF v_coupon.audience = 'first_order' AND EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.user_id = v_uid AND o.status IS DISTINCT FROM 'cancelled'::public.order_status
    ) THEN
      RAISE EXCEPTION 'هذه القسيمة متاحة للطلب الأول فقط';
    END IF;
    IF v_subtotal < COALESCE(v_coupon.min_order_amount, 0) THEN
      RAISE EXCEPTION 'الحد الأدنى لاستخدام القسيمة % ر.س', v_coupon.min_order_amount;
    END IF;
    IF v_coupon.max_total_claims IS NOT NULL AND v_coupon.kind <> 'prepaid' AND (
      SELECT count(*) FROM public.coupon_redemptions r WHERE r.coupon_id = v_coupon.id
    ) >= v_coupon.max_total_claims THEN
      RAISE EXCEPTION 'انتهت كمية القسيمة';
    END IF;
    -- direct code redemption (no wallet): enforce per-user limit here
    IF v_wallet_id IS NULL AND v_coupon.kind <> 'prepaid' AND (
      SELECT count(*) FROM public.coupon_redemptions r
      WHERE r.coupon_id = v_coupon.id AND r.user_id = v_uid
    ) >= v_coupon.max_redemptions_per_user THEN
      RAISE EXCEPTION 'سبق لك استخدام هذه القسيمة';
    END IF;

    IF v_coupon.kind = 'percent' THEN
      v_pct := LEAST(100, GREATEST(0, COALESCE(v_coupon.value, 0)));
      v_product_disc := ROUND(v_after * v_pct / 100.0, 2);
    ELSIF v_coupon.kind = 'fixed' THEN
      v_product_disc := ROUND(LEAST(v_after, GREATEST(0, COALESCE(v_coupon.value, 0))), 2);
    ELSIF v_coupon.kind = 'free_delivery' THEN
      v_waived := v_base_delivery;
    ELSIF v_coupon.kind = 'prepaid' THEN
      v_balance := GREATEST(0, COALESCE(v_coupon.prepaid_balance, 0));
      IF v_balance <= 0 THEN
        RAISE EXCEPTION 'رصيد الكوبون المدفوع منتهٍ';
      END IF;
      v_applied := ROUND(LEAST(v_balance, v_after + v_base_delivery), 2);
      IF v_applied <= 0 THEN
        RAISE EXCEPTION 'لا يمكن تطبيق القسيمة على هذا الطلب';
      END IF;
      v_product_disc := ROUND(LEAST(v_applied, v_after), 2);
      v_waived := ROUND(LEAST(GREATEST(0, v_applied - v_product_disc), v_base_delivery), 2);
    ELSE
      RAISE EXCEPTION 'نوع القسيمة غير مدعوم';
    END IF;

    IF v_coupon.kind = 'free_delivery' AND v_waived <= 0 THEN
      -- nothing to waive (delivery already free): do not consume the voucher
      v_have_coupon := false;
      v_wallet_id := NULL;
      v_product_disc := 0;
    ELSIF ROUND(v_product_disc + v_waived, 2) <= 0 THEN
      RAISE EXCEPTION 'لا يمكن تطبيق القسيمة على هذا المبلغ';
    END IF;

    IF v_have_coupon THEN
      v_delivery := ROUND(GREATEST(0, v_base_delivery - v_waived), 2);
    END IF;
  END IF;

  -- same math as checkout: total = subtotal - account discount - quantity offers
  --                                - coupon discount + effective delivery
  IF v_have_coupon OR v_offer_disc > 0 THEN
    v_total := ROUND(GREATEST(0, v_after - v_product_disc + v_delivery), 2);
  END IF;

  PERFORM set_config('app.catalog_sync', '1', true);

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
  LOOP
    v_product_id := (v_item->>'product_id')::uuid;
    v_qty := (v_item->>'quantity')::integer;
    v_unit := NULLIF(btrim(coalesce(v_item->>'unit', '')), '');

    SELECT
      pb.product_id,
      pb.legacy_product_id,
      p.units_per_pack,
      p.alt_unit,
      p.name
    INTO v_canonical, v_legacy, v_pack, v_alt_unit, v_name
    FROM public.product_branch pb
    JOIN public.products p ON p.id = pb.product_id
    WHERE pb.branch_id = v_branch_id
      AND (
        pb.legacy_product_id = v_product_id
        OR pb.product_id = v_product_id
      )
    ORDER BY CASE WHEN pb.legacy_product_id = v_product_id THEN 0 ELSE 1 END
    LIMIT 1
    FOR UPDATE OF pb;

    v_sell := CASE
      WHEN coalesce(v_item->>'sell_unit', '') = 'alt' THEN 'alt'
      WHEN v_alt_unit IS NOT NULL AND v_unit IS NOT NULL AND v_unit = btrim(v_alt_unit) THEN 'alt'
      ELSE 'primary'
    END;
    v_base := public.dual_unit_base_qty(v_pack, v_sell, v_qty);

    UPDATE public.product_branch
    SET stock_quantity = stock_quantity - v_base
    WHERE product_id = v_canonical
      AND branch_id = v_branch_id
      AND stock_quantity >= v_base;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'OUT_OF_STOCK:%',
        jsonb_build_object(
          'success', false,
          'code', 'out_of_stock',
          'unavailable', jsonb_build_array(
            jsonb_build_object(
              'id', v_product_id,
              'name', COALESCE(v_name, 'منتج'),
              'requested', v_qty,
              'available', 0
            )
          )
        )::text;
    END IF;

    UPDATE public.products
    SET stock_quantity = GREATEST(stock_quantity - v_base, 0)
    WHERE id = COALESCE(v_legacy, v_canonical);
  END LOOP;

  INSERT INTO public.orders (
    user_id, customer_name, customer_phone, delivery_address, delivery_lat, delivery_lng,
    subtotal, discount_percent, discount_amount, delivery_fee, total, status, payment_method,
    branch_id, national_address, notes, customer_note, shopping_source, stock_restored,
    user_coupon_id, coupon_code, coupon_discount_amount, coupon_delivery_waived,
    offer_discount_amount
  ) VALUES (
    v_uid,
    NULLIF(p_order->>'customer_name', ''),
    NULLIF(p_order->>'customer_phone', ''),
    NULLIF(p_order->>'delivery_address', ''),
    NULLIF(p_order->>'delivery_lat', '')::double precision,
    NULLIF(p_order->>'delivery_lng', '')::double precision,
    COALESCE((p_order->>'subtotal')::numeric, 0),
    COALESCE((p_order->>'discount_percent')::numeric, 0),
    COALESCE((p_order->>'discount_amount')::numeric, 0),
    CASE WHEN v_have_coupon THEN v_delivery ELSE COALESCE((p_order->>'delivery_fee')::numeric, 0) END,
    CASE WHEN v_have_coupon OR v_offer_disc > 0 THEN v_total ELSE COALESCE((p_order->>'total')::numeric, 0) END,
    COALESCE(NULLIF(p_order->>'status', ''), 'pending')::public.order_status,
    COALESCE(NULLIF(p_order->>'payment_method', ''), 'cash'),
    v_branch_id,
    NULLIF(p_order->>'national_address', ''),
    NULLIF(p_order->>'notes', ''),
    NULLIF(p_order->>'customer_note', ''),
    NULLIF(p_order->>'shopping_source', ''),
    false,
    CASE WHEN v_have_coupon THEN v_wallet_id ELSE NULL END,
    CASE WHEN v_have_coupon THEN COALESCE(v_coupon.code, v_code) ELSE NULL END,
    CASE WHEN v_have_coupon THEN v_product_disc ELSE 0 END,
    CASE WHEN v_have_coupon THEN v_waived ELSE 0 END,
    v_offer_disc
  )
  RETURNING * INTO v_order;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
  LOOP
    v_product_id := (v_item->>'product_id')::uuid;
    v_qty := (v_item->>'quantity')::integer;
    v_name := COALESCE(NULLIF(v_item->>'product_name', ''), 'منتج');
    v_image := NULLIF(v_item->>'product_image', '');
    v_unit_price := COALESCE((v_item->>'unit_price')::numeric, 0);
    v_barcode := NULLIF(v_item->>'barcode', '');
    v_unit := NULLIF(btrim(coalesce(v_item->>'unit', '')), '');

    SELECT p.units_per_pack, p.alt_unit
    INTO v_pack, v_alt_unit
    FROM public.product_branch pb
    JOIN public.products p ON p.id = pb.product_id
    WHERE pb.branch_id = v_branch_id
      AND (pb.legacy_product_id = v_product_id OR pb.product_id = v_product_id)
    ORDER BY CASE WHEN pb.legacy_product_id = v_product_id THEN 0 ELSE 1 END
    LIMIT 1;

    v_sell := CASE
      WHEN coalesce(v_item->>'sell_unit', '') = 'alt' THEN 'alt'
      WHEN v_alt_unit IS NOT NULL AND v_unit IS NOT NULL AND v_unit = btrim(v_alt_unit) THEN 'alt'
      ELSE 'primary'
    END;
    v_base := public.dual_unit_base_qty(v_pack, v_sell, v_qty);

    SELECT line INTO v_offer_line
    FROM jsonb_array_elements(COALESCE(v_offers->'lines', '[]'::jsonb)) AS t(line)
    WHERE (line->>'product_id')::uuid = v_product_id
    LIMIT 1;

    INSERT INTO public.order_items (
      order_id, product_id, barcode, product_name, product_image,
      quantity, unit_price, total_price, stock_units,
      offer_free_quantity, offer_discount, quantity_offer_id
    ) VALUES (
      v_order.id,
      v_product_id,
      v_barcode,
      v_name,
      v_image,
      v_qty,
      v_unit_price,
      COALESCE((v_item->>'total_price')::numeric, v_unit_price * v_qty),
      v_base,
      COALESCE((v_offer_line->>'free_quantity')::integer, 0),
      COALESCE((v_offer_line->>'discount')::numeric, 0),
      NULLIF(v_offer_line->>'offer_id', '')::uuid
    );
    v_offer_line := NULL;
  END LOOP;

  -- ---------- Coupon: record redemption + consume wallet / prepaid balance ----------
  IF v_have_coupon THEN
    INSERT INTO public.coupon_redemptions (
      user_coupon_id, coupon_id, order_id, user_id, discount_amount, delivery_waived
    ) VALUES (
      v_wallet_id, v_coupon.id, v_order.id, v_uid, v_product_disc, v_waived
    );

    IF v_coupon.kind = 'prepaid' THEN
      v_new_balance := ROUND(GREATEST(0, COALESCE(v_coupon.prepaid_balance, 0) - (v_product_disc + v_waived)), 2);

      UPDATE public.coupons
      SET
        prepaid_balance = v_new_balance,
        is_active = CASE
          WHEN prepaid_single_use THEN false
          WHEN v_new_balance <= 0 THEN false
          ELSE is_active
        END,
        updated_at = now()
      WHERE id = v_coupon.id;

      IF v_wallet_id IS NOT NULL THEN
        UPDATE public.user_coupons
        SET
          uses_remaining = CASE
            WHEN v_coupon.prepaid_single_use OR v_new_balance <= 0 THEN 0
            ELSE uses_remaining
          END,
          status = CASE
            WHEN v_coupon.prepaid_single_use OR v_new_balance <= 0 THEN 'used'
            ELSE status
          END,
          updated_at = now()
        WHERE id = v_wallet_id;
      END IF;
    ELSE
      IF v_coupon.max_total_claims IS NOT NULL THEN
        UPDATE public.coupons c
        SET is_active = false, updated_at = now()
        WHERE c.id = v_coupon.id
          AND (SELECT count(*) FROM public.coupon_redemptions r WHERE r.coupon_id = c.id) >= c.max_total_claims;
      END IF;

      IF v_wallet_id IS NOT NULL THEN
        UPDATE public.user_coupons
        SET
          uses_remaining = GREATEST(0, uses_remaining - 1),
          status = CASE WHEN uses_remaining - 1 <= 0 THEN 'used' ELSE status END,
          updated_at = now()
        WHERE id = v_wallet_id;
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'order', to_jsonb(v_order),
    'pricing', jsonb_build_object(
      'subtotal', v_subtotal,
      'discount_amount', v_discount_amount,
      'offer_discount', v_offer_disc,
      'offer_lines', COALESCE(v_offers->'lines', '[]'::jsonb),
      'coupon_discount', CASE WHEN v_have_coupon THEN v_product_disc ELSE 0 END,
      'delivery_waived', CASE WHEN v_have_coupon THEN v_waived ELSE 0 END,
      'delivery_fee', v_order.delivery_fee,
      'total', v_order.total
    )
  );
END;
$function$;

-- ─── 5) Panel access for the new page ───────────────────────────────────────
CREATE OR REPLACE FUNCTION public.sync_staff_roles_from_nav(p_user_id uuid, p_nav_paths text[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_paths text[] := COALESCE(p_nav_paths, '{}'::text[]);
  v_need_inventory boolean := false;
  v_need_support boolean := false;
  v_need_accountant boolean := false;
  v_need_store boolean := false;
  v_path text;
BEGIN
  -- Drop synced staff roles (keep site_admin untouched here)
  DELETE FROM public.user_roles
  WHERE user_id = p_user_id
    AND role IN (
      'accountant'::public.app_role,
      'inventory'::public.app_role,
      'support'::public.app_role,
      'store_admin'::public.app_role
    );

  IF public.has_role(p_user_id, 'site_admin'::public.app_role) THEN
    RETURN;
  END IF;

  FOREACH v_path IN ARRAY v_paths LOOP
    IF v_path IN ('/admin/products', '/admin/categories') THEN
      v_need_inventory := true;
    ELSIF v_path IN ('/admin/customers', '/admin/complaints', '/admin/ratings') THEN
      v_need_support := true;
    ELSIF v_path IN (
      '/admin/sales', '/admin/payments', '/admin/collections', '/admin/pos',
      '/admin/drivers', '/admin/store-credit'
    ) THEN
      v_need_accountant := true;
    ELSIF v_path IN (
      '/admin/orders', '/admin/branches', '/admin/delivery',
      '/admin/announcements', '/admin/settings', '/admin/home',
      '/admin/quantity-offers'
    ) THEN
      v_need_store := true;
    END IF;
  END LOOP;

  -- If only /admin selected, still need a panel role for login
  IF NOT v_need_inventory AND NOT v_need_support AND NOT v_need_accountant AND NOT v_need_store THEN
    IF array_length(v_paths, 1) IS NOT NULL THEN
      v_need_support := true;
    END IF;
  END IF;

  IF v_need_inventory THEN
    INSERT INTO public.user_roles (user_id, role)
    VALUES (p_user_id, 'inventory'::public.app_role)
    ON CONFLICT (user_id, role) DO NOTHING;
  END IF;
  IF v_need_support THEN
    INSERT INTO public.user_roles (user_id, role)
    VALUES (p_user_id, 'support'::public.app_role)
    ON CONFLICT (user_id, role) DO NOTHING;
  END IF;
  IF v_need_accountant THEN
    INSERT INTO public.user_roles (user_id, role)
    VALUES (p_user_id, 'accountant'::public.app_role)
    ON CONFLICT (user_id, role) DO NOTHING;
  END IF;
  IF v_need_store THEN
    INSERT INTO public.user_roles (user_id, role)
    VALUES (p_user_id, 'store_admin'::public.app_role)
    ON CONFLICT (user_id, role) DO NOTHING;
  END IF;
END;
$function$;

NOTIFY pgrst, 'reload schema';
