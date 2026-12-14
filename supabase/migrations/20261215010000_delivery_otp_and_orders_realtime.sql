-- Customer order status realtime + internal 2-digit delivery OTP

-- 1) Realtime for orders (was missing — customer tracking stayed stale)
DO $$
BEGIN
  BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.orders;
  EXCEPTION WHEN duplicate_object THEN
    NULL;
  END;
END $$;

ALTER TABLE public.orders REPLICA IDENTITY FULL;

-- 2) Delivery confirmation code
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS delivery_otp text;

COMMENT ON COLUMN public.orders.delivery_otp IS
  'Internal 2-digit code shown to customer; driver must enter it to mark delivered';

CREATE OR REPLACE FUNCTION public.ensure_order_delivery_otp()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.status = 'on_the_way'::public.order_status
     AND (OLD.status IS DISTINCT FROM 'on_the_way'::public.order_status)
     AND (NEW.delivery_otp IS NULL OR btrim(NEW.delivery_otp) = '') THEN
    NEW.delivery_otp := lpad(((floor(random() * 90) + 10)::int)::text, 2, '0');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_delivery_otp ON public.orders;
CREATE TRIGGER trg_orders_delivery_otp
  BEFORE UPDATE OF status ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.ensure_order_delivery_otp();

UPDATE public.orders
SET delivery_otp = lpad(((floor(random() * 90) + 10)::int)::text, 2, '0')
WHERE status = 'on_the_way'
  AND (delivery_otp IS NULL OR btrim(delivery_otp) = '');

-- 3) OTP gate wrapper: validate then call existing one-arg complete_driver_delivery
-- Drop any previous two-arg overload we may have added incorrectly
DROP FUNCTION IF EXISTS public.complete_driver_delivery(uuid, text);

CREATE OR REPLACE FUNCTION public.complete_driver_delivery_with_otp(
  p_order_id uuid,
  p_delivery_otp text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_otp text := nullif(btrim(COALESCE(p_delivery_otp, '')), '');
  v_result jsonb;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'الطلب غير موجود';
  END IF;

  IF v_order.status = 'delivered'::public.order_status THEN
    RETURN jsonb_build_object('success', true, 'already', true);
  END IF;

  IF v_order.status IS DISTINCT FROM 'on_the_way'::public.order_status THEN
    RAISE EXCEPTION 'يجب أن يكون الطلب في الطريق قبل تأكيد التسليم';
  END IF;

  IF v_order.delivery_otp IS NULL OR btrim(v_order.delivery_otp) = '' THEN
    UPDATE public.orders
    SET delivery_otp = lpad(((floor(random() * 90) + 10)::int)::text, 2, '0')
    WHERE id = p_order_id
    RETURNING * INTO v_order;
  END IF;

  IF v_otp IS NULL OR length(v_otp) <> 2 OR v_otp !~ '^[0-9]{2}$' THEN
    RAISE EXCEPTION 'أدخل رمز التسليم المكوّن من خانتين كما يظهر للعميل';
  END IF;

  IF v_otp IS DISTINCT FROM btrim(v_order.delivery_otp) THEN
    RAISE EXCEPTION 'رمز التسليم غير صحيح';
  END IF;

  -- Delegate to existing delivery completion (wages / wallet / clearing)
  v_result := public.complete_driver_delivery(p_order_id);
  RETURN v_result;
END;
$$;

GRANT EXECUTE ON FUNCTION public.complete_driver_delivery_with_otp(uuid, text) TO authenticated;

NOTIFY pgrst, 'reload schema';
