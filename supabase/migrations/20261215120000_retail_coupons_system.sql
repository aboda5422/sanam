-- Sanam retail coupons system (real implementation; replaces stub coupons + fake preview_coupon_code)
-- Idempotent. Adapted from the reference implementation (retail_coupons_system + prepaid_coupons + pos_coupon_code_redemption
-- + server-side coupon math in create_order). No AAL2 / MFA gates: panel access via is_panel_user().

-- ============================================================
-- 1) coupons: upgrade stub -> full schema
-- ============================================================
CREATE TABLE IF NOT EXISTS public.coupons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  kind TEXT NOT NULL DEFAULT 'percent',
  prepaid_balance NUMERIC(12,2) NOT NULL DEFAULT 0,
  prepaid_single_use BOOLEAN NOT NULL DEFAULT false,
  max_total_claims INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.coupons
  ADD COLUMN IF NOT EXISTS title TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS description TEXT,
  ADD COLUMN IF NOT EXISTS value NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (value >= 0),
  ADD COLUMN IF NOT EXISTS free_delivery_uses INT NOT NULL DEFAULT 1 CHECK (free_delivery_uses >= 1),
  ADD COLUMN IF NOT EXISTS audience TEXT NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS starts_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ends_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS validity_days INT CHECK (validity_days IS NULL OR validity_days > 0),
  ADD COLUMN IF NOT EXISTS max_redemptions_per_user INT NOT NULL DEFAULT 1 CHECK (max_redemptions_per_user >= 1),
  ADD COLUMN IF NOT EXISTS min_order_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (min_order_amount >= 0),
  ADD COLUMN IF NOT EXISTS show_registration_popup BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS retail_only BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS beneficiary_name TEXT,
  ADD COLUMN IF NOT EXISTS assigned_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS share_instructions TEXT,
  ADD COLUMN IF NOT EXISTS prepaid_balance NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS prepaid_single_use BOOLEAN NOT NULL DEFAULT false;

-- code becomes optional
ALTER TABLE public.coupons ALTER COLUMN code DROP NOT NULL;

-- kind / audience checks (expanded)
ALTER TABLE public.coupons DROP CONSTRAINT IF EXISTS coupons_kind_check;
ALTER TABLE public.coupons ADD CONSTRAINT coupons_kind_check
  CHECK (kind IN ('percent', 'fixed', 'free_delivery', 'prepaid'));

ALTER TABLE public.coupons DROP CONSTRAINT IF EXISTS coupons_audience_check;
ALTER TABLE public.coupons ADD CONSTRAINT coupons_audience_check
  CHECK (audience IN ('all', 'new_registration', 'manual', 'first_order'));

ALTER TABLE public.coupons DROP CONSTRAINT IF EXISTS coupons_prepaid_balance_check;
ALTER TABLE public.coupons ADD CONSTRAINT coupons_prepaid_balance_check
  CHECK (prepaid_balance >= 0);

-- Replace UNIQUE(code) with case-insensitive partial unique index
ALTER TABLE public.coupons DROP CONSTRAINT IF EXISTS coupons_code_key;
DROP INDEX IF EXISTS public.coupons_code_key;
-- normalise blank codes to NULL so the partial index stays clean
UPDATE public.coupons SET code = NULL WHERE code IS NOT NULL AND btrim(code) = '';

CREATE UNIQUE INDEX IF NOT EXISTS coupons_code_unique_idx
  ON public.coupons (lower(code))
  WHERE code IS NOT NULL AND btrim(code) <> '';

CREATE INDEX IF NOT EXISTS coupons_active_audience_idx
  ON public.coupons (is_active, audience, show_registration_popup);

COMMENT ON TABLE public.coupons IS 'Retail coupon campaigns (codes + claimable vouchers)';
COMMENT ON COLUMN public.coupons.prepaid_balance IS 'Remaining prepaid wallet balance (kind=prepaid)';
COMMENT ON COLUMN public.coupons.prepaid_single_use IS 'Deactivate after first successful redemption';

