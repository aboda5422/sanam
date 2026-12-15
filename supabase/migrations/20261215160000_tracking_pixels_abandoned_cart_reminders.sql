-- Marketing measurement + abandoned-cart recovery, PDPL-safe.
--
--  1) store_settings.tracking_pixels — Meta / TikTok / Snapchat / GA ids managed from the panel.
--     The storefront only injects them when the visitor granted marketing consent
--     (privacy_preferences.marketing_opt_in / localStorage sanam:marketing-opt-in).
--  2) Abandoned-cart reminders — a promotional nudge, so it is restricted to customers who
--     explicitly opted into marketing, have a reachable email, and are not suppressed.
--     Delivery reuses the existing pgmq pipeline (enqueue_email → process-email-queue),
--     so no new edge function is required.

-- ─── 1) Tracking pixel settings ─────────────────────────────────────────────
INSERT INTO public.store_settings (key, value, updated_at)
VALUES (
  'tracking_pixels',
  jsonb_build_object(
    'is_enabled', true,
    'meta_pixel_id', '',
    'tiktok_pixel_id', '',
    'snapchat_pixel_id', '',
    -- keep the id the storefront used to hardcode so measurement is not lost
    'ga_measurement_id', 'G-422LMMDEL2'
  ),
  now()
)
ON CONFLICT (key) DO NOTHING;

-- ─── 2) Abandoned cart reminder settings ────────────────────────────────────
INSERT INTO public.store_settings (key, value, updated_at)
VALUES (
  'abandoned_cart_reminders',
  jsonb_build_object(
    'is_enabled', false,
    'delay_minutes', 90,
    'window_hours', 48,
    'max_per_run', 25,
    'min_cart_total', 0,
    'cooldown_days', 7
  ),
  now()
)
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION public.abandoned_cart_settings()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v jsonb;
BEGIN
  SELECT value INTO v FROM public.store_settings WHERE key = 'abandoned_cart_reminders';
  v := COALESCE(v, '{}'::jsonb);
  RETURN jsonb_build_object(
    'is_enabled', COALESCE((v->>'is_enabled')::boolean, false),
    'delay_minutes', GREATEST(5, COALESCE((v->>'delay_minutes')::integer, 90)),
    'window_hours', GREATEST(1, COALESCE((v->>'window_hours')::integer, 48)),
    'max_per_run', GREATEST(1, COALESCE((v->>'max_per_run')::integer, 25)),
    'min_cart_total', GREATEST(0, COALESCE((v->>'min_cart_total')::numeric, 0)),
    'cooldown_days', GREATEST(0, COALESCE((v->>'cooldown_days')::integer, 7))
  );
END;
$$;

REVOKE ALL ON FUNCTION public.abandoned_cart_settings() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.abandoned_cart_settings() TO authenticated, service_role;

-- ─── 3) Reminder log ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.abandoned_cart_reminders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cart_id uuid NOT NULL REFERENCES public.abandoned_carts(id) ON DELETE CASCADE,
  user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  recipient_email text NOT NULL,
  channel text NOT NULL DEFAULT 'email' CHECK (channel IN ('email', 'push')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'skipped', 'failed')),
  message_id uuid NULL,
  cart_total numeric(12,2) NOT NULL DEFAULT 0,
  items_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One nudge per cart, ever.
CREATE UNIQUE INDEX IF NOT EXISTS abandoned_cart_reminders_cart_uidx
  ON public.abandoned_cart_reminders (cart_id);
CREATE INDEX IF NOT EXISTS idx_abandoned_cart_reminders_user_created
  ON public.abandoned_cart_reminders (user_id, created_at DESC);

ALTER TABLE public.abandoned_cart_reminders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.abandoned_cart_reminders FROM anon, authenticated;
GRANT SELECT ON public.abandoned_cart_reminders TO authenticated;

DROP POLICY IF EXISTS "Panel reads abandoned cart reminders" ON public.abandoned_cart_reminders;
CREATE POLICY "Panel reads abandoned cart reminders" ON public.abandoned_cart_reminders
  FOR SELECT TO authenticated
  USING (
    public.is_super_admin(auth.uid())
    OR COALESCE(public.is_panel_user(), false)
  );

CREATE INDEX IF NOT EXISTS idx_abandoned_carts_pending
  ON public.abandoned_carts (updated_at DESC)
  WHERE converted = false;

