-- Out-of-stock alternatives: the customer picks a substitute or drops the line.
--
--  * Checkout: product_alternatives() powers the "منتج بديل" dialog when
--    create_order_with_stock reports an unavailable item.
--  * Preparation: the preparer flags a line as unavailable, the customer then either
--    swaps it for a suggested product (charged at the ORIGINAL line price, so the
--    customer never pays more for a stock failure) or cancels that single line.
--  * Everything is recorded on order_items so invoices and support can see the swap.

-- ─── 1) Columns ─────────────────────────────────────────────────────────────
ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS substitution_status text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS original_product_id uuid NULL,
  ADD COLUMN IF NOT EXISTS original_product_name text NULL,
  ADD COLUMN IF NOT EXISTS original_unit_price numeric(12,2) NULL,
  ADD COLUMN IF NOT EXISTS substitution_note text NULL,
  ADD COLUMN IF NOT EXISTS substitution_requested_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS substitution_requested_by uuid NULL,
  ADD COLUMN IF NOT EXISTS substitution_decided_at timestamptz NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_items_substitution_status_chk'
  ) THEN
    ALTER TABLE public.order_items
      ADD CONSTRAINT order_items_substitution_status_chk
      CHECK (substitution_status IN ('none', 'pending_customer', 'substituted', 'cancelled'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_order_items_substitution_pending
  ON public.order_items (order_id)
  WHERE substitution_status = 'pending_customer';

-- Amount the store still owes the customer for lines cancelled after payment.
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS refund_due_amount numeric(12,2) NOT NULL DEFAULT 0;

-- Substitution notices ride the existing order chat.
ALTER TABLE public.order_messages DROP CONSTRAINT IF EXISTS order_messages_message_type_check;
ALTER TABLE public.order_messages
  ADD CONSTRAINT order_messages_message_type_check CHECK (
    message_type = ANY (ARRAY[
      'text', 'image', 'system', 'cancel_request', 'edit_request',
      'return_for_edit', 'cancel_confirmed', 'edit_submitted', 'stock_issue'
    ])
  );

-- ─── 2) Alternatives for a product in a branch ──────────────────────────────
CREATE OR REPLACE FUNCTION public.product_alternatives(
  p_product_id uuid,
  p_branch_id uuid,
  p_limit integer DEFAULT 6,
  p_min_stock integer DEFAULT 1
)
RETURNS TABLE (
  product_id uuid,
  name text,
  image text,
  price numeric,
  brand text,
  unit text,
  stock_quantity integer,
  same_brand boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_canonical uuid;
  v_legacy uuid;
  v_category uuid;
  v_brand text;
  v_price numeric;
BEGIN
  IF p_product_id IS NULL OR p_branch_id IS NULL THEN
    RETURN;
  END IF;

  SELECT pb.product_id, pb.legacy_product_id, COALESCE(pb.category_id, p.category_id), p.brand, pb.price
    INTO v_canonical, v_legacy, v_category, v_brand, v_price
    FROM public.product_branch pb
    JOIN public.products p ON p.id = pb.product_id
   WHERE pb.branch_id = p_branch_id
     AND (pb.legacy_product_id = p_product_id OR pb.product_id = p_product_id)
   ORDER BY CASE WHEN pb.legacy_product_id = p_product_id THEN 0 ELSE 1 END
   LIMIT 1;

  IF v_canonical IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    COALESCE(pb.legacy_product_id, pb.product_id) AS product_id,
    p.name,
    COALESCE(NULLIF(p.image, ''), '/placeholder.webp') AS image,
    ROUND(pb.price, 2) AS price,
    p.brand,
    p.unit,
    pb.stock_quantity,
    (v_brand IS NOT NULL AND p.brand = v_brand) AS same_brand
  FROM public.product_branch pb
  JOIN public.products p ON p.id = pb.product_id
  WHERE pb.branch_id = p_branch_id
    AND pb.is_active
    AND p.is_active
    AND pb.stock_quantity >= GREATEST(1, COALESCE(p_min_stock, 1))
    AND pb.product_id <> v_canonical
    AND (pb.legacy_product_id IS NULL OR pb.legacy_product_id <> COALESCE(v_legacy, p_product_id))
    AND COALESCE(pb.price, 0) > 0
    -- never suggest something much pricier than what the customer wanted
    AND (v_price IS NULL OR pb.price <= v_price * 1.3)
    AND (
      (v_category IS NOT NULL AND COALESCE(pb.category_id, p.category_id) = v_category)
      OR (v_brand IS NOT NULL AND p.brand = v_brand)
    )
  ORDER BY
    (v_brand IS NOT NULL AND p.brand = v_brand) DESC,
    abs(COALESCE(pb.price, 0) - COALESCE(v_price, 0)) ASC,
    pb.stock_quantity DESC
  LIMIT GREATEST(1, COALESCE(p_limit, 6));
END;
$$;

REVOKE ALL ON FUNCTION public.product_alternatives(uuid, uuid, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.product_alternatives(uuid, uuid, integer, integer)
  TO anon, authenticated, service_role;

-- Alternatives for a specific order line (owner / preparer / panel only).
CREATE OR REPLACE FUNCTION public.order_item_alternatives(p_order_item_id uuid, p_limit integer DEFAULT 6)
RETURNS TABLE (
  product_id uuid,
  name text,
  image text,
  price numeric,
  brand text,
  unit text,
  stock_quantity integer,
  same_brand boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_item public.order_items%ROWTYPE;
  v_order public.orders%ROWTYPE;
BEGIN
  SELECT * INTO v_item FROM public.order_items WHERE id = p_order_item_id;
  IF v_item.id IS NULL THEN
    RAISE EXCEPTION 'الصنف غير موجود';
  END IF;
  SELECT * INTO v_order FROM public.orders WHERE id = v_item.order_id;

  IF v_uid IS NULL
     OR NOT (
       v_order.user_id = v_uid
       OR v_order.preparer_id = v_uid
       OR public.is_super_admin(v_uid)
       OR COALESCE(public.is_panel_user(), false)
     ) THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;

  RETURN QUERY
  SELECT * FROM public.product_alternatives(
    COALESCE(v_item.original_product_id, v_item.product_id),
    v_order.branch_id,
    p_limit,
    GREATEST(1, COALESCE(v_item.stock_units, v_item.quantity, 1))
  );
END;
$$;

REVOKE ALL ON FUNCTION public.order_item_alternatives(uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.order_item_alternatives(uuid, integer) TO authenticated, service_role;

-- ─── 3) Preparer flags a line as unavailable ────────────────────────────────
CREATE OR REPLACE FUNCTION public.preparer_report_unavailable(
  p_order_item_id uuid,
  p_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_item public.order_items%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_note text := NULLIF(btrim(COALESCE(p_note, '')), '');
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;

  SELECT * INTO v_item FROM public.order_items WHERE id = p_order_item_id FOR UPDATE;
  IF v_item.id IS NULL THEN
    RAISE EXCEPTION 'الصنف غير موجود';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_item.order_id FOR UPDATE;
  IF v_order.id IS NULL THEN
    RAISE EXCEPTION 'الطلب غير موجود';
  END IF;

  IF NOT (
    (public.is_order_preparer(v_uid) AND v_order.preparer_id = v_uid)
    OR public.is_super_admin(v_uid)
    OR public.has_role(v_uid, 'store_admin'::public.app_role)
  ) THEN
    RAISE EXCEPTION 'هذا الطلب ليس ضمن مسؤوليتك';
  END IF;

  IF v_order.status NOT IN ('pending'::public.order_status, 'preparing'::public.order_status) THEN
    RAISE EXCEPTION 'الطلب ليس في مرحلة التحضير';
  END IF;

  IF v_item.substitution_status IN ('substituted', 'cancelled') THEN
    RAISE EXCEPTION 'تمت معالجة هذا الصنف مسبقاً';
  END IF;

  UPDATE public.order_items
  SET substitution_status = 'pending_customer',
      substitution_note = v_note,
      substitution_requested_at = now(),
      substitution_requested_by = v_uid,
      prepared_qty = 0,
      prepared_at = NULL
  WHERE id = p_order_item_id
  RETURNING * INTO v_item;

  PERFORM public._insert_order_message(
    v_order.id,
    v_uid,
    'preparer',
    'الصنف «' || COALESCE(v_item.product_name, 'منتج') || '» غير متوفر حالياً. '
      || 'اختر بديلاً مناسباً أو ألغِ الصنف من الطلب.'
      || COALESCE(' ملاحظة: ' || v_note, ''),
    'stock_issue'
  );

  RETURN jsonb_build_object(
    'success', true,
    'item_id', v_item.id,
    'status', v_item.substitution_status
  );
END;
$$;

REVOKE ALL ON FUNCTION public.preparer_report_unavailable(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.preparer_report_unavailable(uuid, text) TO authenticated, service_role;

-- ─── 4) Customer picks a substitute (same price as the original line) ───────
CREATE OR REPLACE FUNCTION public.customer_choose_substitute(
  p_order_item_id uuid,
  p_product_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_item public.order_items%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_units integer;
  v_canonical uuid;
  v_legacy uuid;
  v_new record;
  v_original_id uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;

  SELECT * INTO v_item FROM public.order_items WHERE id = p_order_item_id FOR UPDATE;
  IF v_item.id IS NULL THEN
    RAISE EXCEPTION 'الصنف غير موجود';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_item.order_id FOR UPDATE;
  IF v_order.user_id IS DISTINCT FROM v_uid
     AND NOT public.is_super_admin(v_uid)
     AND NOT COALESCE(public.is_panel_user(), false) THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;

  IF v_item.substitution_status <> 'pending_customer' THEN
    RAISE EXCEPTION 'لا يوجد طلب بديل على هذا الصنف';
  END IF;
  IF v_order.status IN ('delivered'::public.order_status, 'cancelled'::public.order_status) THEN
    RAISE EXCEPTION 'لا يمكن تعديل طلب منتهٍ';
  END IF;

  v_units := GREATEST(1, COALESCE(v_item.stock_units, v_item.quantity, 1));

  SELECT pb.product_id, pb.legacy_product_id, p.name, p.image, p.barcode, pb.price, pb.stock_quantity
    INTO v_new
    FROM public.product_branch pb
    JOIN public.products p ON p.id = pb.product_id
   WHERE pb.branch_id = v_order.branch_id
     AND pb.is_active
     AND (pb.legacy_product_id = p_product_id OR pb.product_id = p_product_id)
   ORDER BY CASE WHEN pb.legacy_product_id = p_product_id THEN 0 ELSE 1 END
   LIMIT 1
   FOR UPDATE OF pb;

  IF v_new.product_id IS NULL THEN
    RAISE EXCEPTION 'المنتج البديل غير متاح في هذا الفرع';
  END IF;
  IF COALESCE(v_new.stock_quantity, 0) < v_units THEN
    RAISE EXCEPTION 'الكمية المتاحة من البديل غير كافية';
  END IF;

  PERFORM set_config('app.catalog_sync', '1', true);

  v_original_id := COALESCE(v_item.original_product_id, v_item.product_id);

  -- give the original units back
  IF v_original_id IS NOT NULL THEN
    UPDATE public.products
    SET stock_quantity = stock_quantity + v_units
    WHERE id = v_original_id;

    SELECT pb.product_id INTO v_canonical
    FROM public.product_branch pb
    WHERE pb.branch_id = v_order.branch_id
      AND (pb.legacy_product_id = v_original_id OR pb.product_id = v_original_id)
    ORDER BY CASE WHEN pb.legacy_product_id = v_original_id THEN 0 ELSE 1 END
    LIMIT 1;

    IF v_canonical IS NOT NULL THEN
      UPDATE public.product_branch
      SET stock_quantity = stock_quantity + v_units
      WHERE product_id = v_canonical AND branch_id = v_order.branch_id;
    END IF;
  END IF;

  -- take the substitute units
  UPDATE public.product_branch
  SET stock_quantity = stock_quantity - v_units
  WHERE product_id = v_new.product_id
    AND branch_id = v_order.branch_id
    AND stock_quantity >= v_units;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'الكمية المتاحة من البديل غير كافية';
  END IF;

  v_legacy := COALESCE(v_new.legacy_product_id, v_new.product_id);
  UPDATE public.products
  SET stock_quantity = GREATEST(stock_quantity - v_units, 0)
  WHERE id = v_legacy;

  -- the customer keeps the original price: a stock failure must not cost them more
  UPDATE public.order_items
  SET original_product_id = COALESCE(original_product_id, v_item.product_id),
      original_product_name = COALESCE(original_product_name, v_item.product_name),
      original_unit_price = COALESCE(original_unit_price, v_item.unit_price),
      product_id = v_legacy,
      product_name = v_new.name,
      product_image = COALESCE(NULLIF(v_new.image, ''), product_image),
      barcode = v_new.barcode,
      substitution_status = 'substituted',
      substitution_decided_at = now(),
      prepared_qty = 0,
      prepared_at = NULL
  WHERE id = p_order_item_id
  RETURNING * INTO v_item;

  PERFORM public._insert_order_message(
    v_order.id,
    v_uid,
    'customer',
    'تم اختيار بديل: «' || COALESCE(v_item.original_product_name, 'منتج') || '» ← «'
      || v_item.product_name || '» بنفس السعر.',
    'stock_issue'
  );

  RETURN jsonb_build_object(
    'success', true,
    'item_id', v_item.id,
    'product_id', v_item.product_id,
    'product_name', v_item.product_name,
    'unit_price', v_item.unit_price,
    'status', v_item.substitution_status
  );
END;
$$;

REVOKE ALL ON FUNCTION public.customer_choose_substitute(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.customer_choose_substitute(uuid, uuid) TO authenticated, service_role;

-- ─── 5) Customer drops the unavailable line ─────────────────────────────────
CREATE OR REPLACE FUNCTION public.customer_cancel_unavailable_item(p_order_item_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_item public.order_items%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_units integer;
  v_canonical uuid;
  v_amount numeric;
  v_paid boolean;
  v_refund_due numeric := 0;
  v_remaining integer;
  v_product_id uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;

  SELECT * INTO v_item FROM public.order_items WHERE id = p_order_item_id FOR UPDATE;
  IF v_item.id IS NULL THEN
    RAISE EXCEPTION 'الصنف غير موجود';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_item.order_id FOR UPDATE;
  IF v_order.user_id IS DISTINCT FROM v_uid
     AND NOT public.is_super_admin(v_uid)
     AND NOT COALESCE(public.is_panel_user(), false) THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;

  IF v_item.substitution_status <> 'pending_customer' THEN
    RAISE EXCEPTION 'لا يوجد طلب بديل على هذا الصنف';
  END IF;
  IF v_order.status IN ('delivered'::public.order_status, 'cancelled'::public.order_status) THEN
    RAISE EXCEPTION 'لا يمكن تعديل طلب منتهٍ';
  END IF;

  v_units := GREATEST(0, COALESCE(v_item.stock_units, v_item.quantity, 0));
  v_amount := ROUND(GREATEST(0, COALESCE(v_item.total_price, 0)), 2);
  v_paid := v_order.payment_status = 'paid'::public.payment_status;
  v_product_id := COALESCE(v_item.original_product_id, v_item.product_id);

  PERFORM set_config('app.catalog_sync', '1', true);

  IF v_units > 0 AND v_product_id IS NOT NULL THEN
    UPDATE public.products
    SET stock_quantity = stock_quantity + v_units
    WHERE id = v_product_id;

    SELECT pb.product_id INTO v_canonical
    FROM public.product_branch pb
    WHERE pb.branch_id = v_order.branch_id
      AND (pb.legacy_product_id = v_product_id OR pb.product_id = v_product_id)
    ORDER BY CASE WHEN pb.legacy_product_id = v_product_id THEN 0 ELSE 1 END
    LIMIT 1;

    IF v_canonical IS NOT NULL THEN
      UPDATE public.product_branch
      SET stock_quantity = stock_quantity + v_units
      WHERE product_id = v_canonical AND branch_id = v_order.branch_id;
    END IF;
  END IF;

  UPDATE public.order_items
  SET substitution_status = 'cancelled',
      substitution_decided_at = now(),
      quantity = quantity,
      prepared_qty = 0,
      prepared_at = NULL
  WHERE id = p_order_item_id;

  -- The line leaves the bill. Money already captured becomes a refund the store owes.
  IF v_paid THEN
    v_refund_due := v_amount;
  END IF;

  UPDATE public.orders
  SET subtotal = ROUND(GREATEST(0, COALESCE(subtotal, 0) - v_amount), 2),
      total = ROUND(GREATEST(0, COALESCE(total, 0) - v_amount), 2),
      refund_due_amount = ROUND(COALESCE(refund_due_amount, 0) + v_refund_due, 2)
  WHERE id = v_order.id;

  PERFORM public._insert_order_message(
    v_order.id,
    v_uid,
    'customer',
    'تم إلغاء الصنف «' || COALESCE(v_item.original_product_name, v_item.product_name, 'منتج')
      || '» لعدم توفره وخُصمت قيمته (' || to_char(v_amount, 'FM999999990.00') || ' ر.س) من الطلب.'
      || CASE WHEN v_paid THEN ' سيتواصل معك فريق المتجر لإعادة المبلغ المدفوع.' ELSE '' END,
    'stock_issue'
  );

  -- Nothing left to prepare? move the order forward instead of blocking it.
  SELECT count(*) INTO v_remaining
  FROM public.order_items oi
  WHERE oi.order_id = v_order.id
    AND oi.substitution_status <> 'cancelled';

  RETURN jsonb_build_object(
    'success', true,
    'item_id', p_order_item_id,
    'removed_amount', v_amount,
    'refund_due', v_refund_due,
    'remaining_items', v_remaining
  );
END;
$$;

REVOKE ALL ON FUNCTION public.customer_cancel_unavailable_item(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.customer_cancel_unavailable_item(uuid) TO authenticated, service_role;

-- ─── 6) Cancelled lines must not block "all prepared" ───────────────────────
CREATE OR REPLACE FUNCTION public.preparer_mark_item(p_order_item_id uuid, p_prepared_qty integer DEFAULT NULL::integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_item public.order_items%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_qty integer;
  v_all_done boolean;
BEGIN
  IF v_uid IS NULL OR NOT public.is_order_preparer(v_uid) THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;

  SELECT * INTO v_item FROM public.order_items WHERE id = p_order_item_id;
  IF v_item.id IS NULL THEN RAISE EXCEPTION 'الصنف غير موجود'; END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_item.order_id;
  IF v_order.id IS NULL THEN RAISE EXCEPTION 'الطلب غير موجود'; END IF;
  IF v_order.preparer_id IS DISTINCT FROM v_uid
     AND NOT public.has_role(v_uid, 'site_admin'::app_role)
     AND NOT public.has_role(v_uid, 'store_admin'::app_role) THEN
    RAISE EXCEPTION 'هذا الطلب ليس ضمن مسؤوليتك';
  END IF;
  IF v_order.status NOT IN ('preparing') THEN
    RAISE EXCEPTION 'الطلب ليس في مرحلة التحضير';
  END IF;
  IF v_item.substitution_status = 'cancelled' THEN
    RAISE EXCEPTION 'تم إلغاء هذا الصنف من الطلب';
  END IF;
  IF v_item.substitution_status = 'pending_customer' THEN
    RAISE EXCEPTION 'بانتظار اختيار العميل لبديل هذا الصنف';
  END IF;

  v_qty := COALESCE(p_prepared_qty, LEAST(v_item.prepared_qty + 1, v_item.quantity));
  IF v_qty < 0 THEN v_qty := 0; END IF;
  IF v_qty > v_item.quantity THEN v_qty := v_item.quantity; END IF;

  UPDATE public.order_items
  SET prepared_qty = v_qty,
      prepared_at = CASE WHEN v_qty >= quantity THEN now() ELSE prepared_at END
  WHERE id = p_order_item_id
  RETURNING * INTO v_item;

  SELECT NOT EXISTS (
    SELECT 1 FROM public.order_items oi
    WHERE oi.order_id = v_order.id
      AND oi.prepared_qty < oi.quantity
      AND oi.substitution_status <> 'cancelled'
  ) INTO v_all_done;

  IF v_all_done THEN
    UPDATE public.orders
    SET status = 'ready',
        prep_completed_at = now()
    WHERE id = v_order.id
    RETURNING * INTO v_order;
  END IF;

  RETURN jsonb_build_object(
    'item_id', v_item.id,
    'prepared_qty', v_item.prepared_qty,
    'quantity', v_item.quantity,
    'order_status', v_order.status,
    'all_done', v_all_done
  );
END;
$function$;

NOTIFY pgrst, 'reload schema';