DROP TRIGGER IF EXISTS update_coupons_updated_at ON public.coupons;
CREATE TRIGGER update_coupons_updated_at
  BEFORE UPDATE ON public.coupons
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ============================================================
-- 2) user_coupons (customer wallet)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.user_coupons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  coupon_id UUID NOT NULL REFERENCES public.coupons(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'available'
    CHECK (status IN ('available', 'used', 'expired')),
  source TEXT NOT NULL DEFAULT 'claim'
    CHECK (source IN ('registration', 'code', 'manual', 'claim')),
  uses_remaining INT NOT NULL DEFAULT 1 CHECK (uses_remaining >= 0),
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS user_coupons_user_status_idx
  ON public.user_coupons (user_id, status, expires_at);

CREATE INDEX IF NOT EXISTS user_coupons_coupon_idx
  ON public.user_coupons (coupon_id);

COMMENT ON TABLE public.user_coupons IS 'Customer wallet of claimed/assigned coupons';

DROP TRIGGER IF EXISTS update_user_coupons_updated_at ON public.user_coupons;
CREATE TRIGGER update_user_coupons_updated_at
  BEFORE UPDATE ON public.user_coupons
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ============================================================
-- 3) coupon_redemptions: target constraint + FKs
-- ============================================================
CREATE TABLE IF NOT EXISTS public.coupon_redemptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_coupon_id UUID,
  coupon_id UUID,
  order_id UUID,
  pos_sale_id UUID,
  user_id UUID,
  discount_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  delivery_waived NUMERIC(12,2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.coupon_redemptions
  ALTER COLUMN order_id DROP NOT NULL,
  ALTER COLUMN user_coupon_id DROP NOT NULL,
  ALTER COLUMN user_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS pos_sale_id UUID;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'coupon_redemptions_coupon_id_fkey'
                 AND conrelid = 'public.coupon_redemptions'::regclass) THEN
    ALTER TABLE public.coupon_redemptions
      ADD CONSTRAINT coupon_redemptions_coupon_id_fkey
      FOREIGN KEY (coupon_id) REFERENCES public.coupons(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'coupon_redemptions_user_coupon_id_fkey'
                 AND conrelid = 'public.coupon_redemptions'::regclass) THEN
    ALTER TABLE public.coupon_redemptions
      ADD CONSTRAINT coupon_redemptions_user_coupon_id_fkey
      FOREIGN KEY (user_coupon_id) REFERENCES public.user_coupons(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'coupon_redemptions_order_id_fkey'
                 AND conrelid = 'public.coupon_redemptions'::regclass) THEN
    ALTER TABLE public.coupon_redemptions
      ADD CONSTRAINT coupon_redemptions_order_id_fkey
      FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'coupon_redemptions_pos_sale_id_fkey'
                 AND conrelid = 'public.coupon_redemptions'::regclass) THEN
    ALTER TABLE public.coupon_redemptions
      ADD CONSTRAINT coupon_redemptions_pos_sale_id_fkey
      FOREIGN KEY (pos_sale_id) REFERENCES public.pos_sales(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'coupon_redemptions_user_id_fkey'
                 AND conrelid = 'public.coupon_redemptions'::regclass) THEN
    ALTER TABLE public.coupon_redemptions
      ADD CONSTRAINT coupon_redemptions_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;
  END IF;
END
$$;

ALTER TABLE public.coupon_redemptions DROP CONSTRAINT IF EXISTS coupon_redemptions_target_chk;
ALTER TABLE public.coupon_redemptions
  ADD CONSTRAINT coupon_redemptions_target_chk
  CHECK (order_id IS NOT NULL OR pos_sale_id IS NOT NULL);

CREATE UNIQUE INDEX IF NOT EXISTS coupon_redemptions_order_uc_uidx
  ON public.coupon_redemptions (order_id, user_coupon_id)
  WHERE order_id IS NOT NULL AND user_coupon_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS coupon_redemptions_created_idx
  ON public.coupon_redemptions (created_at DESC);

CREATE INDEX IF NOT EXISTS coupon_redemptions_coupon_user_idx
  ON public.coupon_redemptions (coupon_id, user_id);

CREATE INDEX IF NOT EXISTS coupon_redemptions_pos_sale_idx
  ON public.coupon_redemptions (pos_sale_id)
  WHERE pos_sale_id IS NOT NULL;

