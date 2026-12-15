-- Customer store credit ("محفظة رصيد المتجر") for missing / out-of-stock refunds.
--
-- Saudi e-commerce rules baked in:
--   * Store credit is NEVER the forced destination of a refund. order_returns.refund_destination
--     defaults to 'original' (card refund via Moyasar / cash settlement) and only the customer
--     can switch it to 'store_credit', with an explicit consent timestamp.
--   * Credit that funded an order always flows back to credit (it never becomes cash), while the
--     card/cash part keeps going back to the original instrument unless the customer asks otherwise.
--   * Balance is usable on future orders at checkout, server-applied (client amounts are advisory).
--
-- Naming note: public.wallet_transactions / public.driver_wallet already belong to DRIVERS,
-- so the customer wallet uses the store_credit_* prefix everywhere.

-- ─── 1) Tables ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.store_credit_accounts (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  balance numeric(12,2) NOT NULL DEFAULT 0 CHECK (balance >= 0),
  lifetime_credited numeric(12,2) NOT NULL DEFAULT 0 CHECK (lifetime_credited >= 0),
  lifetime_debited numeric(12,2) NOT NULL DEFAULT 0 CHECK (lifetime_debited >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.store_credit_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  delta_amount numeric(12,2) NOT NULL,
  balance_after numeric(12,2) NOT NULL CHECK (balance_after >= 0),
  reason text NOT NULL,
  source_type text NOT NULL,
  source_id uuid NULL,
  note text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  CONSTRAINT store_credit_ledger_delta_nonzero CHECK (delta_amount <> 0)
);

CREATE INDEX IF NOT EXISTS idx_store_credit_ledger_user_created
  ON public.store_credit_ledger (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_store_credit_ledger_created
  ON public.store_credit_ledger (created_at DESC);

-- Idempotency: one ledger row per (source_type, source_id, reason).
DROP INDEX IF EXISTS public.store_credit_ledger_source_reason_uidx;
CREATE UNIQUE INDEX store_credit_ledger_source_reason_uidx
  ON public.store_credit_ledger (
    source_type,
    COALESCE(source_id, '00000000-0000-0000-0000-000000000000'::uuid),
    reason
  );

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS store_credit_applied numeric(12,2) NOT NULL DEFAULT 0;

COMMENT ON COLUMN public.orders.store_credit_applied IS
  'SAR paid from the customer store credit wallet (server-applied at checkout; orders.total is already net of it).';

ALTER TABLE public.order_returns
  ADD COLUMN IF NOT EXISTS refund_destination text NOT NULL DEFAULT 'original',
  ADD COLUMN IF NOT EXISTS refund_destination_chosen_at timestamptz,
  ADD COLUMN IF NOT EXISTS store_credit_consent_at timestamptz,
  ADD COLUMN IF NOT EXISTS store_credit_amount numeric(12,2) NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.order_returns'::regclass
      AND conname = 'order_returns_refund_destination_check'
  ) THEN
    ALTER TABLE public.order_returns
      ADD CONSTRAINT order_returns_refund_destination_check
      CHECK (refund_destination IN ('original', 'store_credit'));
  END IF;
END $$;

COMMENT ON COLUMN public.order_returns.refund_destination IS
  'Where the refund goes: original payment instrument (default) or customer store credit (customer choice only).';
COMMENT ON COLUMN public.order_returns.store_credit_consent_at IS
  'Explicit customer acceptance of receiving the refund as store credit (PDPL-style audit trail).';

INSERT INTO public.store_settings (key, value, updated_at)
VALUES (
  'store_credit',
  jsonb_build_object(
    'is_enabled', true,
    'allow_checkout_use', true,
    'min_apply_amount', 1
  ),
  now()
)
ON CONFLICT (key) DO NOTHING;

-- ─── 2) RLS ─────────────────────────────────────────────────────────────────
ALTER TABLE public.store_credit_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.store_credit_ledger ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.store_credit_accounts FROM anon, authenticated;
REVOKE ALL ON public.store_credit_ledger FROM anon, authenticated;
GRANT SELECT ON public.store_credit_accounts TO authenticated;
GRANT SELECT ON public.store_credit_ledger TO authenticated;

