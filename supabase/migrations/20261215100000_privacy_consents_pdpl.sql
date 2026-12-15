-- PDPL: privacy consents, preferences, customer gate, and self-service RPCs for Sanam.

CREATE TABLE IF NOT EXISTS public.privacy_consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  policy_version text NOT NULL,
  channel text NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT privacy_consents_channel_chk CHECK (
    channel IN ('customer_signup', 'oauth_signup', 'policy_notice')
  )
);

CREATE INDEX IF NOT EXISTS privacy_consents_user_idx
  ON public.privacy_consents (user_id, accepted_at DESC);

CREATE TABLE IF NOT EXISTS public.privacy_preferences (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  marketing_opt_in boolean NOT NULL DEFAULT false,
  marketing_opt_in_at timestamptz,
  notice_version text,
  notice_seen_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.privacy_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_preferences ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "privacy_consents_select_own" ON public.privacy_consents;
CREATE POLICY "privacy_consents_select_own"
  ON public.privacy_consents
  FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "privacy_preferences_select_own" ON public.privacy_preferences;
CREATE POLICY "privacy_preferences_select_own"
  ON public.privacy_preferences
  FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()));

REVOKE ALL ON public.privacy_consents FROM anon, authenticated;
REVOKE ALL ON public.privacy_preferences FROM anon, authenticated;
GRANT SELECT ON public.privacy_consents TO authenticated;
GRANT SELECT ON public.privacy_preferences TO authenticated;