COMMENT ON TABLE public.coupon_redemptions IS 'Per-order / per-POS-sale coupon usage for accounting';

-- ============================================================
-- 4) orders: coupon columns
-- ============================================================
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS user_coupon_id UUID REFERENCES public.user_coupons(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS coupon_code TEXT,
  ADD COLUMN IF NOT EXISTS coupon_discount_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS coupon_delivery_waived NUMERIC(12,2) NOT NULL DEFAULT 0;

-- ============================================================
-- 5) RLS
-- ============================================================
ALTER TABLE public.coupons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_coupons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coupon_redemptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Panel manage coupons" ON public.coupons;
CREATE POLICY "Panel manage coupons"
  ON public.coupons FOR ALL TO authenticated
  USING (public.is_panel_user())
  WITH CHECK (public.is_panel_user());

-- Customers: publicly promoted active coupons + any coupon in their own wallet.
-- Manual / prepaid coupons (secret codes, balances) are NOT listable by other customers.
DROP POLICY IF EXISTS "Customers read active coupons" ON public.coupons;
CREATE POLICY "Customers read active coupons"
  ON public.coupons FOR SELECT TO authenticated
  USING (
    public.is_panel_user()
    OR (
      is_active = true
      AND kind <> 'prepaid'
      AND audience IN ('all', 'new_registration', 'first_order')
    )
    OR EXISTS (
      SELECT 1 FROM public.user_coupons uc
      WHERE uc.coupon_id = coupons.id AND uc.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "Customers view own user_coupons" ON public.user_coupons;
CREATE POLICY "Customers view own user_coupons"
  ON public.user_coupons FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR public.is_panel_user());

DROP POLICY IF EXISTS "Panel manage user_coupons" ON public.user_coupons;
CREATE POLICY "Panel manage user_coupons"
  ON public.user_coupons FOR ALL TO authenticated
  USING (public.is_panel_user())
  WITH CHECK (public.is_panel_user());

DROP POLICY IF EXISTS "Customers view own redemptions" ON public.coupon_redemptions;
CREATE POLICY "Customers view own redemptions"
  ON public.coupon_redemptions FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR public.is_panel_user());

DROP POLICY IF EXISTS "Panel manage redemptions" ON public.coupon_redemptions;
CREATE POLICY "Panel manage redemptions"
  ON public.coupon_redemptions FOR ALL TO authenticated
  USING (public.is_panel_user())
  WITH CHECK (public.is_panel_user());

-- ============================================================
-- 6) Functions
-- ============================================================

-- Expire stale vouchers
CREATE OR REPLACE FUNCTION public.expire_user_coupons(p_user_id UUID DEFAULT auth.uid())
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.user_coupons
  SET status = 'expired', updated_at = now()
  WHERE user_id = p_user_id
    AND status = 'available'
    AND expires_at IS NOT NULL
    AND expires_at < now();
$$;

