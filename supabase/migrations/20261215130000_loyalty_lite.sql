-- Sanam loyalty lite (points). Ported from the reference implementation (20261110030000_loyalty_lite + loyalty parts of
-- 20261110100000_polish_loyalty_pos_zatca), adapted to Sanam:
--   * order_status has NO awaiting_payment: checkout redeem only on 'pending'
--   * no assert_admin_aal2 / MFA: panel access via is_panel_user() (+ is_super_admin)
--   * POS cashier lookup / redeem limited to cashier + panel roles
--
-- Earn on delivered delivery orders + completed POS sales linked to a customer phone.
-- Redeem as SAR discount (checkout after order create, POS after sale, admin RPC).
-- Guests (profiles.is_guest) never earn or redeem.
--
-- Settings live in store_settings.key = 'loyalty' (JSON):
--   points_per_sar        = 1      -- 1 point per 1 SAR merchandise spent
--   sar_per_point_redeem  = 0.01   -- 100 points = 1 SAR
--   min_redeem_points     = 100
--   is_enabled            = true
-- Merchandise for delivery orders = total - delivery_fee (excludes delivery fee).
-- Checkout math (client preview == server): subtotal - accountDiscount - coupon + delivery - loyalty.
-- Loyalty stacks AFTER coupon: orders.total already contains coupon math when redeem runs.

