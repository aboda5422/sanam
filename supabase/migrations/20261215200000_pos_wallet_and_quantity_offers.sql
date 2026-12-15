-- POS integration for Store Credit Wallet ("محفظة رصيد المتجر") and Quantity Offers (BOGO).
--
-- 1) Adds bookkeeping columns on public.pos_sales (quantity_offer_discount, store_credit_applied, customer_user_id)
--    and allows 'store_credit' as a tender method in public.pos_payments.
-- 2) Adds cashier-safe wallet lookup RPC (store_credit_cashier_lookup) gated by cashier/panel role.
-- 3) Adds post-sale wallet debit RPC (store_credit_apply_pos_sale) with strict overdraft guard +
--    automatic reversal trigger on POS sale void/return.
-- 4) Updates public.pos_create_sale (keeping the exact 9-arg signature so PostgREST never hits overload ambiguity)
--    to enforce quantity_offer_compute server-side, resolve customer_user_id, pre-validate any store_credit tender,
--    and return quantity_offer_discount.

-- ─── 1) Schema additions ────────────────────────────────────────────────────
ALTER TABLE public.pos_sales
  ADD COLUMN IF NOT EXISTS quantity_offer_discount numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS store_credit_applied numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS customer_user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL;

COMMENT ON COLUMN public.pos_sales.quantity_offer_discount IS
  'Server-computed BOGO / quantity offer discount (SAR) applied during pos_create_sale.';
COMMENT ON COLUMN public.pos_sales.store_credit_applied IS
  'SAR debited from the customer store credit wallet for this POS sale.';
COMMENT ON COLUMN public.pos_sales.customer_user_id IS
  'Resolved auth.users.id for the customer attached to this POS sale (by phone).';

ALTER TABLE public.pos_payments
  DROP CONSTRAINT IF EXISTS pos_payments_method_check;

ALTER TABLE public.pos_payments
  ADD CONSTRAINT pos_payments_method_check
  CHECK (method = ANY (ARRAY['cash'::text, 'card'::text, 'transfer'::text, 'store_credit'::text, 'other'::text]));

-- ─── 2) Cashier role helper for store credit ────────────────────────────────
CREATE OR REPLACE FUNCTION public.store_credit_is_cashier_staff()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL
    AND (
      public.is_super_admin(auth.uid())
      OR COALESCE(public.is_panel_user(), false)
      OR public.has_role(auth.uid(), 'cashier'::public.app_role)
    );
$$;

REVOKE ALL ON FUNCTION public.store_credit_is_cashier_staff() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.store_credit_is_cashier_staff() TO authenticated;