-- Claim a coupon (by id or code) into the customer's wallet
CREATE OR REPLACE FUNCTION public.claim_coupon_to_wallet(
  p_coupon_id UUID DEFAULT NULL,
  p_code TEXT DEFAULT NULL,
  p_source TEXT DEFAULT 'claim'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_coupon public.coupons%ROWTYPE;
  v_existing INT;
  v_claims INT;
  v_uc_id UUID;
  v_expires TIMESTAMPTZ;
  v_uses INT;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;

  PERFORM public.expire_user_coupons(v_uid);

  IF p_coupon_id IS NOT NULL THEN
    SELECT * INTO v_coupon FROM public.coupons WHERE id = p_coupon_id;
  ELSIF p_code IS NOT NULL AND btrim(p_code) <> '' THEN
    SELECT * INTO v_coupon FROM public.coupons WHERE lower(code) = lower(btrim(p_code));
  ELSE
    RAISE EXCEPTION 'قسيمة غير محددة';
  END IF;

  IF NOT FOUND OR v_coupon.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'القسيمة غير متاحة';
  END IF;

  IF v_coupon.kind = 'prepaid' THEN
    IF v_coupon.code IS NULL OR btrim(v_coupon.code) = '' THEN
      RAISE EXCEPTION 'الكوبون المدفوع يحتاج كوداً';
    END IF;
    IF v_coupon.prepaid_balance <= 0 THEN
      RAISE EXCEPTION 'رصيد الكوبون منتهٍ';
    END IF;
  END IF;

  IF v_coupon.assigned_user_id IS NOT NULL AND v_coupon.assigned_user_id <> v_uid THEN
    RAISE EXCEPTION 'هذا الكوبون مخصص لمستفيد آخر';
  END IF;

  IF v_coupon.starts_at IS NOT NULL AND v_coupon.starts_at > now() THEN
    RAISE EXCEPTION 'القسيمة لم تبدأ بعد';
  END IF;
  IF v_coupon.ends_at IS NOT NULL AND v_coupon.ends_at < now() THEN
    RAISE EXCEPTION 'انتهت صلاحية القسيمة';
  END IF;

  -- first_order audience: only customers without any non-cancelled order
  IF v_coupon.audience = 'first_order' AND EXISTS (
    SELECT 1 FROM public.orders o
    WHERE o.user_id = v_uid AND o.status IS DISTINCT FROM 'cancelled'::public.order_status
  ) THEN
    RAISE EXCEPTION 'هذه القسيمة متاحة للطلب الأول فقط';
  END IF;

  SELECT count(*)::int INTO v_existing
  FROM public.user_coupons
  WHERE user_id = v_uid AND coupon_id = v_coupon.id AND status IN ('available', 'used');

  IF v_coupon.kind <> 'prepaid' AND v_existing >= v_coupon.max_redemptions_per_user THEN
    SELECT id INTO v_uc_id
    FROM public.user_coupons
    WHERE user_id = v_uid AND coupon_id = v_coupon.id AND status = 'available'
    ORDER BY claimed_at DESC
    LIMIT 1;
    IF v_uc_id IS NOT NULL THEN
      RETURN jsonb_build_object('success', true, 'user_coupon_id', v_uc_id, 'already', true);
    END IF;
    RAISE EXCEPTION 'سبق لك الحصول على هذه القسيمة';
  END IF;

  IF v_coupon.kind = 'prepaid' THEN
    SELECT id INTO v_uc_id
    FROM public.user_coupons
    WHERE user_id = v_uid AND coupon_id = v_coupon.id AND status = 'available'
    ORDER BY claimed_at DESC
    LIMIT 1;
    IF v_uc_id IS NOT NULL THEN
      RETURN jsonb_build_object('success', true, 'user_coupon_id', v_uc_id, 'already', true);
    END IF;
  END IF;

  IF v_coupon.max_total_claims IS NOT NULL AND v_coupon.kind <> 'prepaid' THEN
    SELECT count(*)::int INTO v_claims FROM public.user_coupons WHERE coupon_id = v_coupon.id;
    IF v_claims >= v_coupon.max_total_claims THEN
      RAISE EXCEPTION 'نفدت كمية هذه القسيمة';
    END IF;
  END IF;

  v_uses := CASE
    WHEN v_coupon.kind = 'free_delivery' THEN GREATEST(1, v_coupon.free_delivery_uses)
    WHEN v_coupon.kind = 'prepaid' THEN 9999
    ELSE 1
  END;
  v_expires := CASE
    WHEN v_coupon.validity_days IS NOT NULL THEN now() + make_interval(days => v_coupon.validity_days)
    ELSE v_coupon.ends_at
  END;

  INSERT INTO public.user_coupons (user_id, coupon_id, status, source, uses_remaining, expires_at)
  VALUES (
    v_uid,
    v_coupon.id,
    'available',
    CASE WHEN COALESCE(NULLIF(p_source, ''), 'claim') IN ('registration', 'code', 'manual', 'claim')
         THEN COALESCE(NULLIF(p_source, ''), 'claim') ELSE 'claim' END,
    v_uses,
    v_expires
  )
  RETURNING id INTO v_uc_id;

  RETURN jsonb_build_object(
    'success', true,
    'user_coupon_id', v_uc_id,
    'coupon_id', v_coupon.id,
    'title', v_coupon.title,
    'uses_remaining', v_uses,
    'expires_at', v_expires
  );
END;
$$;

-- Claim all registration-popup coupons for the current user
CREATE OR REPLACE FUNCTION public.claim_registration_coupons()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  r RECORD;
  v_results JSONB := '[]'::jsonb;
  v_one JSONB;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;

  FOR r IN
    SELECT id
    FROM public.coupons
    WHERE is_active = true
      AND audience = 'new_registration'
      AND show_registration_popup = true
      AND (starts_at IS NULL OR starts_at <= now())
      AND (ends_at IS NULL OR ends_at >= now())
  LOOP
    BEGIN
      v_one := public.claim_coupon_to_wallet(r.id, NULL, 'registration');
      v_results := v_results || jsonb_build_array(v_one);
    EXCEPTION WHEN OTHERS THEN
      v_results := v_results || jsonb_build_array(jsonb_build_object('coupon_id', r.id, 'error', SQLERRM));
    END;
  END LOOP;

  RETURN jsonb_build_object('success', true, 'claims', v_results);
END;
$$;

-- Client-supplied amounts are ignored. create_order_with_stock records the redemption itself.
-- A second call from checkout is a no-op once that redemption exists.
CREATE OR REPLACE FUNCTION public.redeem_user_coupon_on_order(
  p_user_coupon_id UUID,
  p_order_id UUID,
  p_discount_amount NUMERIC DEFAULT 0,
  p_delivery_waived NUMERIC DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_uc public.user_coupons%ROWTYPE;
  v_order public.orders%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;

  SELECT * INTO v_uc FROM public.user_coupons WHERE id = p_user_coupon_id;
  IF NOT FOUND OR v_uc.user_id <> v_uid THEN
    RAISE EXCEPTION 'القسيمة غير موجودة';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id;
  IF NOT FOUND OR v_order.user_id <> v_uid THEN
    RAISE EXCEPTION 'الطلب غير موجود';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.coupon_redemptions
    WHERE order_id = p_order_id AND user_coupon_id = p_user_coupon_id
  ) THEN
    RETURN jsonb_build_object('success', true, 'already', true);
  END IF;

  RAISE EXCEPTION 'القسيمة تُحسب مع إنشاء الطلب ولا تُمرَّر من الجهاز';
END;
$$;

-- Preview coupon by code (checkout + POS). Real math; server is source of truth.
CREATE OR REPLACE FUNCTION public.preview_coupon_code(
  p_code TEXT,
  p_amount NUMERIC,
  p_delivery NUMERIC DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_panel BOOLEAN;
  v_coupon public.coupons%ROWTYPE;
  v_amount NUMERIC := GREATEST(0, ROUND(COALESCE(p_amount, 0), 2));
  v_delivery NUMERIC := GREATEST(0, ROUND(COALESCE(p_delivery, 0), 2));
  v_product_disc NUMERIC := 0;
  v_delivery_waived NUMERIC := 0;
  v_effective_delivery NUMERIC;
  v_applied NUMERIC := 0;
  v_balance NUMERIC;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;

  v_panel := COALESCE(public.is_panel_user(), false);

  IF p_code IS NULL OR btrim(p_code) = '' THEN
    RAISE EXCEPTION 'أدخل كود القسيمة';
  END IF;

  SELECT * INTO v_coupon
  FROM public.coupons
  WHERE lower(code) = lower(btrim(p_code));

  IF NOT FOUND OR v_coupon.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'كود القسيمة غير صالح';
  END IF;

  IF v_coupon.starts_at IS NOT NULL AND v_coupon.starts_at > now() THEN
    RAISE EXCEPTION 'القسيمة لم تبدأ بعد';
  END IF;
  IF v_coupon.ends_at IS NOT NULL AND v_coupon.ends_at < now() THEN
    RAISE EXCEPTION 'انتهت صلاحية القسيمة';
  END IF;

  -- Customer-only gates (cashier previews for walk-in customers skip them)
  IF NOT v_panel THEN
    IF v_coupon.assigned_user_id IS NOT NULL AND v_coupon.assigned_user_id <> v_uid THEN
      RAISE EXCEPTION 'هذا الكوبون مخصص لمستفيد آخر';
    END IF;
    IF v_coupon.audience = 'first_order' AND EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.user_id = v_uid AND o.status IS DISTINCT FROM 'cancelled'::public.order_status
    ) THEN
      RAISE EXCEPTION 'هذه القسيمة متاحة للطلب الأول فقط';
    END IF;
    IF v_coupon.kind <> 'prepaid' AND (
      SELECT count(*) FROM public.coupon_redemptions r
      WHERE r.coupon_id = v_coupon.id AND r.user_id = v_uid
    ) >= v_coupon.max_redemptions_per_user THEN
      RAISE EXCEPTION 'سبق لك استخدام هذه القسيمة';
    END IF;
  END IF;

  IF v_coupon.max_total_claims IS NOT NULL AND v_coupon.kind <> 'prepaid' AND (
    SELECT count(*) FROM public.coupon_redemptions r WHERE r.coupon_id = v_coupon.id
  ) >= v_coupon.max_total_claims THEN
    RAISE EXCEPTION 'انتهت كمية القسيمة';
  END IF;

  IF v_amount < COALESCE(v_coupon.min_order_amount, 0) THEN
    RAISE EXCEPTION 'الحد الأدنى لاستخدام القسيمة % ر.س', v_coupon.min_order_amount;
  END IF;

  IF v_coupon.kind = 'percent' THEN
    v_product_disc := ROUND(v_amount * LEAST(100, GREATEST(0, v_coupon.value)) / 100.0, 2);
  ELSIF v_coupon.kind = 'fixed' THEN
    v_product_disc := ROUND(LEAST(v_amount, GREATEST(0, v_coupon.value)), 2);
  ELSIF v_coupon.kind = 'free_delivery' THEN
    v_delivery_waived := v_delivery;
  ELSIF v_coupon.kind = 'prepaid' THEN
    v_balance := GREATEST(0, COALESCE(v_coupon.prepaid_balance, 0));
    IF v_balance <= 0 THEN
      RAISE EXCEPTION 'رصيد الكوبون المدفوع منتهٍ';
    END IF;
    v_applied := ROUND(LEAST(v_balance, v_amount + v_delivery), 2);
    v_product_disc := ROUND(LEAST(v_applied, v_amount), 2);
    v_delivery_waived := ROUND(LEAST(GREATEST(0, v_applied - v_product_disc), v_delivery), 2);
  ELSE
    RAISE EXCEPTION 'نوع القسيمة غير مدعوم';
  END IF;

  v_effective_delivery := ROUND(GREATEST(0, v_delivery - v_delivery_waived), 2);
  v_applied := ROUND(v_product_disc + v_delivery_waived, 2);

  IF v_applied <= 0 AND v_coupon.kind <> 'free_delivery' THEN
    RAISE EXCEPTION 'لا يمكن تطبيق القسيمة على هذا المبلغ';
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'coupon_id', v_coupon.id,
    'code', v_coupon.code,
    'title', v_coupon.title,
    'kind', v_coupon.kind,
    'prepaid_balance', v_coupon.prepaid_balance,
    'value', v_coupon.value,
    'min_order_amount', v_coupon.min_order_amount,
    'product_discount', v_product_disc,
    'delivery_waived', v_delivery_waived,
    'effective_delivery', v_effective_delivery,
    'applied_total', v_applied,
    'beneficiary_name', v_coupon.beneficiary_name
  );