CREATE OR REPLACE FUNCTION public.store_credit_can_read(p_user_id uuid)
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

REVOKE ALL ON FUNCTION public.store_credit_can_read(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.store_credit_can_read(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.store_credit_is_manager()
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

REVOKE ALL ON FUNCTION public.store_credit_is_manager() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.store_credit_is_manager() TO authenticated;

DROP POLICY IF EXISTS "Store credit accounts select" ON public.store_credit_accounts;
CREATE POLICY "Store credit accounts select" ON public.store_credit_accounts
  FOR SELECT TO authenticated
  USING (public.store_credit_can_read(user_id));

DROP POLICY IF EXISTS "Store credit ledger select" ON public.store_credit_ledger;
CREATE POLICY "Store credit ledger select" ON public.store_credit_ledger
  FOR SELECT TO authenticated
  USING (public.store_credit_can_read(user_id));

-- ─── 3) Settings + internal helpers ─────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.store_credit_get_settings()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v jsonb;
BEGIN
  SELECT value INTO v FROM public.store_settings WHERE key = 'store_credit';
  v := COALESCE(v, '{}'::jsonb);
  RETURN jsonb_build_object(
    'is_enabled', COALESCE((v->>'is_enabled')::boolean, true),
    'allow_checkout_use', COALESCE((v->>'allow_checkout_use')::boolean, true),
    'min_apply_amount', GREATEST(0, COALESCE((v->>'min_apply_amount')::numeric, 1))
  );
END;
$$;

REVOKE ALL ON FUNCTION public.store_credit_get_settings() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.store_credit_get_settings() TO authenticated;

CREATE OR REPLACE FUNCTION public.store_credit_ensure_account(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.store_credit_accounts (user_id)
  VALUES (p_user_id)
  ON CONFLICT (user_id) DO NOTHING;
END;
$$;

REVOKE ALL ON FUNCTION public.store_credit_ensure_account(uuid) FROM PUBLIC, anon, authenticated;

-- Guests (profiles.is_guest) have no durable account, so they never hold store credit.
CREATE OR REPLACE FUNCTION public.store_credit_is_eligible_user(p_user_id uuid)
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

REVOKE ALL ON FUNCTION public.store_credit_is_eligible_user(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.store_credit_post_ledger(
  p_user_id uuid,
  p_delta numeric,
  p_reason text,
  p_source_type text,
  p_source_id uuid,
  p_note text DEFAULT NULL,
  p_created_by uuid DEFAULT NULL
)
RETURNS public.store_credit_ledger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_acc public.store_credit_accounts%ROWTYPE;
  v_delta numeric(12,2);
  v_bal numeric(12,2);
  v_row public.store_credit_ledger%ROWTYPE;
  v_exist uuid;
BEGIN
  v_delta := ROUND(COALESCE(p_delta, 0), 2);

  IF p_user_id IS NULL OR v_delta = 0 OR NULLIF(btrim(COALESCE(p_reason, '')), '') IS NULL THEN
    RAISE EXCEPTION 'حركة رصيد المتجر غير صالحة';
  END IF;

  IF p_source_id IS NOT NULL THEN
    SELECT id INTO v_exist
    FROM public.store_credit_ledger
    WHERE source_type = p_source_type
      AND source_id IS NOT DISTINCT FROM p_source_id
      AND reason = p_reason
    LIMIT 1;
    IF v_exist IS NOT NULL THEN
      SELECT * INTO v_row FROM public.store_credit_ledger WHERE id = v_exist;
      RETURN v_row;
    END IF;
  END IF;

  PERFORM public.store_credit_ensure_account(p_user_id);

  SELECT * INTO v_acc
  FROM public.store_credit_accounts
  WHERE user_id = p_user_id
  FOR UPDATE;

  -- Re-check after the lock (concurrent callers of the same source)
  IF p_source_id IS NOT NULL THEN
    SELECT id INTO v_exist
    FROM public.store_credit_ledger
    WHERE source_type = p_source_type
      AND source_id IS NOT DISTINCT FROM p_source_id
      AND reason = p_reason
    LIMIT 1;
    IF v_exist IS NOT NULL THEN
      SELECT * INTO v_row FROM public.store_credit_ledger WHERE id = v_exist;
      RETURN v_row;
    END IF;
  END IF;

  v_bal := ROUND(v_acc.balance + v_delta, 2);
  IF v_bal < 0 THEN
    RAISE EXCEPTION 'رصيد المحفظة غير كافٍ';
  END IF;

  UPDATE public.store_credit_accounts
  SET
    balance = v_bal,
    lifetime_credited = CASE WHEN v_delta > 0 THEN lifetime_credited + v_delta ELSE lifetime_credited END,
    lifetime_debited = CASE WHEN v_delta < 0 THEN lifetime_debited + (-v_delta) ELSE lifetime_debited END,
    updated_at = now()
  WHERE user_id = p_user_id;

  INSERT INTO public.store_credit_ledger (
    user_id, delta_amount, balance_after, reason, source_type, source_id, note, created_by
  ) VALUES (
    p_user_id, v_delta, v_bal, p_reason, p_source_type, p_source_id,
    NULLIF(btrim(COALESCE(p_note, '')), ''), p_created_by
  )
  RETURNING * INTO v_row;

  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.store_credit_post_ledger(uuid, numeric, text, text, uuid, text, uuid)
  FROM PUBLIC, anon, authenticated;

-- ─── 4) Customer reads ──────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.store_credit_get_summary(p_user_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := COALESCE(p_user_id, auth.uid());
  v_acc public.store_credit_accounts%ROWTYPE;
  v_settings jsonb;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;
  IF NOT public.store_credit_can_read(v_uid) THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;

  v_settings := public.store_credit_get_settings();
  SELECT * INTO v_acc FROM public.store_credit_accounts WHERE user_id = v_uid;

  RETURN jsonb_build_object(
    'user_id', v_uid,
    'balance', COALESCE(v_acc.balance, 0),
    'lifetime_credited', COALESCE(v_acc.lifetime_credited, 0),
    'lifetime_debited', COALESCE(v_acc.lifetime_debited, 0),
    'is_enabled', (v_settings->>'is_enabled')::boolean,
    'allow_checkout_use', (v_settings->>'allow_checkout_use')::boolean,
    'min_apply_amount', (v_settings->>'min_apply_amount')::numeric,
    'eligible', public.store_credit_is_eligible_user(v_uid)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.store_credit_get_summary(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.store_credit_get_summary(uuid) TO authenticated;

-- ─── 5) Checkout: apply credit to an order (server-side math) ───────────────
-- Runs after create_order_with_stock (coupon) and loyalty redeem; orders.total is already net of both.
CREATE OR REPLACE FUNCTION public.store_credit_apply_to_order(
  p_order_id uuid,
  p_amount numeric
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
  v_min numeric;
  v_balance numeric(12,2);
  v_amount numeric(12,2);
  v_row public.store_credit_ledger%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;
  IF ROUND(COALESCE(p_amount, 0), 2) <= 0 THEN
    RAISE EXCEPTION 'مبلغ الرصيد غير صالح';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.user_id IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'الطلب غير موجود';
  END IF;
  IF v_order.status::text <> 'pending' THEN
    RAISE EXCEPTION 'لا يمكن استخدام الرصيد على هذا الطلب';
  END IF;
  IF COALESCE(v_order.store_credit_applied, 0) > 0 THEN
    RETURN jsonb_build_object(
      'success', true,
      'already', true,
      'applied', v_order.store_credit_applied,
      'new_total', v_order.total
    );
  END IF;
  IF COALESCE(v_order.payment_status, 'pending'::public.payment_status) = 'paid'::public.payment_status THEN
    RAISE EXCEPTION 'الطلب مدفوع بالفعل';
  END IF;

  IF NOT public.store_credit_is_eligible_user(v_uid) THEN
    RAISE EXCEPTION 'حساب الضيف لا يملك محفظة رصيد';
  END IF;

  v_settings := public.store_credit_get_settings();
  IF NOT COALESCE((v_settings->>'is_enabled')::boolean, true)
     OR NOT COALESCE((v_settings->>'allow_checkout_use')::boolean, true) THEN
    RAISE EXCEPTION 'استخدام رصيد المحفظة غير مفعّل حالياً';
  END IF;
  v_min := GREATEST(0, COALESCE((v_settings->>'min_apply_amount')::numeric, 1));

  SELECT COALESCE(balance, 0) INTO v_balance FROM public.store_credit_accounts WHERE user_id = v_uid;
  v_balance := COALESCE(v_balance, 0);
  IF v_balance <= 0 THEN
    RAISE EXCEPTION 'لا يوجد رصيد في المحفظة';
  END IF;

  -- Server decides the amount: never more than the balance, never more than what is still payable.
  v_amount := ROUND(LEAST(ROUND(p_amount, 2), v_balance, GREATEST(0, COALESCE(v_order.total, 0))), 2);
  IF v_amount <= 0 THEN
    RAISE EXCEPTION 'لا يمكن تطبيق الرصيد على هذا الطلب';
  END IF;
  IF v_amount < v_min AND v_amount < v_balance THEN
    RAISE EXCEPTION 'أقل مبلغ لاستخدام الرصيد % ر.س', v_min;
  END IF;

  v_row := public.store_credit_post_ledger(
    v_uid,
    -v_amount,
    'checkout_apply',
    'order',
    p_order_id,
    NULL,
    v_uid
  );

  UPDATE public.orders
  SET
    store_credit_applied = v_amount,
    total = ROUND(GREATEST(0, total - v_amount), 2),
    updated_at = now()
  WHERE id = p_order_id
  RETURNING * INTO v_order;

  -- Fully covered online order: nothing left for the gateway, so settle it as paid-by-credit.
  IF COALESCE(v_order.total, 0) <= 0 AND COALESCE(v_order.payment_method, 'cash') <> 'cash' THEN
    INSERT INTO public.payments (order_id, user_id, amount, currency, method, status, source)
    VALUES (
      p_order_id, v_uid, v_amount, 'SAR', 'store_credit', 'paid'::public.payment_status,
      jsonb_build_object('type', 'store_credit', 'ledger_id', v_row.id)
    );

    UPDATE public.orders
    SET payment_status = 'paid'::public.payment_status, updated_at = now()
    WHERE id = p_order_id
    RETURNING * INTO v_order;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'applied', v_amount,
    'new_total', v_order.total,
    'fully_paid', COALESCE(v_order.total, 0) <= 0,
    'payment_status', v_order.payment_status,
    'balance_after', v_row.balance_after,
    'ledger_id', v_row.id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.store_credit_apply_to_order(uuid, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.store_credit_apply_to_order(uuid, numeric) TO authenticated;

-- ─── 6) Returns: customer picks the refund destination ──────────────────────
CREATE OR REPLACE FUNCTION public.store_credit_choose_return_destination(
  p_return_id uuid,
  p_destination text,
  p_accept boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_ret public.order_returns%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_dest text := lower(btrim(COALESCE(p_destination, '')));
  v_is_owner boolean;
  v_settings jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;
  IF v_dest NOT IN ('original', 'store_credit') THEN
    RAISE EXCEPTION 'وجهة الاسترداد غير صالحة';
  END IF;

  SELECT * INTO v_ret FROM public.order_returns WHERE id = p_return_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'طلب الإرجاع غير موجود';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_ret.order_id;
  v_is_owner := v_order.user_id IS NOT DISTINCT FROM v_uid;

  IF NOT v_is_owner AND NOT public.store_credit_is_manager() THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;
  -- Staff may only reset a choice back to the original instrument; credit needs customer consent.
  IF NOT v_is_owner AND v_dest = 'store_credit' THEN
    RAISE EXCEPTION 'لا يمكن تحويل الاسترداد إلى رصيد بدون موافقة العميل';
  END IF;
  IF v_ret.status IN ('refunded', 'cancelled') THEN
    RAISE EXCEPTION 'تم إغلاق طلب الإرجاع';
  END IF;

  IF v_dest = 'store_credit' THEN
    IF p_accept IS NOT TRUE THEN
      RAISE EXCEPTION 'يلزم تأكيد موافقتك على استلام المبلغ كرصيد في المحفظة';
    END IF;
    IF NOT public.store_credit_is_eligible_user(v_order.user_id) THEN
      RAISE EXCEPTION 'حساب الضيف لا يملك محفظة رصيد';
    END IF;
    v_settings := public.store_credit_get_settings();
    IF NOT COALESCE((v_settings->>'is_enabled')::boolean, true) THEN
      RAISE EXCEPTION 'محفظة الرصيد غير مفعّلة حالياً';
    END IF;
  END IF;

  UPDATE public.order_returns
  SET
    refund_destination = v_dest,
    refund_destination_chosen_at = now(),
    store_credit_consent_at = CASE WHEN v_dest = 'store_credit' THEN now() ELSE NULL END,
    updated_at = now()
  WHERE id = p_return_id
  RETURNING * INTO v_ret;

  RETURN jsonb_build_object(
    'success', true,
    'id', v_ret.id,
    'refund_destination', v_ret.refund_destination,
    'consent_at', v_ret.store_credit_consent_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.store_credit_choose_return_destination(uuid, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.store_credit_choose_return_destination(uuid, text, boolean) TO authenticated;

-- Settlement entry point used by the finalize-order-return edge function.
--   * refund destination = store_credit → the whole refund lands in the wallet, nothing left to refund.
--   * refund destination = original     → cash/card part goes back to the gateway (remaining),
--                                         and only the part that was funded by store credit
--                                         (refund above orders.total) returns to the wallet.
CREATE OR REPLACE FUNCTION public.store_credit_settle_return(p_return_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ret public.order_returns%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_refund numeric(12,2);
  v_charged numeric(12,2);
  v_cash_part numeric(12,2);
  v_credit_part numeric(12,2);
  v_to_wallet numeric(12,2) := 0;
  v_row public.store_credit_ledger%ROWTYPE;
BEGIN
  IF NOT (
    COALESCE(public.store_credit_is_manager(), false)
    OR auth.uid() IS NULL -- service_role / trusted server context
  ) THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;

  SELECT * INTO v_ret FROM public.order_returns WHERE id = p_return_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'طلب الإرجاع غير موجود';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_ret.order_id FOR UPDATE;
  IF NOT FOUND OR v_order.user_id IS NULL THEN
    RAISE EXCEPTION 'الطلب غير موجود';
  END IF;

  v_refund := ROUND(GREATEST(0, COALESCE(v_ret.refund_amount, 0)), 2);
  v_charged := ROUND(GREATEST(0, COALESCE(v_order.total, 0)), 2);
  v_cash_part := LEAST(v_refund, v_charged);
  v_credit_part := ROUND(GREATEST(0, v_refund - v_cash_part), 2);

  IF v_ret.status = 'refunded' THEN
    RETURN jsonb_build_object(
      'success', true,
      'already', true,
      'credited', COALESCE(v_ret.store_credit_amount, 0),
      'remaining', 0,
      'done', true
    );
  END IF;

  IF v_ret.refund_destination = 'store_credit' THEN
    IF v_ret.store_credit_consent_at IS NULL THEN
      RAISE EXCEPTION 'لا توجد موافقة عميل على الاسترداد كرصيد';
    END IF;
    v_to_wallet := v_refund;
  ELSE
    v_to_wallet := v_credit_part;
  END IF;

  IF v_to_wallet > 0 THEN
    IF NOT public.store_credit_is_eligible_user(v_order.user_id) THEN
      RAISE EXCEPTION 'حساب الضيف لا يملك محفظة رصيد';
    END IF;

    v_row := public.store_credit_post_ledger(
      v_order.user_id,
      v_to_wallet,
      'return_refund',
      'order_return',
      p_return_id,
      format('إرجاع طلب #%s', COALESCE(v_order.order_number::text, '—')),
      NULL
    );

    UPDATE public.order_returns
    SET store_credit_amount = v_to_wallet, updated_at = now()
    WHERE id = p_return_id
    RETURNING * INTO v_ret;
  END IF;

  -- Nothing left for the gateway / cash desk → close the return here.
  IF ROUND(v_refund - v_to_wallet, 2) <= 0 THEN
    PERFORM public.mark_order_return_refunded(p_return_id, true, NULL);
    RETURN jsonb_build_object(
      'success', true,
      'credited', v_to_wallet,
      'remaining', 0,
      'done', true,
      'balance_after', COALESCE(v_row.balance_after, NULL)
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'credited', v_to_wallet,
    'remaining', ROUND(v_refund - v_to_wallet, 2),
    'done', false,
    'balance_after', COALESCE(v_row.balance_after, NULL)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.store_credit_settle_return(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.store_credit_settle_return(uuid) TO authenticated, service_role;

-- ─── 7) Admin adjust ────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.store_credit_admin_adjust(
  p_user_id uuid,
  p_delta numeric,
  p_memo text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_row public.store_credit_ledger%ROWTYPE;
  v_reason text;
  v_source uuid := gen_random_uuid();
BEGIN
  IF v_uid IS NULL OR NOT public.store_credit_is_manager() THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;
  IF p_user_id IS NULL OR ROUND(COALESCE(p_delta, 0), 2) = 0 THEN
    RAISE EXCEPTION 'تعديل الرصيد غير صالح';
  END IF;
  IF NOT public.store_credit_is_eligible_user(p_user_id) THEN
    RAISE EXCEPTION 'لا يمكن تعديل رصيد حساب ضيف';
  END IF;

  v_reason := CASE WHEN p_delta > 0 THEN 'admin_credit' ELSE 'admin_debit' END;

  v_row := public.store_credit_post_ledger(
    p_user_id,
    ROUND(p_delta, 2),
    v_reason,
    'admin_adjust',
    v_source,
    p_memo,
    v_uid
  );

  RETURN jsonb_build_object(
    'success', true,
    'delta', ROUND(p_delta, 2),
    'balance_after', v_row.balance_after,
    'ledger_id', v_row.id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.store_credit_admin_adjust(uuid, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.store_credit_admin_adjust(uuid, numeric, text) TO authenticated;

-- ─── 8) Give the credit back when a credit-funded order is cancelled ────────
CREATE OR REPLACE FUNCTION public.store_credit_reverse_order_apply(p_order_id uuid)
RETURNS public.store_credit_ledger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_amount numeric(12,2);
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id;
  IF NOT FOUND OR v_order.user_id IS NULL THEN
    RETURN NULL;
  END IF;

  v_amount := ROUND(COALESCE(v_order.store_credit_applied, 0), 2);
  IF v_amount <= 0 THEN
    RETURN NULL;
  END IF;

  -- The credit was debited at checkout …
  IF NOT EXISTS (
    SELECT 1 FROM public.store_credit_ledger
    WHERE source_type = 'order' AND source_id = p_order_id AND reason = 'checkout_apply'
  ) THEN
    RETURN NULL;
  END IF;

  -- … and a settled return for the same order already handed it back.
  IF EXISTS (
    SELECT 1
    FROM public.store_credit_ledger l
    JOIN public.order_returns r ON r.id = l.source_id
    WHERE l.source_type = 'order_return'
      AND r.order_id = p_order_id
  ) THEN
    RETURN NULL;
  END IF;

  RETURN public.store_credit_post_ledger(
    v_order.user_id,
    v_amount,
    'reverse_checkout_apply',
    'order',
    p_order_id,
    'إلغاء طلب استُخدم فيه رصيد المحفظة',
    NULL
  );
EXCEPTION
  WHEN OTHERS THEN
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.store_credit_reverse_order_apply(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.store_credit_trg_order_reverse()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.status = 'cancelled' AND OLD.status IS DISTINCT FROM 'cancelled' THEN
    PERFORM public.store_credit_reverse_order_apply(NEW.id);
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.store_credit_trg_order_reverse() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS store_credit_order_reverse_upd ON public.orders;
CREATE TRIGGER store_credit_order_reverse_upd
  AFTER UPDATE OF status ON public.orders
  FOR EACH ROW
  WHEN (NEW.status = 'cancelled' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.store_credit_trg_order_reverse();

-- ─── 9) approve_order_return: refundable cap includes the store-credit part ──
-- Kept in sync with 20260907200010; only the cap / refund_mode lines changed.
CREATE OR REPLACE FUNCTION public.approve_order_return(
  p_complaint_id uuid DEFAULT NULL,
  p_order_id uuid DEFAULT NULL,
  p_refund_amount numeric DEFAULT NULL,
  p_admin_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_complaint public.complaints%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_amount numeric;
  v_refundable numeric;
  v_row public.order_returns%ROWTYPE;
  v_note text := nullif(trim(coalesce(p_admin_note, '')), '');
BEGIN
  IF v_uid IS NULL
     OR (
       NOT public.has_role(v_uid, 'site_admin'::app_role)
       AND NOT public.has_role(v_uid, 'store_admin'::app_role)
       AND NOT public.has_role(v_uid, 'support'::app_role)
     ) THEN
    RAISE EXCEPTION 'صلاحيات غير كافية';
  END IF;

  IF p_complaint_id IS NOT NULL THEN
    SELECT * INTO v_complaint FROM public.complaints WHERE id = p_complaint_id;
    IF v_complaint.id IS NULL THEN RAISE EXCEPTION 'الشكوى غير موجودة'; END IF;
    IF v_complaint.order_id IS NULL THEN RAISE EXCEPTION 'الشكوى غير مربوطة بطلب'; END IF;
    p_order_id := v_complaint.order_id;
  END IF;

  IF p_order_id IS NULL THEN RAISE EXCEPTION 'order_id مطلوب'; END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id;
  IF v_order.id IS NULL THEN RAISE EXCEPTION 'الطلب غير موجود'; END IF;

  IF EXISTS (
    SELECT 1 FROM public.order_returns r
    WHERE r.order_id = v_order.id
      AND r.status IN ('awaiting_pickup', 'assigned', 'picked_up')
  ) THEN
    RAISE EXCEPTION 'يوجد طلب إرجاع نشط لهذا الطلب مسبقاً';
  END IF;

  -- What the customer actually paid = gateway/cash part + store credit part.
  v_refundable := ROUND(
    GREATEST(0, COALESCE(v_order.total, 0)) + GREATEST(0, COALESCE(v_order.store_credit_applied, 0)),
    2
  );

  v_amount := COALESCE(p_refund_amount, v_refundable);
  IF v_amount IS NULL OR v_amount <= 0 OR v_amount > v_refundable THEN
    RAISE EXCEPTION 'مبلغ الاسترداد غير صالح';
  END IF;

  INSERT INTO public.order_returns (
    order_id, complaint_id, branch_id, status, refund_amount, refund_mode,
    approved_by, approved_at, admin_note, customer_note
  ) VALUES (
    v_order.id,
    v_complaint.id,
    COALESCE(v_complaint.branch_id, v_order.branch_id),
    'awaiting_pickup',
    v_amount,
    CASE
      WHEN COALESCE(v_order.total, 0) <= 0 THEN 'manual'
      WHEN v_order.payment_method = 'cash' THEN 'cash_adjust'
      ELSE 'auto'
    END,
    v_uid,
    now(),
    v_note,
    CASE WHEN v_complaint.id IS NOT NULL THEN v_complaint.message ELSE NULL END
  )
  RETURNING * INTO v_row;

  IF v_complaint.id IS NOT NULL THEN
    UPDATE public.complaints
    SET
      status = 'in_progress',
      type = 'return'::public.complaint_type,
      admin_reply = COALESCE(
        v_note,
        'تمت الموافقة على الإرجاع — بانتظار استلام المندوب للمنتجات من العميل ثم الاسترداد'
      ),
      replied_at = now()
    WHERE id = v_complaint.id;
  END IF;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'status', v_row.status,
    'order_id', v_row.order_id,
    'refund_amount', v_row.refund_amount,
    'refund_destination', v_row.refund_destination
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.approve_order_return(uuid, uuid, numeric, text) TO authenticated;

-- ─── 10) Staff nav → role sync knows the new financial page ─────────────────
-- Kept in sync with 20261029140000; only '/admin/store-credit' was added.
CREATE OR REPLACE FUNCTION public.sync_staff_roles_from_nav(p_user_id uuid, p_nav_paths text[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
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
      '/admin/announcements', '/admin/settings', '/admin/home'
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
$$;

NOTIFY pgrst, 'reload schema';
