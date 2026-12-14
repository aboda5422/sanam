-- Store-notes batch: storage upload for panel staff, preparer email domain, stock restore parity, chat column

-- 1) Allow inventory / support panel roles to upload product images (not only store/site admin)
DROP POLICY IF EXISTS "Admins can upload images" ON storage.objects;
CREATE POLICY "Admins can upload images"
ON storage.objects FOR INSERT
WITH CHECK (
  bucket_id = 'images'
  AND (
    public.has_role(auth.uid(), 'store_admin'::public.app_role)
    OR public.has_role(auth.uid(), 'site_admin'::public.app_role)
    OR public.has_role(auth.uid(), 'inventory'::public.app_role)
    OR public.has_role(auth.uid(), 'support'::public.app_role)
  )
);

DROP POLICY IF EXISTS "Admins can update images" ON storage.objects;
CREATE POLICY "Admins can update images"
ON storage.objects FOR UPDATE
USING (
  bucket_id = 'images'
  AND (
    public.has_role(auth.uid(), 'store_admin'::public.app_role)
    OR public.has_role(auth.uid(), 'site_admin'::public.app_role)
    OR public.has_role(auth.uid(), 'inventory'::public.app_role)
    OR public.has_role(auth.uid(), 'support'::public.app_role)
  )
);

DROP POLICY IF EXISTS "Admins can delete images" ON storage.objects;
CREATE POLICY "Admins can delete images"
ON storage.objects FOR DELETE
USING (
  bucket_id = 'images'
  AND (
    public.has_role(auth.uid(), 'store_admin'::public.app_role)
    OR public.has_role(auth.uid(), 'site_admin'::public.app_role)
    OR public.has_role(auth.uid(), 'inventory'::public.app_role)
    OR public.has_role(auth.uid(), 'support'::public.app_role)
  )
);

-- 2) Ensure order_messages.image_urls exists (idempotent; chat insert depends on it)
ALTER TABLE public.order_messages
  ADD COLUMN IF NOT EXISTS image_urls text[] NOT NULL DEFAULT '{}';