END;
$$;

-- Recharge a prepaid coupon (panel staff only, no AAL2)
CREATE OR REPLACE FUNCTION public.recharge_prepaid_coupon(
  p_coupon_id UUID,
  p_amount NUMERIC
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_coupon public.coupons%ROWTYPE;
  v_add NUMERIC := COALESCE(p_amount, 0);
BEGIN
  IF NOT COALESCE(public.is_panel_user(), false) THEN
    RAISE EXCEPTION 'صلاحيات غير كافية';
  END IF;
  IF v_add <= 0 THEN
    RAISE EXCEPTION 'مبلغ الشحن يجب أن يكون أكبر من صفر';
  END IF;

  SELECT * INTO v_coupon FROM public.coupons WHERE id = p_coupon_id FOR UPDATE;
  IF NOT FOUND OR v_coupon.kind <> 'prepaid' THEN
    RAISE EXCEPTION 'كوبون مدفوع غير موجود';
  END IF;

  UPDATE public.coupons
  SET
    prepaid_balance = prepaid_balance + v_add,
    value = value + v_add,
    is_active = true,
    updated_at = now()
  WHERE id = p_coupon_id;

  RETURN jsonb_build_object(
    'success', true,
    'prepaid_balance', (SELECT prepaid_balance FROM public.coupons WHERE id = p_coupon_id)
  );
END;
$$;

-- ============================================================
-- 7) create_order_with_stock: live function + server-side coupon validation/application
--    Stock deduction + order_items insert are unchanged from the live definition.
-- ============================================================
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

  -- ---------- Coupon: server-side validation & math (client coupon amounts are ignored) ----------
  v_subtotal := ROUND(GREATEST(0, COALESCE(NULLIF(p_order->>'subtotal', '')::numeric, 0)), 2);
  v_discount_amount := ROUND(GREATEST(0, COALESCE(NULLIF(p_order->>'discount_amount', '')::numeric, 0)), 2);
  v_after := ROUND(GREATEST(0, v_subtotal - v_discount_amount), 2);
  v_base_delivery := ROUND(GREATEST(0, COALESCE(NULLIF(p_order->>'delivery_fee', '')::numeric, 0)), 2);
  v_total := ROUND(GREATEST(0, COALESCE(NULLIF(p_order->>'total', '')::numeric, 0)), 2);
  v_delivery := v_base_delivery;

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
      -- same math as checkout: total = subtotal - account discount - coupon discount + effective delivery
      v_total := ROUND(GREATEST(0, v_after - v_product_disc + v_delivery), 2);
    END IF;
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
    user_coupon_id, coupon_code, coupon_discount_amount, coupon_delivery_waived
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
    CASE WHEN v_have_coupon THEN v_total ELSE COALESCE((p_order->>'total')::numeric, 0) END,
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
    CASE WHEN v_have_coupon THEN v_waived ELSE 0 END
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

    INSERT INTO public.order_items (
      order_id, product_id, barcode, product_name, product_image,
      quantity, unit_price, total_price, stock_units
    ) VALUES (
      v_order.id,
      v_product_id,
      v_barcode,
      v_name,
      v_image,
      v_qty,
      v_unit_price,
      COALESCE((v_item->>'total_price')::numeric, v_unit_price * v_qty),
      v_base
    );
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
      'coupon_discount', CASE WHEN v_have_coupon THEN v_product_disc ELSE 0 END,
      'delivery_waived', CASE WHEN v_have_coupon THEN v_waived ELSE 0 END,
      'delivery_fee', v_order.delivery_fee,
      'total', v_order.total
    )
  );