-- ─── 1) Tables ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.loyalty_accounts (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  points_balance integer NOT NULL DEFAULT 0 CHECK (points_balance >= 0),
  lifetime_earned integer NOT NULL DEFAULT 0 CHECK (lifetime_earned >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.loyalty_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  delta_points integer NOT NULL,
  balance_after integer NOT NULL CHECK (balance_after >= 0),
  reason text NOT NULL,
  source_type text NOT NULL,
  source_id uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  CONSTRAINT loyalty_ledger_delta_nonzero CHECK (delta_points <> 0)
);

CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_user_created
  ON public.loyalty_ledger (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_created
  ON public.loyalty_ledger (created_at DESC);

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS loyalty_points_redeemed integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS loyalty_discount_amount numeric(12,2) NOT NULL DEFAULT 0;

COMMENT ON COLUMN public.orders.loyalty_points_redeemed IS 'Points burned at checkout (server-applied).';
COMMENT ON COLUMN public.orders.loyalty_discount_amount IS 'SAR discount from loyalty redeem (VAT-inclusive).';

ALTER TABLE public.pos_sales
  ADD COLUMN IF NOT EXISTS loyalty_points_redeemed integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS loyalty_discount_amount numeric(12,2) NOT NULL DEFAULT 0;

COMMENT ON COLUMN public.pos_sales.loyalty_points_redeemed IS 'Points burned at POS (server-applied).';
COMMENT ON COLUMN public.pos_sales.loyalty_discount_amount IS 'SAR discount from loyalty redeem at POS (VAT-inclusive).';

INSERT INTO public.store_settings (key, value, updated_at)
VALUES (
  'loyalty',
  jsonb_build_object(
    'is_enabled', true,
    'points_per_sar', 1,
    'sar_per_point_redeem', 0.01,
    'min_redeem_points', 100
  ),
  now()
)
ON CONFLICT (key) DO NOTHING;

-- ─── 2) RLS ─────────────────────────────────────────────────────────────────
ALTER TABLE public.loyalty_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.loyalty_ledger ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.loyalty_accounts FROM anon, authenticated;
REVOKE ALL ON public.loyalty_ledger FROM anon, authenticated;
GRANT SELECT ON public.loyalty_accounts TO authenticated;
GRANT SELECT ON public.loyalty_ledger TO authenticated;

-- Customers read their own rows; panel staff read all. All writes go through SECURITY DEFINER RPCs.
CREATE OR REPLACE FUNCTION public.loyalty_can_read(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL
    AND (
      auth.uid() = p_user_id
      OR public.is_super_admin(auth.uid())
      OR COALESCE(public.is_panel_user(), false)
    );
$$;

REVOKE ALL ON FUNCTION public.loyalty_can_read(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.loyalty_can_read(uuid) TO authenticated;

-- Staff who may manage loyalty (adjust / redeem for others).
CREATE OR REPLACE FUNCTION public.loyalty_is_manager()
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
    );
$$;

REVOKE ALL ON FUNCTION public.loyalty_is_manager() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.loyalty_is_manager() TO authenticated;

-- Staff who may serve loyalty customers at the cashier (cashier role + panel).
CREATE OR REPLACE FUNCTION public.loyalty_is_cashier_staff()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL
    AND (
      public.loyalty_is_manager()
      OR public.has_role(auth.uid(), 'cashier'::app_role)
    );
$$;

REVOKE ALL ON FUNCTION public.loyalty_is_cashier_staff() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.loyalty_is_cashier_staff() TO authenticated;

DROP POLICY IF EXISTS "Loyalty accounts select" ON public.loyalty_accounts;
CREATE POLICY "Loyalty accounts select" ON public.loyalty_accounts
  FOR SELECT TO authenticated
  USING (public.loyalty_can_read(user_id));

DROP POLICY IF EXISTS "Loyalty ledger select" ON public.loyalty_ledger;
CREATE POLICY "Loyalty ledger select" ON public.loyalty_ledger
  FOR SELECT TO authenticated
  USING (public.loyalty_can_read(user_id));

-- ─── 3) Settings + helpers ──────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.loyalty_get_settings()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v jsonb;
BEGIN
  SELECT value INTO v FROM public.store_settings WHERE key = 'loyalty';
  v := COALESCE(v, '{}'::jsonb);
  RETURN jsonb_build_object(
    'is_enabled', COALESCE((v->>'is_enabled')::boolean, true),
    'points_per_sar', GREATEST(0, COALESCE((v->>'points_per_sar')::numeric, 1)),
    'sar_per_point_redeem', GREATEST(0, COALESCE((v->>'sar_per_point_redeem')::numeric, 0.01)),
    'min_redeem_points', GREATEST(0, COALESCE((v->>'min_redeem_points')::integer, 100))
  );
END;
$$;

REVOKE ALL ON FUNCTION public.loyalty_get_settings() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.loyalty_get_settings() TO authenticated;

CREATE OR REPLACE FUNCTION public.loyalty_ensure_account(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.loyalty_accounts (user_id)
  VALUES (p_user_id)
  ON CONFLICT (user_id) DO NOTHING;
END;
$$;

REVOKE ALL ON FUNCTION public.loyalty_ensure_account(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.loyalty_is_eligible_user(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.user_id = p_user_id
      AND COALESCE(p.is_guest, false) = false
  );
$$;

REVOKE ALL ON FUNCTION public.loyalty_is_eligible_user(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.loyalty_resolve_user_by_phone(p_phone text)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_digits text;
  v_uid uuid;
BEGIN
  v_digits := regexp_replace(COALESCE(p_phone, ''), '[^0-9]', '', 'g');
  IF length(v_digits) < 9 THEN
    RETURN NULL;
  END IF;

  SELECT p.user_id INTO v_uid
  FROM public.profiles p
  WHERE COALESCE(p.is_guest, false) = false
    AND length(regexp_replace(COALESCE(p.phone, ''), '[^0-9]', '', 'g')) >= 9
    AND (
      regexp_replace(p.phone, '[^0-9]', '', 'g') = v_digits
      OR right(regexp_replace(p.phone, '[^0-9]', '', 'g'), 9) = right(v_digits, 9)
    )
  ORDER BY p.updated_at DESC NULLS LAST
  LIMIT 1;

  RETURN v_uid;
END;
$$;

REVOKE ALL ON FUNCTION public.loyalty_resolve_user_by_phone(text) FROM PUBLIC, anon, authenticated;

-- Idempotency: one ledger row per (source_type, source_id, reason).
DROP INDEX IF EXISTS public.loyalty_ledger_source_reason_uidx;
CREATE UNIQUE INDEX loyalty_ledger_source_reason_uidx
  ON public.loyalty_ledger (
    source_type,
    COALESCE(source_id, '00000000-0000-0000-0000-000000000000'::uuid),
    reason
  );

CREATE OR REPLACE FUNCTION public.loyalty_post_ledger(
  p_user_id uuid,
  p_delta integer,
  p_reason text,
  p_source_type text,
  p_source_id uuid,
  p_created_by uuid DEFAULT NULL,
  p_allow_negative_lifetime boolean DEFAULT false
)
RETURNS public.loyalty_ledger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_acc public.loyalty_accounts%ROWTYPE;
  v_bal integer;
  v_row public.loyalty_ledger%ROWTYPE;
  v_exist uuid;
BEGIN
  IF p_user_id IS NULL OR p_delta = 0 OR NULLIF(btrim(COALESCE(p_reason, '')), '') IS NULL THEN
    RAISE EXCEPTION 'قيود الولاء غير صالحة';
  END IF;

  IF p_source_id IS NOT NULL THEN
    SELECT id INTO v_exist
    FROM public.loyalty_ledger
    WHERE source_type = p_source_type
      AND source_id IS NOT DISTINCT FROM p_source_id
      AND reason = p_reason
    LIMIT 1;
    IF v_exist IS NOT NULL THEN
      SELECT * INTO v_row FROM public.loyalty_ledger WHERE id = v_exist;
      RETURN v_row;
    END IF;
  END IF;

  PERFORM public.loyalty_ensure_account(p_user_id);

  SELECT * INTO v_acc
  FROM public.loyalty_accounts
  WHERE user_id = p_user_id
  FOR UPDATE;

  -- Re-check after lock
  IF p_source_id IS NOT NULL THEN
    SELECT id INTO v_exist
    FROM public.loyalty_ledger
    WHERE source_type = p_source_type
      AND source_id IS NOT DISTINCT FROM p_source_id
      AND reason = p_reason
    LIMIT 1;
    IF v_exist IS NOT NULL THEN
      SELECT * INTO v_row FROM public.loyalty_ledger WHERE id = v_exist;
      RETURN v_row;
    END IF;
  END IF;

  v_bal := v_acc.points_balance + p_delta;
  IF v_bal < 0 THEN
    RAISE EXCEPTION 'رصيد نقاط الولاء غير كافٍ';
  END IF;

  UPDATE public.loyalty_accounts
  SET
    points_balance = v_bal,
    lifetime_earned = CASE
      WHEN p_delta > 0 THEN lifetime_earned + p_delta
      WHEN p_allow_negative_lifetime AND p_delta < 0 THEN GREATEST(0, lifetime_earned + p_delta)
      ELSE lifetime_earned
    END,
    updated_at = now()
  WHERE user_id = p_user_id;

  INSERT INTO public.loyalty_ledger (
    user_id, delta_points, balance_after, reason, source_type, source_id, created_by
  ) VALUES (
    p_user_id, p_delta, v_bal, p_reason, p_source_type, p_source_id, p_created_by
  )
  RETURNING * INTO v_row;

  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.loyalty_post_ledger(uuid, integer, text, text, uuid, uuid, boolean)
  FROM PUBLIC, anon, authenticated;

-- ─── 4) Earn / reverse (orders + POS) ───────────────────────────────────────
CREATE OR REPLACE FUNCTION public.loyalty_earn_from_order(p_order_id uuid)
RETURNS public.loyalty_ledger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_settings jsonb;
  v_merch numeric(14,2);
  v_points integer;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id;
  IF NOT FOUND OR v_order.status <> 'delivered' THEN
    RETURN NULL;
  END IF;
  IF v_order.user_id IS NULL OR NOT public.loyalty_is_eligible_user(v_order.user_id) THEN
    RETURN NULL;
  END IF;

  v_settings := public.loyalty_get_settings();
  IF NOT COALESCE((v_settings->>'is_enabled')::boolean, true) THEN
    RETURN NULL;
  END IF;

  v_merch := ROUND(
    GREATEST(0, COALESCE(v_order.total, 0) - COALESCE(v_order.delivery_fee, 0)),
    2
  );
  IF v_merch <= 0 THEN
    RETURN NULL;
  END IF;

  v_points := FLOOR(v_merch * COALESCE((v_settings->>'points_per_sar')::numeric, 1))::integer;
  IF v_points <= 0 THEN
    RETURN NULL;
  END IF;

  RETURN public.loyalty_post_ledger(
    v_order.user_id,
    v_points,
    'earn',
    'order',
    v_order.id,
    NULL,
    false
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.loyalty_reverse_order_earn(p_order_id uuid)
RETURNS public.loyalty_ledger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_earn public.loyalty_ledger%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_bal integer;
  v_rev integer;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id;
  IF NOT FOUND OR v_order.user_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_earn
  FROM public.loyalty_ledger
  WHERE source_type = 'order'
    AND source_id = p_order_id
    AND reason = 'earn'
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT points_balance INTO v_bal FROM public.loyalty_accounts WHERE user_id = v_order.user_id;
  v_rev := LEAST(v_earn.delta_points, COALESCE(v_bal, 0));
  IF v_rev <= 0 THEN
    RETURN NULL;
  END IF;

  -- Cap reverse to available balance (avoid hard fail on partial spends).
  RETURN public.loyalty_post_ledger(
    v_order.user_id,
    -v_rev,
    'reverse_earn',
    'order',
    p_order_id,
    NULL,
    true
  );
EXCEPTION
  WHEN OTHERS THEN
    -- Soft-fail reverse so cancel/return flow is not blocked.
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.loyalty_earn_from_pos_sale(p_sale_id uuid)
RETURNS public.loyalty_ledger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sale public.pos_sales%ROWTYPE;
  v_uid uuid;
  v_settings jsonb;
  v_spend numeric(14,2);
  v_points integer;
BEGIN
  SELECT * INTO v_sale FROM public.pos_sales WHERE id = p_sale_id;
  IF NOT FOUND OR v_sale.status <> 'completed' THEN
    RETURN NULL;
  END IF;

  v_uid := public.loyalty_resolve_user_by_phone(v_sale.customer_phone);
  IF v_uid IS NULL OR NOT public.loyalty_is_eligible_user(v_uid) THEN
    RETURN NULL;
  END IF;

  v_settings := public.loyalty_get_settings();
  IF NOT COALESCE((v_settings->>'is_enabled')::boolean, true) THEN
    RETURN NULL;
  END IF;

  v_spend := ROUND(GREATEST(0, COALESCE(v_sale.total, 0)), 2);
  IF v_spend <= 0 THEN
    RETURN NULL;
  END IF;

  v_points := FLOOR(v_spend * COALESCE((v_settings->>'points_per_sar')::numeric, 1))::integer;
  IF v_points <= 0 THEN
    RETURN NULL;
  END IF;

  RETURN public.loyalty_post_ledger(
    v_uid,
    v_points,
    'earn',
    'pos_sale',
    v_sale.id,
    NULL,
    false
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.loyalty_reverse_pos_earn(p_sale_id uuid)
RETURNS public.loyalty_ledger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_earn public.loyalty_ledger%ROWTYPE;
  v_bal integer;
BEGIN
  SELECT * INTO v_earn
  FROM public.loyalty_ledger
  WHERE source_type = 'pos_sale'
    AND source_id = p_sale_id
    AND reason = 'earn'
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT points_balance INTO v_bal FROM public.loyalty_accounts WHERE user_id = v_earn.user_id;
  IF COALESCE(v_bal, 0) <= 0 THEN
    RETURN NULL;
  END IF;

  RETURN public.loyalty_post_ledger(
    v_earn.user_id,
    -LEAST(v_earn.delta_points, v_bal),
    'reverse_earn',
    'pos_sale',
    p_sale_id,
    NULL,
    true
  );
EXCEPTION
  WHEN OTHERS THEN
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.loyalty_earn_from_order(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.loyalty_reverse_order_earn(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.loyalty_earn_from_pos_sale(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.loyalty_reverse_pos_earn(uuid) FROM PUBLIC, anon, authenticated;

-- ─── 5) Redeem + admin adjust ───────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.loyalty_redeem(
  p_user_id uuid,
  p_points integer,
  p_source_type text,
  p_source_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_settings jsonb;
  v_min integer;
  v_rate numeric;
  v_sar numeric(12,2);
  v_row public.loyalty_ledger%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;
  IF p_user_id IS NULL OR COALESCE(p_points, 0) <= 0 THEN
    RAISE EXCEPTION 'عدد النقاط غير صالح';
  END IF;
  IF NULLIF(btrim(COALESCE(p_source_type, '')), '') IS NULL THEN
    RAISE EXCEPTION 'مصدر الاستبدال مطلوب';
  END IF;

  IF p_user_id IS DISTINCT FROM v_uid AND NOT public.loyalty_is_manager() THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;

  IF NOT public.loyalty_is_eligible_user(p_user_id) THEN
    RAISE EXCEPTION 'حساب الضيف لا يستخدم نقاط الولاء';
  END IF;

  v_settings := public.loyalty_get_settings();
  IF NOT COALESCE((v_settings->>'is_enabled')::boolean, true) THEN
    RAISE EXCEPTION 'برنامج الولاء غير مفعّل';
  END IF;

  v_min := COALESCE((v_settings->>'min_redeem_points')::integer, 100);
  IF p_points < v_min THEN
    RAISE EXCEPTION 'الحد الأدنى للاستبدال % نقطة', v_min;
  END IF;

  v_rate := COALESCE((v_settings->>'sar_per_point_redeem')::numeric, 0.01);
  v_sar := ROUND(p_points * v_rate, 2);
  IF v_sar <= 0 THEN
    RAISE EXCEPTION 'قيمة الاستبدال غير صالحة';
  END IF;

  v_row := public.loyalty_post_ledger(
    p_user_id,
    -p_points,
    'redeem',
    p_source_type,
    p_source_id,
    v_uid,
    false
  );

  RETURN jsonb_build_object(
    'success', true,
    'points', p_points,
    'sar_value', v_sar,
    'balance_after', v_row.balance_after,
    'ledger_id', v_row.id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.loyalty_redeem(uuid, integer, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.loyalty_redeem(uuid, integer, text, uuid) TO authenticated;

-- Checkout path: apply redeem after order exists; updates order total server-side.
-- Runs AFTER coupon math inside create_order_with_stock (orders.total already net of coupon).
CREATE OR REPLACE FUNCTION public.loyalty_apply_checkout_redeem(
  p_order_id uuid,
  p_points integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_order public.orders%ROWTYPE;
  v_settings jsonb;
  v_min integer;
  v_rate numeric;
  v_points integer;
  v_sar numeric(12,2);
  v_cap numeric(12,2);
  v_row public.loyalty_ledger%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;
  IF COALESCE(p_points, 0) <= 0 THEN
    RAISE EXCEPTION 'عدد النقاط غير صالح';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.user_id IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'الطلب غير موجود';
  END IF;
  IF v_order.status::text <> 'pending' THEN
    RAISE EXCEPTION 'لا يمكن استبدال النقاط على هذا الطلب';
  END IF;
  IF COALESCE(v_order.loyalty_points_redeemed, 0) > 0 THEN
    RETURN jsonb_build_object(
      'success', true,
      'already', true,
      'points', v_order.loyalty_points_redeemed,
      'sar_value', v_order.loyalty_discount_amount,
      'new_total', v_order.total
    );
  END IF;

  IF NOT public.loyalty_is_eligible_user(v_uid) THEN
    RAISE EXCEPTION 'حساب الضيف لا يستخدم نقاط الولاء';
  END IF;

  v_settings := public.loyalty_get_settings();
  IF NOT COALESCE((v_settings->>'is_enabled')::boolean, true) THEN
    RAISE EXCEPTION 'برنامج الولاء غير مفعّل';
  END IF;

  v_min := COALESCE((v_settings->>'min_redeem_points')::integer, 100);
  v_rate := COALESCE((v_settings->>'sar_per_point_redeem')::numeric, 0.01);
  v_points := p_points;

  IF v_points < v_min THEN
    RAISE EXCEPTION 'الحد الأدنى للاستبدال % نقطة', v_min;
  END IF;

  -- Cap by merchandise (total - delivery fee) so delivery fee stays payable.
  v_cap := ROUND(GREATEST(0, COALESCE(v_order.total, 0) - COALESCE(v_order.delivery_fee, 0)), 2);
  IF v_cap <= 0 OR v_rate <= 0 THEN
    RAISE EXCEPTION 'لا يمكن تطبيق خصم الولاء على هذا الطلب';
  END IF;

  IF ROUND(v_points * v_rate, 2) > v_cap THEN
    v_points := FLOOR(v_cap / v_rate)::integer;
  END IF;
  IF v_points < v_min THEN
    RAISE EXCEPTION 'رصيد/قيمة النقاط أقل من الحد الأدنى بعد سقف الطلب';
  END IF;

  v_sar := ROUND(LEAST(v_cap, v_points * v_rate), 2);
  IF v_sar <= 0 THEN
    RAISE EXCEPTION 'قيمة الاستبدال غير صالحة';
  END IF;

  v_row := public.loyalty_post_ledger(
    v_uid,
    -v_points,
    'redeem',
    'order',
    p_order_id,
    v_uid,
    false
  );

  UPDATE public.orders
  SET
    loyalty_points_redeemed = v_points,
    loyalty_discount_amount = v_sar,
    total = ROUND(GREATEST(0, total - v_sar), 2),
    updated_at = now()
  WHERE id = p_order_id
  RETURNING * INTO v_order;

  RETURN jsonb_build_object(
    'success', true,
    'points', v_points,
    'sar_value', v_sar,
    'new_total', v_order.total,
    'balance_after', v_row.balance_after,
    'ledger_id', v_row.id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.loyalty_apply_checkout_redeem(uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.loyalty_apply_checkout_redeem(uuid, integer) TO authenticated;

CREATE OR REPLACE FUNCTION public.loyalty_admin_adjust(
  p_user_id uuid,
  p_delta integer,
  p_memo text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_row public.loyalty_ledger%ROWTYPE;
  v_reason text;
  v_source uuid := gen_random_uuid();
BEGIN
  IF v_uid IS NULL OR NOT public.loyalty_is_manager() THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;
  IF p_user_id IS NULL OR COALESCE(p_delta, 0) = 0 THEN
    RAISE EXCEPTION 'تعديل النقاط غير صالح';
  END IF;
  IF NOT public.loyalty_is_eligible_user(p_user_id) THEN
    RAISE EXCEPTION 'لا يمكن تعديل نقاط حساب ضيف';
  END IF;

  v_reason := CASE
    WHEN p_delta > 0 THEN 'admin_credit'
    ELSE 'admin_debit'
  END;

  v_row := public.loyalty_post_ledger(
    p_user_id,
    p_delta,
    v_reason,
    'admin_adjust',
    v_source,
    v_uid,
    p_delta < 0
  );

  IF NULLIF(btrim(COALESCE(p_memo, '')), '') IS NOT NULL THEN
    UPDATE public.loyalty_ledger
    SET reason = left(v_reason || ': ' || btrim(p_memo), 200)
    WHERE id = v_row.id
    RETURNING * INTO v_row;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'delta', p_delta,
    'balance_after', v_row.balance_after,
    'ledger_id', v_row.id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.loyalty_admin_adjust(uuid, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.loyalty_admin_adjust(uuid, integer, text) TO authenticated;

-- ─── 6) POS: cashier lookup + redeem + reverse redeem ───────────────────────
-- Cashier-safe lookup: balance + user id by phone (no raw ledger leak).
CREATE OR REPLACE FUNCTION public.loyalty_cashier_lookup(p_phone text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid;
  v_bal integer := 0;
  v_settings jsonb;
  v_name text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;
  IF NOT public.loyalty_is_cashier_staff() THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;

  v_settings := public.loyalty_get_settings();
  IF NOT COALESCE((v_settings->>'is_enabled')::boolean, true) THEN
    RETURN jsonb_build_object('success', false, 'code', 'disabled');
  END IF;

  v_uid := public.loyalty_resolve_user_by_phone(p_phone);
  IF v_uid IS NULL OR NOT public.loyalty_is_eligible_user(v_uid) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;

  -- STABLE function: read-only (account row is created lazily on first earn/redeem).
  SELECT points_balance INTO v_bal FROM public.loyalty_accounts WHERE user_id = v_uid;
  SELECT full_name INTO v_name FROM public.profiles WHERE user_id = v_uid;

  RETURN jsonb_build_object(
    'success', true,
    'user_id', v_uid,
    'full_name', COALESCE(v_name, ''),
    'points_balance', COALESCE(v_bal, 0),
    'min_redeem_points', COALESCE((v_settings->>'min_redeem_points')::integer, 100),
    'sar_per_point_redeem', COALESCE((v_settings->>'sar_per_point_redeem')::numeric, 0.01)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.loyalty_cashier_lookup(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.loyalty_cashier_lookup(text) TO authenticated;

-- Apply redeem after POS sale (discount already reflected in sale totals).
CREATE OR REPLACE FUNCTION public.loyalty_apply_pos_redeem(
  p_sale_id uuid,
  p_points integer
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
  v_min integer;
  v_rate numeric;
  v_sar numeric(12,2);
  v_row public.loyalty_ledger%ROWTYPE;
  v_cap numeric(14,2);
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;

  SELECT * INTO v_sale FROM public.pos_sales WHERE id = p_sale_id FOR UPDATE;
  IF NOT FOUND OR v_sale.status <> 'completed' THEN
    RAISE EXCEPTION 'الفاتورة غير موجودة أو غير مكتملة';
  END IF;
  IF NOT (public.loyalty_is_manager() OR v_sale.cashier_id = auth.uid()) THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;

  IF COALESCE(v_sale.loyalty_points_redeemed, 0) > 0 THEN
    RETURN jsonb_build_object(
      'success', true,
      'points', v_sale.loyalty_points_redeemed,
      'sar_value', v_sale.loyalty_discount_amount,
      'already', true
    );
  END IF;

  v_uid := public.loyalty_resolve_user_by_phone(v_sale.customer_phone);
  IF v_uid IS NULL OR NOT public.loyalty_is_eligible_user(v_uid) THEN
    RAISE EXCEPTION 'لا يوجد حساب ولاء مرتبط برقم الجوال على الفاتورة';
  END IF;

  v_settings := public.loyalty_get_settings();
  IF NOT COALESCE((v_settings->>'is_enabled')::boolean, true) THEN
    RAISE EXCEPTION 'برنامج الولاء غير مفعّل';
  END IF;

  v_min := COALESCE((v_settings->>'min_redeem_points')::integer, 100);
  IF COALESCE(p_points, 0) < v_min THEN
    RAISE EXCEPTION 'الحد الأدنى للاستبدال % نقطة', v_min;
  END IF;

  v_rate := COALESCE((v_settings->>'sar_per_point_redeem')::numeric, 0.01);
  v_sar := ROUND(p_points * v_rate, 2);
  IF v_sar <= 0 THEN
    RAISE EXCEPTION 'قيمة الاستبدال غير صالحة';
  END IF;

  -- Cap by sale total so redeem cannot exceed what was charged.
  v_cap := ROUND(COALESCE(v_sale.total, 0) + COALESCE(v_sale.discount_total, 0), 2);
  IF v_sar > v_cap THEN
    RAISE EXCEPTION 'قيمة النقاط تتجاوز إجمالي الفاتورة';
  END IF;

  v_row := public.loyalty_post_ledger(
    v_uid,
    -p_points,
    'redeem',
    'pos_sale',
    v_sale.id,
    auth.uid(),
    false
  );

  UPDATE public.pos_sales
  SET loyalty_points_redeemed = p_points,
      loyalty_discount_amount = v_sar
  WHERE id = p_sale_id;

  RETURN jsonb_build_object(
    'success', true,
    'points', p_points,
    'sar_value', v_sar,
    'balance_after', v_row.balance_after
  );
END;
$$;

REVOKE ALL ON FUNCTION public.loyalty_apply_pos_redeem(uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.loyalty_apply_pos_redeem(uuid, integer) TO authenticated;

CREATE OR REPLACE FUNCTION public.loyalty_reverse_pos_redeem(p_sale_id uuid)
RETURNS public.loyalty_ledger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sale public.pos_sales%ROWTYPE;
  v_redeem public.loyalty_ledger%ROWTYPE;
  v_pts integer;
BEGIN
  SELECT * INTO v_sale FROM public.pos_sales WHERE id = p_sale_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_pts := COALESCE(v_sale.loyalty_points_redeemed, 0);
  IF v_pts <= 0 THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_redeem
  FROM public.loyalty_ledger
  WHERE source_type = 'pos_sale'
    AND source_id = p_sale_id
    AND reason = 'redeem'
  ORDER BY created_at DESC
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN public.loyalty_post_ledger(
    v_redeem.user_id,
    v_pts,
    'reverse_redeem',
    'pos_sale',
    p_sale_id,
    NULL,
    true
  );
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.loyalty_reverse_pos_redeem(uuid) FROM PUBLIC, anon, authenticated;

-- ─── 7) Reverse redeem on cancelled order ───────────────────────────────────
CREATE OR REPLACE FUNCTION public.loyalty_reverse_order_redeem(p_order_id uuid)
RETURNS public.loyalty_ledger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_redeem public.loyalty_ledger%ROWTYPE;
  v_pts integer;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id;
  IF NOT FOUND OR v_order.user_id IS NULL THEN
    RETURN NULL;
  END IF;

  v_pts := COALESCE(v_order.loyalty_points_redeemed, 0);
  IF v_pts <= 0 THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_redeem
  FROM public.loyalty_ledger
  WHERE source_type = 'order'
    AND source_id = p_order_id
    AND reason = 'redeem'
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN public.loyalty_post_ledger(
    v_order.user_id,
    v_pts,
    'reverse_redeem',
    'order',
    p_order_id,
    NULL,
    false
  );
EXCEPTION
  WHEN OTHERS THEN
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.loyalty_reverse_order_redeem(uuid) FROM PUBLIC, anon, authenticated;

-- ─── 8) Triggers (earn on delivered / POS completed; reverse on cancel/return/void) ─
CREATE OR REPLACE FUNCTION public.loyalty_trg_order_earn()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public.loyalty_earn_from_order(NEW.id);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.loyalty_trg_order_reverse()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Reverse earn when leaving delivered after points were granted.
  IF OLD.status = 'delivered' AND NEW.status IS DISTINCT FROM 'delivered' THEN
    PERFORM public.loyalty_reverse_order_earn(NEW.id);
  END IF;
  -- Refund redeemed checkout points when order is cancelled.
  IF NEW.status = 'cancelled' AND OLD.status IS DISTINCT FROM 'cancelled' THEN
    PERFORM public.loyalty_reverse_order_redeem(NEW.id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.loyalty_trg_pos_earn()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public.loyalty_earn_from_pos_sale(NEW.id);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.loyalty_trg_pos_reverse()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.status IN ('voided', 'returned') AND OLD.status IS DISTINCT FROM NEW.status THEN
    PERFORM public.loyalty_reverse_pos_earn(NEW.id);
    PERFORM public.loyalty_reverse_pos_redeem(NEW.id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.loyalty_trg_order_return_reverse()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.order_id IS NOT NULL THEN
    PERFORM public.loyalty_reverse_order_earn(NEW.order_id);
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.loyalty_trg_order_earn() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.loyalty_trg_order_reverse() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.loyalty_trg_pos_earn() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.loyalty_trg_pos_reverse() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.loyalty_trg_order_return_reverse() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS loyalty_order_earn_ins ON public.orders;
CREATE TRIGGER loyalty_order_earn_ins
  AFTER INSERT ON public.orders
  FOR EACH ROW
  WHEN (NEW.status = 'delivered')
  EXECUTE FUNCTION public.loyalty_trg_order_earn();

DROP TRIGGER IF EXISTS loyalty_order_earn_upd ON public.orders;
CREATE TRIGGER loyalty_order_earn_upd
  AFTER UPDATE OF status ON public.orders
  FOR EACH ROW
  WHEN (NEW.status = 'delivered' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.loyalty_trg_order_earn();

DROP TRIGGER IF EXISTS loyalty_order_reverse_upd ON public.orders;
CREATE TRIGGER loyalty_order_reverse_upd
  AFTER UPDATE OF status ON public.orders
  FOR EACH ROW
  WHEN (
    NEW.status IS DISTINCT FROM OLD.status
    AND (
      OLD.status = 'delivered'
      OR NEW.status = 'cancelled'
    )
  )
  EXECUTE FUNCTION public.loyalty_trg_order_reverse();

DROP TRIGGER IF EXISTS loyalty_pos_earn ON public.pos_sales;
CREATE CONSTRAINT TRIGGER loyalty_pos_earn
  AFTER INSERT ON public.pos_sales
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.status = 'completed')
  EXECUTE FUNCTION public.loyalty_trg_pos_earn();

DROP TRIGGER IF EXISTS loyalty_pos_reverse ON public.pos_sales;
CREATE TRIGGER loyalty_pos_reverse
  AFTER UPDATE OF status ON public.pos_sales
  FOR EACH ROW
  WHEN (NEW.status IN ('voided', 'returned') AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.loyalty_trg_pos_reverse();

DROP TRIGGER IF EXISTS loyalty_order_return_reverse_ins ON public.order_returns;
CREATE TRIGGER loyalty_order_return_reverse_ins
  AFTER INSERT ON public.order_returns
  FOR EACH ROW
  WHEN (NEW.status = 'refunded')
  EXECUTE FUNCTION public.loyalty_trg_order_return_reverse();

DROP TRIGGER IF EXISTS loyalty_order_return_reverse_upd ON public.order_returns;
CREATE TRIGGER loyalty_order_return_reverse_upd
  AFTER UPDATE OF status ON public.order_returns
  FOR EACH ROW
  WHEN (NEW.status = 'refunded' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.loyalty_trg_order_return_reverse();

NOTIFY pgrst, 'reload schema';