-- 3) Fix preparer synthetic email domain to @staff.sanam (keep arg order from 20260926039800)
CREATE OR REPLACE FUNCTION public.create_order_preparer(
  p_full_name text,
  p_username text,
  p_password text,
  p_branch_id uuid,
  p_phone text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_name text := trim(p_full_name);
  v_username text := lower(trim(p_username));
  v_email text;
  v_user_id uuid := gen_random_uuid();
  v_phone text := nullif(trim(coalesce(p_phone, '')), '');
BEGIN
  IF auth.uid() IS NULL
     OR (
       NOT public.has_role(auth.uid(), 'site_admin'::app_role)
       AND NOT public.has_role(auth.uid(), 'store_admin'::app_role)
     ) THEN
    RAISE EXCEPTION 'صلاحيات غير كافية';
  END IF;

  IF v_name IS NULL OR v_name = '' THEN RAISE EXCEPTION 'الاسم مطلوب'; END IF;
  IF v_username IS NULL OR v_username = '' THEN RAISE EXCEPTION 'اسم المستخدم مطلوب'; END IF;
  IF p_password IS NULL OR char_length(p_password) < 6 THEN
    RAISE EXCEPTION 'كلمة المرور قصيرة';
  END IF;
  IF p_branch_id IS NULL THEN RAISE EXCEPTION 'الفرع مطلوب'; END IF;

  IF position('@' in v_username) > 0 THEN
    v_email := replace(v_username, '@staff.tomo', '@staff.sanam');
  ELSE
    v_email := v_username || '@staff.sanam';
  END IF;

  IF EXISTS (SELECT 1 FROM auth.users WHERE lower(email) = v_email) THEN
    RAISE EXCEPTION 'اسم المستخدم مستخدم مسبقاً';
  END IF;

  INSERT INTO auth.users (
    instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
    raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
    confirmation_token, recovery_token, email_change_token_new, email_change,
    is_sso_user, is_anonymous
  ) VALUES (
    '00000000-0000-0000-0000-000000000000',
    v_user_id, 'authenticated', 'authenticated', v_email,
    extensions.crypt(p_password, extensions.gen_salt('bf')),
    now(),
    jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email')),
    jsonb_build_object('full_name', v_name, 'username', v_username),
    now(), now(), '', '', '', '', false, false
  );

  INSERT INTO auth.identities (
    provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at
  ) VALUES (
    v_user_id::text, v_user_id,
    jsonb_build_object('sub', v_user_id::text, 'email', v_email, 'email_verified', true),
    'email', now(), now(), now()
  );

  INSERT INTO public.user_roles (user_id, role)
  VALUES (v_user_id, 'order_preparer'::app_role)
  ON CONFLICT (user_id, role) DO NOTHING;

  UPDATE public.profiles
  SET full_name = v_name, phone = v_phone
  WHERE user_id = v_user_id;

  INSERT INTO public.admin_branch_access (user_id, branch_id)
  VALUES (v_user_id, p_branch_id)
  ON CONFLICT (user_id, branch_id) DO NOTHING;

  INSERT INTO public.order_preparers (user_id, full_name, phone, branch_id, scope, status)
  VALUES (v_user_id, v_name, v_phone, p_branch_id, 'individual', 'active')
  ON CONFLICT (user_id) DO UPDATE
  SET full_name = EXCLUDED.full_name,
      phone = EXCLUDED.phone,
      branch_id = EXCLUDED.branch_id,
      status = 'active',
      updated_at = now();

  RETURN jsonb_build_object('user_id', v_user_id, 'email', v_email, 'success', true);
END;
$$;

GRANT EXECUTE ON FUNCTION public.create_order_preparer(text, text, text, uuid, text) TO authenticated;

-- 4) restore_order_stock must also credit product_branch (create_order_with_stock deducts both)
CREATE OR REPLACE FUNCTION public.restore_order_stock(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_item record;
  v_units integer;
  v_canonical uuid;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;

  IF v_order.stock_restored THEN
    RETURN jsonb_build_object('success', true, 'already', true);
  END IF;

  IF v_order.status IN (
    'preparing'::public.order_status,
    'ready'::public.order_status,
    'assigned'::public.order_status,
    'on_the_way'::public.order_status,
    'delivered'::public.order_status
  ) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_restorable');
  END IF;

  PERFORM set_config('app.catalog_sync', '1', true);

  FOR v_item IN
    SELECT product_id, quantity, stock_units
    FROM public.order_items
    WHERE order_id = p_order_id AND product_id IS NOT NULL
  LOOP
    v_units := COALESCE(v_item.stock_units, v_item.quantity, 0);
    IF v_units <= 0 THEN
      CONTINUE;
    END IF;

    UPDATE public.products
    SET stock_quantity = stock_quantity + v_units
    WHERE id = v_item.product_id;

    SELECT COALESCE(
      (
        SELECT pb.product_id
        FROM public.product_branch pb
        WHERE pb.branch_id = v_order.branch_id
          AND (pb.legacy_product_id = v_item.product_id OR pb.product_id = v_item.product_id)
        ORDER BY CASE WHEN pb.legacy_product_id = v_item.product_id THEN 0 ELSE 1 END
        LIMIT 1
      ),
      (
        SELECT map.canonical_product_id
        FROM public.product_id_map map
        WHERE map.legacy_product_id = v_item.product_id
        LIMIT 1
      ),
      v_item.product_id
    )
    INTO v_canonical;

    IF v_canonical IS NOT NULL AND v_order.branch_id IS NOT NULL THEN
      UPDATE public.product_branch
      SET stock_quantity = stock_quantity + v_units
      WHERE product_id = v_canonical
        AND branch_id = v_order.branch_id;
    END IF;
  END LOOP;

  UPDATE public.orders
  SET
    stock_restored = true,
    status = CASE
      WHEN status = 'pending'::public.order_status THEN 'cancelled'::public.order_status
      ELSE status
    END
  WHERE id = p_order_id;

  RETURN jsonb_build_object('success', true, 'restored', true);
END;
$$;

GRANT EXECUTE ON FUNCTION public.restore_order_stock(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.restore_order_stock(uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