CREATE OR REPLACE FUNCTION public.record_privacy_consent(p_channel text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_channel text := lower(btrim(coalesce(p_channel, '')));
  v_version text := '2026-12-15';
  v_now timestamptz := now();
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;
  IF v_channel NOT IN ('customer_signup', 'oauth_signup', 'policy_notice') THEN
    RAISE EXCEPTION 'قناة موافقة غير صالحة';
  END IF;

  INSERT INTO public.privacy_consents (user_id, policy_version, channel)
  VALUES (v_uid, v_version, v_channel);

  INSERT INTO public.privacy_preferences (user_id, notice_version, notice_seen_at, updated_at)
  VALUES (v_uid, v_version, v_now, v_now)
  ON CONFLICT (user_id) DO UPDATE
    SET notice_version = EXCLUDED.notice_version,
        notice_seen_at = EXCLUDED.notice_seen_at,
        updated_at = EXCLUDED.updated_at;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_my_privacy_state()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_row public.privacy_preferences%ROWTYPE;
  v_version text := '2026-12-15';
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object(
      'available', false,
      'marketingOptIn', null,
      'marketingDecided', false,
      'noticeSeen', false,
      'policyVersion', v_version
    );
  END IF;

  SELECT * INTO v_row FROM public.privacy_preferences WHERE user_id = v_uid;
  RETURN jsonb_build_object(
    'available', true,
    'marketingOptIn', CASE WHEN FOUND THEN v_row.marketing_opt_in ELSE null END,
    'marketingDecided', FOUND AND v_row.marketing_opt_in_at IS NOT NULL,
    'noticeSeen', FOUND AND v_row.notice_version = v_version,
    'policyVersion', v_version
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.set_my_marketing_consent(p_granted boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_now timestamptz := now();
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;

  INSERT INTO public.privacy_preferences (user_id, marketing_opt_in, marketing_opt_in_at, updated_at)
  VALUES (v_uid, coalesce(p_granted, false), v_now, v_now)
  ON CONFLICT (user_id) DO UPDATE
    SET marketing_opt_in = EXCLUDED.marketing_opt_in,
        marketing_opt_in_at = EXCLUDED.marketing_opt_in_at,
        updated_at = EXCLUDED.updated_at;

  RETURN jsonb_build_object('ok', true, 'granted', coalesce(p_granted, false));
END;
$$;

CREATE OR REPLACE FUNCTION public.get_customer_privacy_gate()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_has_active boolean := false;
  v_fallback text := '2026-12-15';
  v_notice text;
  v_consent_ok boolean := false;
  v_accepted boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object(
      'needs_acceptance', false,
      'has_active_order', false,
      'title', null,
      'body_text', null,
      'published_at', null,
      'policy_version', v_fallback
    );
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.orders o
    WHERE o.user_id = v_uid
      AND o.status IS DISTINCT FROM 'delivered'::public.order_status
      AND o.status IS DISTINCT FROM 'cancelled'::public.order_status
  ) INTO v_has_active;

  SELECT p.notice_version INTO v_notice
  FROM public.privacy_preferences p
  WHERE p.user_id = v_uid;

  SELECT EXISTS (
    SELECT 1
    FROM public.privacy_consents c
    WHERE c.user_id = v_uid
      AND c.policy_version = v_fallback
  ) INTO v_consent_ok;

  v_accepted := (v_notice = v_fallback) OR v_consent_ok;

  RETURN jsonb_build_object(
    'needs_acceptance', NOT v_accepted,
    'has_active_order', v_has_active,
    'title', 'سياسة الخصوصية',
    'body_text', null,
    'published_at', null,
    'policy_version', v_fallback
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.accept_customer_privacy_update(
  p_scrolled_to_end boolean DEFAULT true,
  p_user_agent text DEFAULT NULL,
  p_app_version text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_policy_version text := '2026-12-15';
  v_now timestamptz := now();
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;
  IF COALESCE(p_scrolled_to_end, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'يجب قراءة السياسة كاملة حتى نهايتها قبل الموافقة';
  END IF;

  INSERT INTO public.privacy_preferences (user_id, notice_version, notice_seen_at, updated_at)
  VALUES (v_uid, v_policy_version, v_now, v_now)
  ON CONFLICT (user_id) DO UPDATE
    SET notice_version = EXCLUDED.notice_version,
        notice_seen_at = EXCLUDED.notice_seen_at,
        updated_at = EXCLUDED.updated_at;

  IF NOT EXISTS (
    SELECT 1 FROM public.privacy_consents
    WHERE user_id = v_uid
      AND policy_version = v_policy_version
      AND channel = 'policy_notice'
  ) THEN
    INSERT INTO public.privacy_consents (user_id, policy_version, channel)
    VALUES (v_uid, v_policy_version, 'policy_notice');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'policy_version', v_policy_version,
    'accepted_at', v_now,
    'user_agent', NULLIF(left(trim(COALESCE(p_user_agent, '')), 500), ''),
    'app_version', NULLIF(left(trim(COALESCE(p_app_version, '')), 64), '')
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.acknowledge_privacy_notice()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Soft dismiss is not enough under PDPL; require explicit Accept via the gate.
  RETURN jsonb_build_object('ok', false, 'requires_explicit_accept', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.export_my_personal_data()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_profile jsonb;
  v_addresses jsonb;
  v_orders jsonb;
  v_complaints jsonb;
  v_consents jsonb;
  v_prefs jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;

  SELECT to_jsonb(p) INTO v_profile
  FROM (
    SELECT
      user_id, full_name, phone, contact_email, city, address,
      id_number, is_guest, guest_number, status, avatar_url,
      discount_percent, created_at, updated_at
    FROM public.profiles
    WHERE user_id = v_uid
  ) p;

  SELECT coalesce(jsonb_agg(to_jsonb(a)), '[]'::jsonb) INTO v_addresses
  FROM (
    SELECT id, label, address, lat, lng, national_address, is_default, created_at, updated_at
    FROM public.user_addresses
    WHERE user_id = v_uid
    ORDER BY created_at DESC
    LIMIT 500
  ) a;

  SELECT coalesce(jsonb_agg(to_jsonb(o)), '[]'::jsonb) INTO v_orders
  FROM (
    SELECT
      id, order_number, status, payment_method, payment_status,
      subtotal, delivery_fee, discount_amount, total,
      customer_name, customer_phone, delivery_address,
      notes, branch_id, created_at, delivered_at
    FROM public.orders
    WHERE user_id = v_uid
    ORDER BY created_at DESC
    LIMIT 500
  ) o;

  SELECT coalesce(jsonb_agg(to_jsonb(c)), '[]'::jsonb) INTO v_complaints
  FROM (
    SELECT id, type, message, status, order_id, branch_id, created_at, replied_at
    FROM public.complaints
    WHERE user_id = v_uid
    ORDER BY created_at DESC
    LIMIT 200
  ) c;

  SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) INTO v_consents
  FROM (
    SELECT policy_version, channel, accepted_at
    FROM public.privacy_consents
    WHERE user_id = v_uid
    ORDER BY accepted_at DESC
    LIMIT 100
  ) x;

  SELECT coalesce(to_jsonb(pr), '{}'::jsonb) INTO v_prefs
  FROM (
    SELECT marketing_opt_in, marketing_opt_in_at, notice_version, notice_seen_at, updated_at
    FROM public.privacy_preferences
    WHERE user_id = v_uid
  ) pr;

  RETURN jsonb_build_object(
    'exported_at', now(),
    'policy_version', '2026-12-15',
    'note', 'نسخة بيانات الحساب. لا تتضمن كلمات المرور ولا بيانات مستخدم آخر.',
    'profile', v_profile,
    'addresses', coalesce(v_addresses, '[]'::jsonb),
    'orders', coalesce(v_orders, '[]'::jsonb),
    'complaints', coalesce(v_complaints, '[]'::jsonb),
    'privacy_consents', coalesce(v_consents, '[]'::jsonb),
    'privacy_preferences', coalesce(v_prefs, '{}'::jsonb)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_privacy_consent(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_my_privacy_state() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.set_my_marketing_consent(boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_customer_privacy_gate() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.accept_customer_privacy_update(boolean, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.acknowledge_privacy_notice() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.export_my_personal_data() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.record_privacy_consent(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_my_privacy_state() TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_my_marketing_consent(boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_customer_privacy_gate() TO authenticated;
GRANT EXECUTE ON FUNCTION public.accept_customer_privacy_update(boolean, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.acknowledge_privacy_notice() TO authenticated;
GRANT EXECUTE ON FUNCTION public.export_my_personal_data() TO authenticated;

COMMENT ON FUNCTION public.get_customer_privacy_gate() IS
  'Customer PDPL gate: needs explicit Accept for current privacy policy version; defer while active order.';
COMMENT ON FUNCTION public.accept_customer_privacy_update(boolean, text, text) IS
  'Records explicit customer privacy Accept (privacy_preferences + privacy_consents).';
