import { roundMoney } from "@/lib/customer-discount";

export type CouponKind = "percent" | "fixed" | "free_delivery" | "prepaid";
export type CouponAudience = "all" | "new_registration" | "manual" | "first_order";
export type UserCouponStatus = "available" | "used" | "expired";
export type CouponSource = "registration" | "code" | "manual" | "claim";

export type Coupon = {
  id: string;
  title: string;
  description: string | null;
  code: string | null;
  kind: CouponKind;
  value: number;
  free_delivery_uses: number;
  audience: CouponAudience;
  starts_at: string | null;
  ends_at: string | null;
  validity_days: number | null;
  max_redemptions_per_user: number;
  max_total_claims: number | null;
  min_order_amount: number;
  is_active: boolean;
  show_registration_popup: boolean;
  retail_only: boolean;
  prepaid_balance?: number;
  prepaid_single_use?: boolean;
  beneficiary_name?: string | null;
  assigned_user_id?: string | null;
  share_instructions?: string | null;
  created_at?: string;
};

export type UserCoupon = {
  id: string;
  user_id: string;
  coupon_id: string;
  status: UserCouponStatus;
  source: CouponSource;
  uses_remaining: number;
  claimed_at: string;
  expires_at: string | null;
  coupon?: Coupon | null;
};

export type CouponPreview = {
  productDiscount: number;
  deliveryWaived: number;
  effectiveDelivery: number;
  total: number;
  label: string;
};

export function couponKindLabel(kind: CouponKind): string {
  if (kind === "percent") return "نسبة مئوية";
  if (kind === "fixed") return "مبلغ ثابت";
  if (kind === "prepaid") return "كوبون مدفوع";
  return "توصيل مجاني";
}

export function couponAudienceLabel(audience: CouponAudience): string {
  if (audience === "new_registration") return "تسجيل جديد";
  if (audience === "all") return "جميع العملاء";
  if (audience === "first_order") return "الطلب الأول";
  return "إسناد يدوي / كود";
}

export type CouponLang = "ar" | "en";

export function formatCouponBenefit(
  c: Pick<Coupon, "kind" | "value" | "free_delivery_uses" | "prepaid_balance">,
  lang: CouponLang = "ar",
): string {
  const sar = lang === "en" ? "SAR" : "ر.س";
  if (c.kind === "percent") {
    return lang === "en" ? `${Number(c.value)}% off` : `خصم ${Number(c.value)}%`;
  }
  if (c.kind === "fixed") {
    return lang === "en"
      ? `${Number(c.value).toFixed(2)} ${sar} off`
      : `خصم ${Number(c.value).toFixed(2)} ${sar}`;
  }
  if (c.kind === "prepaid") {
    const bal = Number(c.prepaid_balance ?? c.value ?? 0);
    return lang === "en" ? `${bal.toFixed(2)} ${sar} balance` : `رصيد ${bal.toFixed(2)} ${sar}`;
  }
  const n = Math.max(1, Number(c.free_delivery_uses) || 1);
  if (lang === "en") {
    return n === 1 ? "Free delivery" : `${n} free deliveries`;
  }
  return n === 1 ? "توصيل مجاني" : `${n} توصيلات مجانية`;
}

export function applyCouponToTotals(
  coupon: Pick<Coupon, "kind" | "value" | "min_order_amount" | "title" | "prepaid_balance">,
  opts: {
    subtotal: number;
    accountDiscount: number;
    baseDelivery: number;
    lang?: CouponLang;
  },
): CouponPreview | { error: string } {
  const lang = opts.lang ?? "ar";
  const sar = lang === "en" ? "SAR" : "ر.س";
  const subtotal = Number(opts.subtotal) || 0;
  const accountDiscount = Number(opts.accountDiscount) || 0;
  const baseDelivery = Math.max(0, Number(opts.baseDelivery) || 0);
  const minOrder = Number(coupon.min_order_amount) || 0;

  if (subtotal < minOrder) {
    return {
      error:
        lang === "en"
          ? `Minimum order for this coupon is ${minOrder} ${sar}`
          : `الحد الأدنى للطلب لاستخدام القسيمة ${minOrder} ${sar}`,
    };
  }

  const afterAccount = Math.max(0, roundMoney(subtotal - accountDiscount));
  let productDiscount = 0;
  let deliveryWaived = 0;
  let effectiveDelivery = baseDelivery;

  if (coupon.kind === "percent") {
    const p = Math.min(100, Math.max(0, Number(coupon.value) || 0));
    productDiscount = roundMoney(afterAccount * (p / 100));
  } else if (coupon.kind === "fixed") {
    productDiscount = roundMoney(Math.min(afterAccount, Math.max(0, Number(coupon.value) || 0)));
  } else if (coupon.kind === "free_delivery") {
    deliveryWaived = baseDelivery;
    effectiveDelivery = 0;
  } else if (coupon.kind === "prepaid") {
    const balance = Math.max(0, Number(coupon.prepaid_balance ?? coupon.value) || 0);
    if (balance <= 0) {
      return { error: lang === "en" ? "Prepaid coupon balance is used up" : "رصيد الكوبون المدفوع منتهٍ" };
    }
    const payable = roundMoney(afterAccount + baseDelivery);
    const applied = roundMoney(Math.min(balance, payable));
    productDiscount = roundMoney(Math.min(applied, afterAccount));
    deliveryWaived = roundMoney(Math.min(Math.max(0, applied - productDiscount), baseDelivery));
    effectiveDelivery = roundMoney(Math.max(0, baseDelivery - deliveryWaived));
    if (applied <= 0) {
      return { error: lang === "en" ? "This coupon cannot be applied to this order" : "لا يمكن تطبيق الكوبون على هذا الطلب" };
    }
  }

  const total = roundMoney(afterAccount - productDiscount + effectiveDelivery);
  return {
    productDiscount,
    deliveryWaived,
    effectiveDelivery,
    total,
    label: coupon.title || formatCouponBenefit(coupon as Coupon, lang),
  };
}