-- ─── 4) Eligible carts (marketing consent + reachable email + cooldown) ─────
CREATE OR REPLACE FUNCTION public.abandoned_cart_reminder_candidates(p_limit integer DEFAULT NULL)
RETURNS TABLE (
  cart_id uuid,
  user_id uuid,
  recipient_email text,
  full_name text,
  items_count integer,
  cart_total numeric,
  updated_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v jsonb := public.abandoned_cart_settings();
  v_limit integer;
BEGIN
  IF auth.uid() IS NOT NULL
     AND NOT (public.is_super_admin(auth.uid()) OR COALESCE(public.is_panel_user(), false)) THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;

  v_limit := GREATEST(1, COALESCE(p_limit, (v->>'max_per_run')::integer));

  RETURN QUERY
  SELECT
    c.id,
    c.user_id,
    lower(btrim(COALESCE(NULLIF(p.contact_email, ''), u.email))) AS recipient_email,
    p.full_name,
    c.items_count,
    ROUND(COALESCE(c.total, 0), 2) AS cart_total,
    c.updated_at
  FROM public.abandoned_carts c
  JOIN public.profiles p ON p.user_id = c.user_id
  JOIN auth.users u ON u.id = c.user_id
  JOIN public.privacy_preferences pref ON pref.user_id = c.user_id
  WHERE c.converted = false
    AND COALESCE(c.items_count, 0) > 0
    AND COALESCE(c.total, 0) >= (v->>'min_cart_total')::numeric
    AND COALESCE(p.is_guest, false) = false
    -- promotional message → explicit marketing consent only
    AND pref.marketing_opt_in = true
    AND c.updated_at <= now() - make_interval(mins => (v->>'delay_minutes')::integer)
    AND c.updated_at >= now() - make_interval(hours => (v->>'window_hours')::integer)
    AND NULLIF(btrim(COALESCE(NULLIF(p.contact_email, ''), u.email, '')), '') IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.suppressed_emails s
      WHERE s.email = lower(btrim(COALESCE(NULLIF(p.contact_email, ''), u.email)))
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.abandoned_cart_reminders r WHERE r.cart_id = c.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.abandoned_cart_reminders r
      WHERE r.user_id = c.user_id
        AND r.status = 'queued'
        AND r.created_at >= now() - make_interval(days => (v->>'cooldown_days')::integer)
    )
    -- an order placed after the cart was last touched means it was not abandoned
    AND NOT EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.user_id = c.user_id
        AND o.created_at >= c.updated_at
        AND o.status IS DISTINCT FROM 'cancelled'::public.order_status
    )
  ORDER BY c.updated_at DESC
  LIMIT v_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.abandoned_cart_reminder_candidates(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.abandoned_cart_reminder_candidates(integer) TO authenticated, service_role;

-- ─── 5) Queue the reminders (dry-run by default) ────────────────────────────
CREATE OR REPLACE FUNCTION public.send_abandoned_cart_reminders(
  p_dry_run boolean DEFAULT true,
  p_limit integer DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v jsonb := public.abandoned_cart_settings();
  v_row record;
  v_count integer := 0;
  v_queued integer := 0;
  v_message_id uuid;
  v_token text;
  v_html text;
  v_text text;
  v_subject text;
  v_name text;
  v_site text := 'https://sanam.sa';
BEGIN
  IF auth.uid() IS NOT NULL
     AND NOT (public.is_super_admin(auth.uid()) OR COALESCE(public.is_panel_user(), false)) THEN
    RAISE EXCEPTION 'غير مصرح';
  END IF;

  IF NOT p_dry_run AND NOT COALESCE((v->>'is_enabled')::boolean, false) THEN
    RETURN jsonb_build_object('success', false, 'code', 'disabled', 'candidates', 0, 'queued', 0);
  END IF;

  FOR v_row IN
    SELECT * FROM public.abandoned_cart_reminder_candidates(p_limit)
  LOOP
    v_count := v_count + 1;
    CONTINUE WHEN p_dry_run;

    v_message_id := gen_random_uuid();
    v_name := COALESCE(NULLIF(btrim(v_row.full_name), ''), 'عميلنا العزيز');

    -- One unsubscribe token per address (same contract as send-transactional-email).
    SELECT token INTO v_token
    FROM public.email_unsubscribe_tokens
    WHERE email = v_row.recipient_email AND used_at IS NULL
    LIMIT 1;

    IF v_token IS NULL THEN
      -- pgcrypto lives in the extensions schema on Supabase
      v_token := encode(extensions.gen_random_bytes(32), 'hex');
      INSERT INTO public.email_unsubscribe_tokens (token, email)
      VALUES (v_token, v_row.recipient_email)
      ON CONFLICT (email) DO NOTHING;
      SELECT token INTO v_token
      FROM public.email_unsubscribe_tokens
      WHERE email = v_row.recipient_email
      LIMIT 1;
    END IF;

    v_subject := 'سلتك في سنام بانتظارك 🛒';

    v_html := format(
      $html$<!doctype html><html dir="rtl" lang="ar"><body style="margin:0;background:#f6f7f9;font-family:Tahoma,Arial,sans-serif;">
<div style="max-width:560px;margin:0 auto;padding:24px;">
  <div style="background:#ffffff;border-radius:16px;padding:24px;text-align:right;">
    <h1 style="font-size:20px;margin:0 0 12px;color:#111827;">مرحباً %s 👋</h1>
    <p style="font-size:15px;color:#374151;line-height:1.8;margin:0 0 16px;">
      تركت <strong>%s منتج</strong> في سلة التسوق بقيمة <strong>%s ر.س</strong>. ما زالت السلة محفوظة لك،
      ويمكنك إكمال الطلب خلال ثوانٍ.
    </p>
    <p style="margin:24px 0;">
      <a href="%s/cart" style="background:#0f766e;color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:10px;font-weight:bold;display:inline-block;">
        إكمال الطلب
      </a>
    </p>
    <p style="font-size:12px;color:#6b7280;line-height:1.7;margin:0;">
      تصلك هذه الرسالة لأنك وافقت على استلام الرسائل التسويقية من سنام.
      <a href="%s/unsubscribe?token=%s" style="color:#6b7280;">إلغاء الاشتراك</a>
    </p>
  </div>
</div></body></html>$html$,
      v_name,
      v_row.items_count::text,
      to_char(v_row.cart_total, 'FM999999990.00'),
      v_site,
      v_site,
      v_token
    );

    v_text := format(
      'مرحباً %s، تركت %s منتج في سلتك بقيمة %s ر.س. أكمل طلبك: %s/cart — لإلغاء الاشتراك: %s/unsubscribe?token=%s',
      v_name,
      v_row.items_count::text,
      to_char(v_row.cart_total, 'FM999999990.00'),
      v_site,
      v_site,
      v_token
    );

    INSERT INTO public.abandoned_cart_reminders (
      cart_id, user_id, recipient_email, channel, status, message_id, cart_total, items_count
    ) VALUES (
      v_row.cart_id, v_row.user_id, v_row.recipient_email, 'email', 'queued',
      v_message_id, v_row.cart_total, v_row.items_count
    )
    ON CONFLICT (cart_id) DO NOTHING;

    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    INSERT INTO public.email_send_log (message_id, template_name, recipient_email, status)
    VALUES (v_message_id, 'abandoned-cart', v_row.recipient_email, 'pending');

    PERFORM public.enqueue_email(
      'transactional_emails',
      jsonb_build_object(
        'message_id', v_message_id,
        'to', v_row.recipient_email,
        'from', 'Sanam <noreply@sanam.sa>',
        'sender_domain', 'sanam.sa',
        'subject', v_subject,
        'html', v_html,
        'text', v_text,
        'purpose', 'marketing',
        'label', 'abandoned-cart',
        'idempotency_key', v_message_id::text,
        'unsubscribe_token', v_token,
        'queued_at', now()
      )
    );

    v_queued := v_queued + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'success', true,
    'dry_run', p_dry_run,
    'candidates', v_count,
    'queued', v_queued
  );
END;
$$;

REVOKE ALL ON FUNCTION public.send_abandoned_cart_reminders(boolean, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.send_abandoned_cart_reminders(boolean, integer) TO authenticated, service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'abandoned-cart-reminders';
    PERFORM cron.schedule(
      'abandoned-cart-reminders',
      '15 * * * *',
      'SELECT public.send_abandoned_cart_reminders(false, NULL);'
    );
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