-- ─── 3) POS wallet lookup by customer phone ─────────────────────────────────
CREATE OR REPLACE FUNCTION public.store_credit_cashier_lookup(p_phone text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid;
  v_bal numeric(12,2) := 0;
  v_settings jsonb;
  v_name text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;
  IF NOT public.store_credit_is_cashier_staff() THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;

  v_settings := public.store_credit_get_settings();
  IF NOT COALESCE((v_settings->>'is_enabled')::boolean, true)
     OR NOT COALESCE((v_settings->>'allow_checkout_use')::boolean, true) THEN
    RETURN jsonb_build_object('success', false, 'code', 'disabled');
  END IF;

  v_uid := public.loyalty_resolve_user_by_phone(p_phone);
  IF v_uid IS NULL OR NOT public.store_credit_is_eligible_user(v_uid) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;

  SELECT balance INTO v_bal FROM public.store_credit_accounts WHERE user_id = v_uid;
  SELECT full_name INTO v_name FROM public.profiles WHERE user_id = v_uid;

  RETURN jsonb_build_object(
    'success', true,
    'user_id', v_uid,
    'full_name', COALESCE(v_name, ''),
    'balance', COALESCE(v_bal, 0),
    'min_apply_amount', GREATEST(0, COALESCE((v_settings->>'min_apply_amount')::numeric, 1))
  );
END;
$$;

REVOKE ALL ON FUNCTION public.store_credit_cashier_lookup(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.store_credit_cashier_lookup(text) TO authenticated;

-- ─── 4) POS wallet apply (post-sale RPC) + void/return reversal ─────────────
CREATE OR REPLACE FUNCTION public.store_credit_apply_pos_sale(
  p_sale_id uuid,
  p_amount numeric
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sale public.pos_sales%ROWTYPE;
  v_uid uuid;
  v_settings jsonb;
  v_min numeric;
  v_balance numeric(12,2);
  v_amount numeric(12,2);
  v_row public.store_credit_ledger%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;

  v_amount := ROUND(COALESCE(p_amount, 0), 2);
  IF v_amount <= 0 THEN
    RAISE EXCEPTION 'مبلغ الرصيد غير صالح';
  END IF;

  SELECT * INTO v_sale FROM public.pos_sales WHERE id = p_sale_id FOR UPDATE;
  IF NOT FOUND OR v_sale.status <> 'completed' THEN
    RAISE EXCEPTION 'الفاتورة غير موجودة أو غير مكتملة';
  END IF;
  IF NOT (public.store_credit_is_manager() OR v_sale.cashier_id = auth.uid()) THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;

  IF COALESCE(v_sale.store_credit_applied, 0) > 0 THEN
    RETURN jsonb_build_object(
      'success', true,
      'already', true,
      'applied', v_sale.store_credit_applied,
      'sale_total', v_sale.total
    );
  END IF;

  v_uid := COALESCE(v_sale.customer_user_id, public.loyalty_resolve_user_by_phone(v_sale.customer_phone));
  IF v_uid IS NULL OR NOT public.store_credit_is_eligible_user(v_uid) THEN
    RAISE EXCEPTION 'لا يوجد حساب محفظة مرتبط برقم الجوال على الفاتورة';
  END IF;

  v_settings := public.store_credit_get_settings();
  IF NOT COALESCE((v_settings->>'is_enabled')::boolean, true)
     OR NOT COALESCE((v_settings->>'allow_checkout_use')::boolean, true) THEN
    RAISE EXCEPTION 'استخدام رصيد المحفظة غير مفعّل حالياً';
  END IF;
  v_min := GREATEST(0, COALESCE((v_settings->>'min_apply_amount')::numeric, 1));

  SELECT COALESCE(balance, 0) INTO v_balance
  FROM public.store_credit_accounts
  WHERE user_id = v_uid
  FOR UPDATE;
  v_balance := COALESCE(v_balance, 0);

  IF v_balance <= 0 THEN
    RAISE EXCEPTION 'لا يوجد رصيد في المحفظة';
  END IF;
  IF v_amount > v_balance THEN
    RAISE EXCEPTION 'رصيد المحفظة غير كافٍ';
  END IF;
  IF v_amount > COALESCE(v_sale.total, 0) THEN
    RAISE EXCEPTION 'مبلغ المحفظة يتجاوز إجمالي الفاتورة';
  END IF;
  IF v_amount < v_min AND v_amount < v_balance THEN
    RAISE EXCEPTION 'أقل مبلغ لاستخدام الرصيد % ر.س', v_min;
  END IF;

  v_row := public.store_credit_post_ledger(
    v_uid,
    -v_amount,
    'pos_apply',
    'pos_sale',
    p_sale_id,
    format('فاتورة كاشير %s', COALESCE(v_sale.invoice_number, p_sale_id::text)),
    auth.uid()
  );

  UPDATE public.pos_sales
  SET store_credit_applied = v_amount,
      customer_user_id = v_uid
  WHERE id = p_sale_id;

  RETURN jsonb_build_object(
    'success', true,
    'applied', v_amount,
    'balance_after', v_row.balance_after,
    'ledger_id', v_row.id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.store_credit_apply_pos_sale(uuid, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.store_credit_apply_pos_sale(uuid, numeric) TO authenticated;

CREATE OR REPLACE FUNCTION public.store_credit_reverse_pos_sale(p_sale_id uuid)
RETURNS public.store_credit_ledger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sale public.pos_sales%ROWTYPE;
  v_debit public.store_credit_ledger%ROWTYPE;
  v_amount numeric(12,2);
BEGIN
  SELECT * INTO v_sale FROM public.pos_sales WHERE id = p_sale_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_amount := ROUND(COALESCE(v_sale.store_credit_applied, 0), 2);
  IF v_amount <= 0 THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_debit
  FROM public.store_credit_ledger
  WHERE source_type = 'pos_sale'
    AND source_id = p_sale_id
    AND reason = 'pos_apply'
  ORDER BY created_at DESC
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN public.store_credit_post_ledger(
    v_debit.user_id,
    v_amount,
    'reverse_pos_apply',
    'pos_sale',
    p_sale_id,
    format('إلغاء فاتورة كاشير %s', COALESCE(v_sale.invoice_number, '')),
    NULL
  );
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.store_credit_reverse_pos_sale(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.store_credit_trg_pos_reverse()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.status IN ('voided', 'returned') AND OLD.status IS DISTINCT FROM NEW.status THEN
    PERFORM public.store_credit_reverse_pos_sale(NEW.id);
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.store_credit_trg_pos_reverse() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS store_credit_pos_reverse ON public.pos_sales;
CREATE TRIGGER store_credit_pos_reverse
  AFTER UPDATE OF status ON public.pos_sales
  FOR EACH ROW
  WHEN (NEW.status IN ('voided', 'returned') AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.store_credit_trg_pos_reverse();

-- ─── 5) pos_create_sale: enforce quantity offers (BOGO) server-side ─────────
CREATE OR REPLACE FUNCTION public.pos_create_sale(
  p_shift_id uuid,
  p_items jsonb,
  p_payments jsonb,
  p_discount_total numeric DEFAULT 0,
  p_customer_name text DEFAULT NULL::text,
  p_customer_phone text DEFAULT NULL::text,
  p_customer_vat text DEFAULT NULL::text,
  p_notes text DEFAULT NULL::text,
  p_coupon_code text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_shift public.pos_shifts%ROWTYPE;
  v_feat jsonb;
  v_tax_rate numeric(5,2) := 15;
  v_include_tax boolean := true;
  v_allow_neg boolean := false;
  v_item jsonb;
  v_pay jsonb;
  v_product public.products%ROWTYPE;
  v_pb public.product_branch%ROWTYPE;
  v_sale_product_id uuid;
  v_qty numeric(12,3);
  v_base numeric(12,3);
  v_need numeric(12,3);
  v_sell_unit text;
  v_key text;
  v_unit numeric(12,2);
  v_line_disc numeric(12,2);
  v_line_net numeric(12,2);
  v_line_tax numeric(12,2);
  v_line_total numeric(12,2);
  v_subtotal numeric(12,2) := 0;
  v_tax_total numeric(12,2) := 0;
  v_manual_discount numeric(12,2) := GREATEST(0, COALESCE(p_discount_total, 0));
  v_offer_items jsonb := '[]'::jsonb;
  v_offers jsonb := jsonb_build_object('discount', 0, 'lines', '[]'::jsonb);
  v_offer_discount numeric(12,2) := 0;
  v_coupon_discount numeric(12,2) := 0;
  v_discount numeric(12,2);
  v_total numeric(12,2);
  v_pay_sum numeric(12,2) := 0;
  v_wallet_pay numeric(12,2) := 0;
  v_wallet_bal numeric(12,2) := 0;
  v_customer_uid uuid := NULL;
  v_sale_id uuid;
  v_invoice text;
  v_stock numeric;
  v_coupon public.coupons%ROWTYPE;
  v_coupon_id uuid := NULL;
  v_coupon_code_out text := NULL;
  v_preview jsonb;
  v_new_balance numeric(12,2);
  v_payable_before_coupon numeric(12,2);
  v_line_name text;
  v_line_barcode text;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_cashier() THEN
    RAISE EXCEPTION 'صلاحيات غير كافية';
  END IF;
  IF NOT COALESCE(public.pos_feature_enabled(), false) THEN
    RAISE EXCEPTION 'نظام الكاشير غير مفعّل';
  END IF;

  SELECT * INTO v_shift FROM public.pos_shifts WHERE id = p_shift_id FOR UPDATE;
  IF NOT FOUND OR v_shift.status <> 'open' THEN
    RAISE EXCEPTION 'لا توجد وردية مفتوحة';
  END IF;
  IF v_shift.cashier_id <> auth.uid()
     AND NOT public.has_role(auth.uid(), 'site_admin')
     AND NOT public.has_role(auth.uid(), 'store_admin') THEN
    RAISE EXCEPTION 'الوردية لا تخصك';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'السلة فارغة';
  END IF;
  IF p_payments IS NULL OR jsonb_typeof(p_payments) <> 'array' OR jsonb_array_length(p_payments) = 0 THEN
    RAISE EXCEPTION 'أضف طريقة دفع واحدة على الأقل';
  END IF;

  SELECT value INTO v_feat FROM public.store_settings WHERE key = 'pos_features';
  IF v_feat IS NOT NULL THEN
    v_tax_rate := COALESCE((v_feat->>'tax_rate')::numeric, 15);
    v_include_tax := COALESCE((v_feat->>'prices_include_tax')::boolean, true);
    v_allow_neg := COALESCE((v_feat->>'allow_negative_stock')::boolean, false);
  END IF;

  DROP TABLE IF EXISTS _pos_base_need;
  CREATE TEMP TABLE _pos_base_need (
    stock_key text PRIMARY KEY,
    need numeric NOT NULL
  ) ON COMMIT DROP;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_qty := COALESCE((v_item->>'quantity')::numeric, 0);
    IF v_qty <= 0 THEN RAISE EXCEPTION 'كمية غير صالحة'; END IF;
    v_sell_unit := coalesce(nullif(btrim(v_item->>'sell_unit'), ''), 'primary');

    v_pb := public.catalog_resolve_branch_product(
      v_shift.branch_id,
      (v_item->>'product_id')::uuid
    );

    IF v_pb.id IS NULL OR v_pb.is_active IS NOT TRUE THEN
      SELECT * INTO v_product
      FROM public.products
      WHERE id = (v_item->>'product_id')::uuid
        AND branch_id = v_shift.branch_id
        AND is_active = true
      FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'منتج غير متوفر في الفرع';
      END IF;
      v_stock := COALESCE(v_product.stock_quantity, 0);
      v_key := v_product.id::text;
      IF v_sell_unit = 'alt' THEN
        v_unit := COALESCE((v_item->>'unit_price')::numeric, v_product.alt_price, 0);
      ELSE
        v_unit := COALESCE((v_item->>'unit_price')::numeric, v_product.price);
      END IF;
    ELSE
      SELECT * INTO v_product FROM public.products WHERE id = v_pb.product_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'منتج غير متوفر في الفرع';
      END IF;
      SELECT * INTO v_pb FROM public.product_branch WHERE id = v_pb.id FOR UPDATE;
      v_stock := COALESCE(v_pb.stock_quantity, 0);
      v_key := v_pb.id::text;
      IF v_sell_unit = 'alt' THEN
        v_unit := COALESCE((v_item->>'unit_price')::numeric, v_pb.alt_price, v_product.alt_price, 0);
      ELSE
        v_unit := COALESCE((v_item->>'unit_price')::numeric, v_pb.price);
      END IF;
    END IF;

    v_base := public.dual_unit_base_qty(v_product.units_per_pack, v_sell_unit, v_qty);
    INSERT INTO _pos_base_need (stock_key, need)
    VALUES (v_key, v_base)
    ON CONFLICT (stock_key) DO UPDATE
    SET need = _pos_base_need.need + EXCLUDED.need
    RETURNING need INTO v_need;

    IF NOT v_allow_neg AND v_stock < v_need THEN
      RAISE EXCEPTION 'المخزون غير كافٍ للمنتج: %', v_product.name;
    END IF;

    v_line_disc := COALESCE((v_item->>'discount')::numeric, 0);
    v_line_total := ROUND((v_unit * v_qty) - v_line_disc, 2);
    IF v_include_tax THEN
      v_line_tax := ROUND(v_line_total - (v_line_total / (1 + v_tax_rate / 100.0)), 2);
      v_line_net := v_line_total - v_line_tax;
    ELSE
      v_line_tax := ROUND(v_line_total * (v_tax_rate / 100.0), 2);
      v_line_net := v_line_total;
      v_line_total := v_line_total + v_line_tax;
    END IF;

    v_subtotal := v_subtotal + v_line_net;
    v_tax_total := v_tax_total + v_line_tax;
  END LOOP;

  -- Server-enforced quantity offers (BOGO) for the shift's branch.
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'product_id', x->>'product_id',
    'quantity', floor(COALESCE((x->>'quantity')::numeric, 0))::integer,
    'sell_unit', COALESCE(NULLIF(btrim(x->>'sell_unit'), ''), 'primary')
  )), '[]'::jsonb)
  INTO v_offer_items
  FROM jsonb_array_elements(p_items) AS t(x)
  WHERE floor(COALESCE((x->>'quantity')::numeric, 0)) >= 1;

  v_offers := public.quantity_offer_compute(v_shift.branch_id, v_offer_items);
  v_offer_discount := ROUND(GREATEST(0, COALESCE((v_offers->>'discount')::numeric, 0)), 2);
  v_offer_discount := LEAST(v_offer_discount, GREATEST(0, v_subtotal + v_tax_total));

  v_payable_before_coupon := ROUND(
    GREATEST(0, v_subtotal + v_tax_total - v_offer_discount - v_manual_discount),
    2
  );

  IF p_coupon_code IS NOT NULL AND btrim(p_coupon_code) <> '' THEN
    SELECT * INTO v_coupon
    FROM public.coupons
    WHERE lower(code) = lower(btrim(p_coupon_code))
    FOR UPDATE;

    IF NOT FOUND OR v_coupon.is_active IS NOT TRUE THEN
      RAISE EXCEPTION 'كود القسيمة غير صالح';
    END IF;
    IF v_coupon.kind = 'free_delivery' THEN
      RAISE EXCEPTION 'قسيمة التوصيل المجاني غير متاحة في الكاشير';
    END IF;

    v_preview := public.preview_coupon_code(v_coupon.code, v_payable_before_coupon, 0);
    v_coupon_discount := COALESCE((v_preview->>'product_discount')::numeric, 0);
    IF v_coupon_discount <= 0 THEN
      RAISE EXCEPTION 'لا يمكن تطبيق القسيمة على هذه الفاتورة';
    END IF;

    IF v_coupon.kind = 'prepaid' THEN
      IF v_coupon.prepaid_balance < v_coupon_discount THEN
        RAISE EXCEPTION 'رصيد الكوبون غير كافٍ';
      END IF;
    END IF;

    v_coupon_id := v_coupon.id;
    v_coupon_code_out := v_coupon.code;
  END IF;

  v_discount := ROUND(
    LEAST(v_subtotal + v_tax_total, v_offer_discount + v_manual_discount + v_coupon_discount),
    2
  );
  v_total := ROUND(v_subtotal + v_tax_total - v_discount, 2);
  IF v_total < 0 THEN RAISE EXCEPTION 'الإجمالي غير صالح'; END IF;

  -- Resolve optional customer by phone once.
  IF NULLIF(trim(COALESCE(p_customer_phone, '')), '') IS NOT NULL THEN
    v_customer_uid := public.loyalty_resolve_user_by_phone(p_customer_phone);
  END IF;

  FOR v_pay IN SELECT * FROM jsonb_array_elements(p_payments)
  LOOP
    v_pay_sum := v_pay_sum + COALESCE((v_pay->>'amount')::numeric, 0);
    IF COALESCE(v_pay->>'method', '') = 'store_credit' THEN
      v_wallet_pay := v_wallet_pay + COALESCE((v_pay->>'amount')::numeric, 0);
    END IF;
  END LOOP;
  IF ROUND(v_pay_sum, 2) < v_total THEN
    RAISE EXCEPTION 'مبلغ الدفع أقل من الإجمالي';
  END IF;

  -- Pre-validate store_credit tender before inserting the sale (post-sale RPC performs the atomic debit).
  IF v_wallet_pay > 0 THEN
    IF v_customer_uid IS NULL OR NOT public.store_credit_is_eligible_user(v_customer_uid) THEN
      RAISE EXCEPTION 'لا يوجد حساب محفظة مرتبط برقم الجوال على الفاتورة';
    END IF;
    SELECT COALESCE(balance, 0) INTO v_wallet_bal
    FROM public.store_credit_accounts
    WHERE user_id = v_customer_uid;
    IF ROUND(v_wallet_pay, 2) > COALESCE(v_wallet_bal, 0) THEN
      RAISE EXCEPTION 'رصيد المحفظة غير كافٍ';
    END IF;
  END IF;

  v_invoice := public.pos_next_invoice_number(v_shift.branch_id);

  INSERT INTO public.pos_sales (
    branch_id, station_id, shift_id, cashier_id, invoice_number, status,
    subtotal, discount_total, tax_total, total, tax_rate, prices_include_tax,
    customer_name, customer_phone, customer_vat, notes,
    coupon_id, coupon_code, coupon_discount_amount,
    quantity_offer_discount, customer_user_id
  ) VALUES (
    v_shift.branch_id, v_shift.station_id, p_shift_id, auth.uid(), v_invoice, 'completed',
    v_subtotal, v_discount, v_tax_total, v_total, v_tax_rate, v_include_tax,
    NULLIF(trim(COALESCE(p_customer_name, '')), ''),
    NULLIF(trim(COALESCE(p_customer_phone, '')), ''),
    NULLIF(trim(COALESCE(p_customer_vat, '')), ''),
    NULLIF(trim(COALESCE(p_notes, '')), ''),
    v_coupon_id,
    v_coupon_code_out,
    v_coupon_discount,
    v_offer_discount,
    v_customer_uid
  )
  RETURNING id INTO v_sale_id;

  PERFORM set_config('app.catalog_sync', '1', true);

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_pb := public.catalog_resolve_branch_product(
      v_shift.branch_id,
      (v_item->>'product_id')::uuid
    );
    v_qty := (v_item->>'quantity')::numeric;
    v_sell_unit := coalesce(nullif(btrim(v_item->>'sell_unit'), ''), 'primary');

    IF v_pb.id IS NOT NULL THEN
      SELECT * INTO v_product FROM public.products WHERE id = v_pb.product_id;
      SELECT * INTO v_pb FROM public.product_branch WHERE id = v_pb.id FOR UPDATE;
      IF v_sell_unit = 'alt' THEN
        v_unit := COALESCE((v_item->>'unit_price')::numeric, v_pb.alt_price, v_product.alt_price, 0);
      ELSE
        v_unit := COALESCE((v_item->>'unit_price')::numeric, v_pb.price);
      END IF;
      v_sale_product_id := coalesce(v_pb.legacy_product_id, v_pb.product_id);
    ELSE
      SELECT * INTO v_product
      FROM public.products
      WHERE id = (v_item->>'product_id')::uuid
      FOR UPDATE;
      IF v_sell_unit = 'alt' THEN
        v_unit := COALESCE((v_item->>'unit_price')::numeric, v_product.alt_price, 0);
      ELSE
        v_unit := COALESCE((v_item->>'unit_price')::numeric, v_product.price);
      END IF;
      v_sale_product_id := v_product.id;
    END IF;

    v_base := public.dual_unit_base_qty(v_product.units_per_pack, v_sell_unit, v_qty);
    v_line_disc := COALESCE((v_item->>'discount')::numeric, 0);
    v_line_total := ROUND((v_unit * v_qty) - v_line_disc, 2);
    IF v_include_tax THEN
      v_line_tax := ROUND(v_line_total - (v_line_total / (1 + v_tax_rate / 100.0)), 2);
    ELSE
      v_line_tax := ROUND(v_line_total * (v_tax_rate / 100.0), 2);
      v_line_total := v_line_total + v_line_tax;
    END IF;

    IF coalesce(v_product.units_per_pack, 0) >= 2 THEN
      v_line_name := v_product.name || ' (' || CASE WHEN v_sell_unit = 'alt' THEN coalesce(v_product.alt_unit, 'حبة') ELSE coalesce(v_product.unit, 'كرتون') END || ')';
      v_line_barcode := CASE WHEN v_sell_unit = 'alt' THEN coalesce(v_product.alt_barcode, v_product.barcode) ELSE v_product.barcode END;
    ELSE
      v_line_name := v_product.name;
      v_line_barcode := v_product.barcode;
    END IF;

    INSERT INTO public.pos_sale_items (
      sale_id, product_id, product_name, barcode, unit_price, quantity, discount, tax_amount, line_total
    ) VALUES (
      v_sale_id, v_sale_product_id, v_line_name, v_line_barcode, v_unit, v_qty, v_line_disc, v_line_tax, v_line_total
    );

    IF v_pb.id IS NOT NULL THEN
      UPDATE public.product_branch
      SET stock_quantity = COALESCE(stock_quantity, 0) - v_base,
          updated_at = now()
      WHERE id = v_pb.id;

      IF v_pb.legacy_product_id IS NOT NULL THEN
        UPDATE public.products
        SET stock_quantity = COALESCE(stock_quantity, 0) - v_base,
            updated_at = now()
        WHERE id = v_pb.legacy_product_id;
      END IF;
    ELSE
      UPDATE public.products
      SET stock_quantity = COALESCE(stock_quantity, 0) - v_base,
          updated_at = now()
      WHERE id = v_product.id;
    END IF;
  END LOOP;

  FOR v_pay IN SELECT * FROM jsonb_array_elements(p_payments)
  LOOP
    INSERT INTO public.pos_payments (sale_id, method, amount, reference)
    VALUES (
      v_sale_id,
      COALESCE(v_pay->>'method', 'cash'),
      (v_pay->>'amount')::numeric,
      NULLIF(v_pay->>'reference', '')
    );
  END LOOP;

  IF v_coupon_id IS NOT NULL AND v_coupon_discount > 0 THEN
    INSERT INTO public.coupon_redemptions (
      user_coupon_id, coupon_id, order_id, pos_sale_id, user_id, discount_amount, delivery_waived
    ) VALUES (
      NULL, v_coupon_id, NULL, v_sale_id, auth.uid(), v_coupon_discount, 0
    );

    IF v_coupon.kind = 'prepaid' THEN
      v_new_balance := ROUND(v_coupon.prepaid_balance - v_coupon_discount, 2);
      UPDATE public.coupons
      SET
        prepaid_balance = v_new_balance,
        is_active = CASE
          WHEN prepaid_single_use THEN false
          WHEN v_new_balance <= 0 THEN false
          ELSE is_active
        END,
        updated_at = now()
      WHERE id = v_coupon_id;
    ELSIF v_coupon.max_total_claims IS NOT NULL THEN
      UPDATE public.coupons c
      SET is_active = false, updated_at = now()
      WHERE c.id = v_coupon_id
        AND (
          SELECT count(*)::int FROM public.coupon_redemptions r WHERE r.coupon_id = c.id
        ) >= v_coupon.max_total_claims;
    END IF;
  END IF;

  INSERT INTO public.pos_automation_events (branch_id, event_type, payload)
  SELECT
    v_shift.branch_id,
    'low_stock',
    jsonb_build_object(
      'product_id', coalesce(pb.legacy_product_id, pb.product_id),
      'product_name', p.name,
      'stock', pb.stock_quantity,
      'barcode', p.barcode
    )
  FROM public.pos_sale_items i
  JOIN public.product_branch pb
    ON pb.branch_id = v_shift.branch_id
   AND (pb.legacy_product_id = i.product_id OR pb.product_id = i.product_id)
  JOIN public.products p ON p.id = pb.product_id
  WHERE i.sale_id = v_sale_id
    AND COALESCE(pb.stock_quantity, 0) <= COALESCE((v_feat->>'low_stock_threshold')::numeric, 5);

  RETURN jsonb_build_object(
    'sale_id', v_sale_id,
    'invoice_number', v_invoice,
    'subtotal', v_subtotal,
    'tax_total', v_tax_total,
    'discount_total', v_discount,
    'quantity_offer_discount', v_offer_discount,
    'coupon_discount_amount', v_coupon_discount,
    'coupon_code', v_coupon_code_out,
    'total', v_total,
    'change', ROUND(v_pay_sum - v_total, 2)
  );
END;
$function$;

NOTIFY pgrst, 'reload schema';