END;
$function$;

-- ============================================================
-- 8) Seed: 3 free deliveries for new registrations (popup)
-- ============================================================
INSERT INTO public.coupons (
  title, description, kind, value, free_delivery_uses, audience,
  validity_days, max_redemptions_per_user, show_registration_popup, is_active, retail_only
)
SELECT
  '3 توصيلات مجانية',
  'توصيل مجاني على أول 3 طلبات عند التسجيل',
  'free_delivery',
  0,
  3,
  'new_registration',
  60,
  1,
  true,
  true,
  true
WHERE NOT EXISTS (
  SELECT 1 FROM public.coupons
  WHERE audience = 'new_registration' AND show_registration_popup = true AND kind = 'free_delivery'
);

-- ============================================================
-- 9) Grants
-- ============================================================
GRANT EXECUTE ON FUNCTION public.expire_user_coupons(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.claim_coupon_to_wallet(UUID, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.claim_registration_coupons() TO authenticated;
GRANT EXECUTE ON FUNCTION public.redeem_user_coupon_on_order(UUID, UUID, NUMERIC, NUMERIC) TO authenticated;
GRANT EXECUTE ON FUNCTION public.preview_coupon_code(TEXT, NUMERIC, NUMERIC) TO authenticated;
GRANT EXECUTE ON FUNCTION public.recharge_prepaid_coupon(UUID, NUMERIC) TO authenticated;
GRANT EXECUTE ON FUNCTION public.create_order_with_stock(JSONB, JSONB) TO authenticated;

NOTIFY pgrst, 'reload schema';
