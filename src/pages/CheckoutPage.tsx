import { useState, useEffect, useMemo } from "react";
import { Link, useNavigate } from "react-router-dom";
import { MapPin, Clock, CalendarClock, CheckCircle, CreditCard, Banknote, Loader2, Pencil, Lock, AlertTriangle, ArrowRight, ShoppingCart, Gift, Wallet } from "lucide-react";
import Header from "@/components/layout/Header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useCategories, useCategorySections } from "@/hooks/useCategories";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useCart } from "@/contexts/CartContext";
import { useBranch } from "@/contexts/BranchContext";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/integrations/supabase/client";
import AddressMapPicker from "@/components/address/AddressMapPicker";
import SavedAddresses from "@/components/address/SavedAddresses";
import { useRecaptcha } from "@/hooks/useRecaptcha";
import {
  useActiveDeliveryZones,
  isLocationCovered,
  checkDeliveryCoverageRpc,
  calculateDeliveryFeeRpc,
  OUT_OF_SERVICE_MESSAGE,
} from "@/hooks/useDeliveryZones";
import {
  distanceFromBranch,
  feeForDistance,
  isValidNationalAddress,
  normalizeNationalAddress,
  addressHasCoords,
  IMMEDIATE_DELIVERY_LABEL,
  isBranchOpenNow,
  immediateDeliveryClosedMessage,
  formatAddressLabel,
  notifyAddressesChanged,
  type CustomerAddressPayload,
} from "@/lib/branch";
import { STORAGE_KEYS } from "@/lib/brand";
import { applyCustomerDiscount } from "@/lib/customer-discount";
import { splitInclusiveVat } from "@/lib/vat";
import { convertGuestAccount, isAnonymousUser, startGuestSession } from "@/lib/guest";
import { translateError } from "@/lib/error-messages";
import { trackCommerceEvent } from "@/lib/analytics";
import { useQuantityOffers } from "@/hooks/useQuantityOffers";
import { computeCartOffers } from "@/lib/quantity-offers";
import { PRODUCT_LIST_SELECT } from "@/hooks/useProducts";
import { toLegacyProduct, type Product } from "@/types/product";
import OutOfStockDialog, { type UnavailableLine } from "@/components/cart/OutOfStockDialog";
import {
  applyCouponToTotals,
  formatCouponBenefit,
  type Coupon,
} from "@/lib/coupons";
import {
  DEFAULT_LOYALTY_SETTINGS,
  formatPoints,
  parseLoyaltySettings,
  pointsToSar,
  sarToPointsFloor,
  type LoyaltySettings,
} from "@/lib/loyalty";
import {
  formatSar,
  maxCreditForOrder,
  parseStoreCreditSummary,
  type StoreCreditSummary,
} from "@/lib/store-credit";

type StoredCheckoutAddress = {
  userId: string;
  address: CustomerAddressPayload;
};

function loadStoredCheckoutAddress(userId: string): CustomerAddressPayload | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.checkoutAddress);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredCheckoutAddress;
    if (!parsed || parsed.userId !== userId || !parsed.address?.address) return null;
    return parsed.address;
  } catch {
    return null;
  }
}

function saveStoredCheckoutAddress(userId: string, address: CustomerAddressPayload) {
  try {
    const payload: StoredCheckoutAddress = { userId, address };
    localStorage.setItem(STORAGE_KEYS.checkoutAddress, JSON.stringify(payload));
  } catch {
    // ignore quota / private mode
  }
}

function clearStoredCheckoutAddress() {
  try {
    localStorage.removeItem(STORAGE_KEYS.checkoutAddress);
  } catch {
    // ignore
  }
}

const scheduledDeliveryTimes = [
  "10:00 - 12:00 صباحاً",
  "12:00 - 2:00 ظهراً",
  "2:00 - 4:00 عصراً",
  "4:00 - 6:00 مساءً",
  "6:00 - 8:00 مساءً",
  "8:00 - 10:00 مساءً",
];

const SAUDI_MOBILE_RE = /^05\d{8}$/;

function normalizeSaudiMobile(input: string): string {
  return String(input || "").replace(/\D/g, "").slice(0, 10);
}

function isValidSaudiMobile(input: string): boolean {
  return SAUDI_MOBILE_RE.test(normalizeSaudiMobile(input));
}

const CheckoutPage = () => {
  const { items, totalPrice, clearCart, markCheckoutReached, markConverted, addItem, removeItem } =
    useCart();
  const { selectedBranch, ratesByBranch, openPicker } = useBranch();
  const { offers: quantityOffers, branchId: quantityOffersBranchId } = useQuantityOffers();
  const [outOfStockOpen, setOutOfStockOpen] = useState(false);
  const [unavailableLines, setUnavailableLines] = useState<UnavailableLine[]>([]);
  const navigate = useNavigate();
  const { toast } = useToast();
  const { verify: verifyRecaptcha } = useRecaptcha();
  const { active: activeZones } = useActiveDeliveryZones(selectedBranch?.id);
  const { data: dbCategories = [] } = useCategories();
  const { data: categorySections = [] } = useCategorySections();

  const cartSectionRules = useMemo(() => {
    const catById = new Map(dbCategories.map((c) => [c.id, c]));
    const sectionById = new Map(categorySections.map((s) => [s.id, s]));
    const involved = new Map<string, (typeof categorySections)[number]>();
    for (const { product } of items) {
      const catId = (product as { categoryId?: string }).categoryId;
      if (!catId) continue;
      const cat = catById.get(catId);
      const sectionId = cat?.section;
      if (!sectionId) continue;
      const section = sectionById.get(sectionId);
      if (section) involved.set(section.id, section);
    }
    const sections = [...involved.values()];
    const allowCash = sections.every((s) => s.allowCashOnDelivery !== false);
    const notices = sections
      .filter((s) => s.checkoutNoticeEnabled)
      .map((s) => (s.checkoutNotice || "").trim())
      .filter(Boolean);
    return { allowCash, notices };
  }, [items, dbCategories, categorySections]);
  const [selectedTime, setSelectedTime] = useState(IMMEDIATE_DELIVERY_LABEL);
  const [deliveryTimingMode, setDeliveryTimingMode] = useState<"now" | "later">("now");
  const [phone, setPhone] = useState("");
  const [savedPhone, setSavedPhone] = useState("");
  const [editingPhone, setEditingPhone] = useState(false);
  const [name, setName] = useState("");
  const [nationalAddress, setNationalAddress] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [orderId, setOrderId] = useState<string | null>(null);
  const [showMapPicker, setShowMapPicker] = useState(false);
  const [selectedAddress, setSelectedAddress] = useState<CustomerAddressPayload | null>(null);
  const [user, setUser] = useState<any>(null);
  const [paymentMethod, setPaymentMethod] = useState<"cash" | "online">("online");
  const [processing, setProcessing] = useState(false);
  const [promoCode, setPromoCode] = useState("");
  const [applyingCode, setApplyingCode] = useState(false);
  const [userCouponId, setUserCouponId] = useState<string | null>(null);
  const [appliedCoupon, setAppliedCoupon] = useState<Coupon | null>(null);
  const [askDefaultPhone, setAskDefaultPhone] = useState(false);
  const [isGuest, setIsGuest] = useState(false);
  const [askGuestRegister, setAskGuestRegister] = useState(false);
  const [guestEmail, setGuestEmail] = useState("");
  const [guestPassword, setGuestPassword] = useState("");
  const [guestRegisterName, setGuestRegisterName] = useState("");
  const [registeringGuest, setRegisteringGuest] = useState(false);
  const [sessionChecked, setSessionChecked] = useState(false);
  const [startingGuest, setStartingGuest] = useState(false);
  const [deliveryFee, setDeliveryFee] = useState<number>(10);
  const [customerDiscountPercent, setCustomerDiscountPercent] = useState(0);
  const [loyaltySettings, setLoyaltySettings] = useState<LoyaltySettings>(DEFAULT_LOYALTY_SETTINGS);
  const [loyaltyBalance, setLoyaltyBalance] = useState(0);
  const [loyaltyPointsInput, setLoyaltyPointsInput] = useState("");
  const [loyaltyPointsToRedeem, setLoyaltyPointsToRedeem] = useState(0);
  const [storeCredit, setStoreCredit] = useState<StoreCreditSummary | null>(null);
  const [storeCreditInput, setStoreCreditInput] = useState("");
  const [storeCreditToApply, setStoreCreditToApply] = useState(0);

  const ONLINE_PAYMENT_ENABLED = true;

  // Loyalty balance + settings (guests never earn/redeem).
  useEffect(() => {
    let cancelled = false;
    if (!user?.id || isGuest) {
      setLoyaltyBalance(0);
      setLoyaltyPointsToRedeem(0);
      setLoyaltyPointsInput("");
      return;
    }
    void (async () => {
      const [{ data: acc }, { data: settingRow }] = await Promise.all([
        (supabase as any).from("loyalty_accounts").select("points_balance").eq("user_id", user.id).maybeSingle(),
        supabase.from("store_settings").select("value").eq("key", "loyalty").maybeSingle(),
      ]);
      if (cancelled) return;
      setLoyaltySettings(parseLoyaltySettings(settingRow?.value));
      setLoyaltyBalance(Number(acc?.points_balance ?? 0) || 0);
    })();
    return () => {
      cancelled = true;
    };
  }, [user?.id, isGuest]);

  // Store credit wallet (refund credit the customer may spend on this order).
  useEffect(() => {
    let cancelled = false;
    if (!user?.id || isGuest) {
      setStoreCredit(null);
      setStoreCreditToApply(0);
      setStoreCreditInput("");
      return;
    }
    void (async () => {
      const { data } = await (supabase as any).rpc("store_credit_get_summary", { p_user_id: null });
      if (cancelled) return;
      setStoreCredit(parseStoreCreditSummary(data));
    })();
    return () => {
      cancelled = true;
    };
  }, [user?.id, isGuest]);

  useEffect(() => {
    if (!cartSectionRules.allowCash && paymentMethod === "cash") {
      setPaymentMethod("online");
    }
  }, [cartSectionRules.allowCash, paymentMethod]);

  const canDeliverNow = !!(
    selectedBranch && isBranchOpenNow(selectedBranch.work_start, selectedBranch.work_end)
  );

  // Default to "الآن"; fall back to "لاحقاً" when the branch is closed.
  useEffect(() => {
    if (!selectedBranch) return;
    if (canDeliverNow) {
      if (deliveryTimingMode === "now" || selectedTime === IMMEDIATE_DELIVERY_LABEL || !selectedTime) {
        setDeliveryTimingMode("now");
        setSelectedTime(IMMEDIATE_DELIVERY_LABEL);
      }
      return;
    }
    setDeliveryTimingMode("later");
    if (selectedTime === IMMEDIATE_DELIVERY_LABEL || !selectedTime) {
      setSelectedTime("");
    }
  }, [selectedBranch?.id, selectedBranch?.work_start, selectedBranch?.work_end, canDeliverNow]);

  useEffect(() => {
    markCheckoutReached();
    trackCommerceEvent("begin_checkout", {
      value: totalPrice,
      contentIds: items.map((i) => i.product.id),
    });
    const init = async () => {
      const { data: { session } } = await supabase.auth.getSession();
      if (session) {
        setUser(session.user);
        const guest = isAnonymousUser(session.user);
        setIsGuest(guest);
        const { data: profile } = await supabase.from("profiles").select("*").eq("user_id", session.user.id).maybeSingle();
        if (profile) {
          const guestFromProfile = Boolean((profile as any).is_guest);
          setIsGuest(guest || guestFromProfile);
          const guestLabel =
            ((guest || guestFromProfile) && (profile as any).guest_number)
              ? `ضيف #${(profile as any).guest_number}`
              : profile.full_name;
          const resolvedName =
            (guest || guestFromProfile
              ? (session.user.user_metadata?.full_name || guestLabel || "")
              : (profile.full_name || session.user.user_metadata?.full_name || "")) || "";
          const resolvedPhone =
            profile.phone ||
            session.user.user_metadata?.phone ||
            "";
          setName(resolvedName);
          setPhone(resolvedPhone);
          setSavedPhone(resolvedPhone);
          setCustomerDiscountPercent(Number((profile as any).discount_percent) || 0);
        } else if (guest) {
          setName(session.user.user_metadata?.full_name || "ضيف");
          setPhone(session.user.user_metadata?.phone || "");
        } else {
          setName(session.user.user_metadata?.full_name || "");
          setPhone(session.user.user_metadata?.phone || "");
        }
        // Restore delivery address for this session/user (guests included).
        const { data: defaultAddr } = await supabase
          .from("user_addresses")
          .select("id, label, address, lat, lng, national_address")
          .eq("user_id", session.user.id)
          .eq("is_default", true)
          .maybeSingle();
        let restored = (defaultAddr as CustomerAddressPayload | null) || null;
        if (!restored) {
          const { data: latestAddr } = await supabase
            .from("user_addresses")
            .select("id, label, address, lat, lng, national_address")
            .eq("user_id", session.user.id)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          restored = (latestAddr as CustomerAddressPayload | null) || null;
        }
        if (!restored) {
          restored = loadStoredCheckoutAddress(session.user.id);
        } else {
          saveStoredCheckoutAddress(session.user.id, restored);
        }
        if (restored) {
          setSelectedAddress(restored);
          const na = restored.national_address;
          if (na) setNationalAddress(normalizeNationalAddress(na));
        }
      } else {
        clearStoredCheckoutAddress();
      }
      setSessionChecked(true);
    };
    init();
  }, [markCheckoutReached]);

  const loadCheckoutSession = async () => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) {
      setUser(null);
      setIsGuest(false);
      return;
    }
    setUser(session.user);
    const guest = isAnonymousUser(session.user);
    setIsGuest(guest);
    const { data: profile } = await supabase.from("profiles").select("*").eq("user_id", session.user.id).maybeSingle();
    if (profile) {
      const guestFromProfile = Boolean((profile as any).is_guest);
      setIsGuest(guest || guestFromProfile);
      const guestLabel =
        ((guest || guestFromProfile) && (profile as any).guest_number)
          ? `ضيف #${(profile as any).guest_number}`
          : profile.full_name;
      setName(guestLabel || session.user.user_metadata?.full_name || "");
      setPhone(profile.phone || "");
      setSavedPhone(profile.phone || "");
      setCustomerDiscountPercent(Number((profile as any).discount_percent) || 0);
    } else if (guest) {
      setName("ضيف");
    }
  };

  const handleContinueAsGuest = async () => {
    setStartingGuest(true);
    try {
      const { data: sec } = await supabase
        .from("store_settings")
        .select("value")
        .eq("key", "security")
        .maybeSingle();
      if ((sec?.value as any)?.allow_guest_checkout === false) {
        toast({
          title: "غير متاح حالياً",
          description: "الشراء كزائر معطل من إعدادات المتجر",
          variant: "destructive",
        });
        return;
      }
      const { profile } = await startGuestSession();
      await loadCheckoutSession();
      toast({
        title: "تمت المتابعة كزائر",
        description: `مرحباً ${profile.displayName}`,
      });
    } catch (err: any) {
      const raw = err?.message || String(err);
      const hint =
        /anonymous|signups not allowed|disabled/i.test(raw)
          ? "تسجيل الزائر غير مفعّل في إعدادات المصادقة. سجّل حساباً عادياً أو فعّل Anonymous من لوحة Supabase."
          : translateError(raw);
      toast({
        title: "تعذرت المتابعة كزائر",
        description: hint,
        variant: "destructive",
      });
    } finally {
      setStartingGuest(false);
    }
  };

  // If a saved/default address falls outside active zones, clear it once zones are known
  useEffect(() => {
    if (!selectedAddress || activeZones.length === 0) return;
    if (!addressHasCoords(selectedAddress)) return;
    if (!isLocationCovered(selectedAddress.lat!, selectedAddress.lng!, activeZones)) {
      setSelectedAddress(null);
      toast({
        title: "خارج نطاق التوصيل",
        description: OUT_OF_SERVICE_MESSAGE,
        variant: "destructive",
      });
    }
  }, [activeZones]); // eslint-disable-line react-hooks/exhaustive-deps

  // Recalculate delivery fee from distance tiers / RPC when address or branch changes
  useEffect(() => {
    const run = async () => {
      if (!selectedBranch || !selectedAddress || !addressHasCoords(selectedAddress)) {
        setDeliveryFee(selectedBranch?.delivery_fee ?? 10);
        return;
      }
      if (!isLocationCovered(selectedAddress.lat!, selectedAddress.lng!, activeZones)) {
        setDeliveryFee(selectedBranch.delivery_fee);
        return;
      }
      const rpcFee = await calculateDeliveryFeeRpc(
        selectedBranch.id,
        selectedAddress.lat!,
        selectedAddress.lng!
      );
      if (rpcFee != null) {
        setDeliveryFee(rpcFee);
        return;
      }
      const rates = ratesByBranch[selectedBranch.id] || [];
      const km = distanceFromBranch(selectedBranch, {
        lat: selectedAddress.lat!,
        lng: selectedAddress.lng!,
      });
      setDeliveryFee(feeForDistance(rates, km, selectedBranch.delivery_fee));
    };
    run();
  }, [selectedBranch, selectedAddress, activeZones, ratesByBranch]);

  const distanceKm =
    selectedBranch && selectedAddress && addressHasCoords(selectedAddress)
      ? distanceFromBranch(selectedBranch, {
          lat: selectedAddress.lat!,
          lng: selectedAddress.lng!,
        })
      : null;

  const freeDeliveryFrom = selectedBranch?.free_delivery_threshold ?? 100;
  const minOrder = selectedBranch?.min_order ?? 20;
  // Quantity offers ("اشترِ 2 واحصل على 1") — preview only; create_order_with_stock recomputes it.
  const cartOffers = computeCartOffers(
    items.map(({ product, quantity }) => ({
      productId: product.id,
      categoryId: product.categoryId,
      quantity,
      unitPrice: product.price,
    })),
    quantityOffers,
    quantityOffersBranchId,
  );
  const offerDiscount = cartOffers.discount;
  const baseDelivery = totalPrice - offerDiscount >= freeDeliveryFrom ? 0 : deliveryFee;
  const { percent: discountPercent, amount: discountAmount } = applyCustomerDiscount(
    totalPrice,
    customerDiscountPercent,
  );
  const couponPreview = appliedCoupon
    ? applyCouponToTotals(appliedCoupon, {
        subtotal: totalPrice,
        accountDiscount: discountAmount + offerDiscount,
        baseDelivery,
        lang: "ar",
      })
    : null;
  const couponOk = couponPreview && !("error" in couponPreview) ? couponPreview : null;
  const delivery = couponOk ? couponOk.effectiveDelivery : baseDelivery;
  const couponProductDiscount = couponOk?.productDiscount || 0;
  const couponDeliveryWaived = couponOk?.deliveryWaived || 0;
  // Stack order (matches server): subtotal - accountDiscount - quantity offers - coupon
  //                               + delivery - loyalty - store credit.
  const preLoyaltyTotal = Math.max(
    0,
    totalPrice - discountAmount - offerDiscount - couponProductDiscount + delivery,
  );
  const loyaltyEligible =
    !!user &&
    !isGuest &&
    loyaltySettings.is_enabled &&
    loyaltyBalance >= loyaltySettings.min_redeem_points;
  const merchandiseCap = Math.max(0, preLoyaltyTotal - delivery);
  const maxRedeemPoints = Math.min(loyaltyBalance, sarToPointsFloor(merchandiseCap, loyaltySettings));
  const loyaltyDiscountPreview =
    loyaltyEligible && loyaltyPointsToRedeem > 0
      ? Math.min(merchandiseCap, pointsToSar(loyaltyPointsToRedeem, loyaltySettings))
      : 0;
  const preCreditTotal = Math.max(0, preLoyaltyTotal - loyaltyDiscountPreview);
  // Store credit is optional and spent last, on whatever is still payable.
  const storeCreditEligible =
    !!user &&
    !isGuest &&
    !!storeCredit?.is_enabled &&
    !!storeCredit?.allow_checkout_use &&
    !!storeCredit?.eligible &&
    (storeCredit?.balance || 0) > 0;
  const maxStoreCredit = storeCreditEligible
    ? maxCreditForOrder(storeCredit!.balance, preCreditTotal)
    : 0;
  const storeCreditApplied = storeCreditEligible ? Math.min(storeCreditToApply, maxStoreCredit) : 0;
  const total = Math.max(0, Math.round((preCreditTotal - storeCreditApplied) * 100) / 100);
  const { exclusive: netSubtotal, vat: vatAmount } = splitInclusiveVat(totalPrice);

  const clearCoupon = () => {
    setAppliedCoupon(null);
    setUserCouponId(null);
    setPromoCode("");
  };

  /** Swap an out-of-stock cart line for an alternative the customer picked. */
  const replaceCartLine = async (unavailableId: string, alternativeId: string, quantity: number) => {
    const { data, error } = await supabase
      .from("products")
      .select(PRODUCT_LIST_SELECT)
      .eq("id", alternativeId)
      .maybeSingle();
    if (error || !data) throw new Error("تعذر جلب المنتج البديل");
    removeItem(unavailableId);
    addItem(toLegacyProduct(data as unknown as Product), quantity);
    setUnavailableLines((prev) => prev.filter((l) => l.id !== unavailableId));
  };

  const removeCartLine = (unavailableId: string) => {
    removeItem(unavailableId);
    setUnavailableLines((prev) => prev.filter((l) => l.id !== unavailableId));
  };

  const applyPromoCode = async () => {
    const code = promoCode.trim();
    if (!code) return;
    setApplyingCode(true);
    try {
      const { data: claim, error: claimErr } = await (supabase as any).rpc("claim_coupon_to_wallet", {
        p_coupon_id: null,
        p_code: code,
        p_source: "code",
      });
      if (claimErr) throw claimErr;
      const ucId = claim?.user_coupon_id as string | undefined;
      if (!ucId) throw new Error("تعذر إضافة القسيمة");

      const { data: uc, error: ucErr } = await (supabase as any)
        .from("user_coupons")
        .select("*, coupons(*)")
        .eq("id", ucId)
        .maybeSingle();
      if (ucErr) throw ucErr;
      const coupon = (uc?.coupons || null) as Coupon | null;
      if (!coupon) throw new Error("القسيمة غير موجودة");

      const preview = applyCouponToTotals(coupon, {
        subtotal: totalPrice,
        accountDiscount: discountAmount,
        baseDelivery,
        lang: "ar",
      });
      if ("error" in preview) throw new Error(preview.error);

      setUserCouponId(ucId);
      setAppliedCoupon(coupon);
      toast({
        title: "تم تطبيق القسيمة",
        description: formatCouponBenefit(coupon, "ar"),
      });
    } catch (err: any) {
      toast({
        title: "كود غير صالح",
        description: translateError(err?.message || String(err)),
        variant: "destructive",
      });
    } finally {
      setApplyingCode(false);
    }
  };

  if (!selectedBranch) {
    return (
      <div className="min-h-screen flex flex-col">
        <Header />
        <main className="flex-1 container py-16 text-center space-y-4">
          <MapPin className="h-12 w-12 mx-auto text-primary" />
          <h2 className="font-heading text-xl font-bold">اختر الفرع أولاً</h2>
          <p className="text-muted-foreground">يجب اختيار فرع قبل إتمام الطلب</p>
          <Button onClick={openPicker}>اختيار الفرع</Button>
        </main>
      </div>
    );
  }

  if (items.length === 0 && !submitted) {
    navigate("/cart");
    return null;
  }

  if (!sessionChecked) {
    return (
      <div className="min-h-screen flex flex-col">
        <Header />
        <main className="flex-1 flex items-center justify-center py-16">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
        </main>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen flex flex-col" dir="rtl">
        <Header />
        <main className="flex-1 container py-10 flex items-center justify-center">
          <div className="w-full max-w-md bg-card rounded-2xl border p-6 shadow-sm text-center space-y-4">
            <h1 className="font-heading font-bold text-xl">إتمام الطلب</h1>
            <p className="text-sm text-muted-foreground leading-relaxed">
              سجّل الدخول لحفظ طلباتك، أو تابع كزائر بالجوال والعنوان فقط.
            </p>
            <Button
              className="w-full"
              onClick={() => navigate("/auth?next=/checkout")}
              disabled={startingGuest}
            >
              تسجيل الدخول
            </Button>
            <Button
              type="button"
              variant="outline"
              className="w-full"
              onClick={handleContinueAsGuest}
              disabled={startingGuest}
            >
              {startingGuest ? (
                <>
                  <Loader2 className="h-4 w-4 ml-2 animate-spin" />
                  جاري المتابعة...
                </>
              ) : (
                "المتابعة كزائر"
              )}
            </Button>
            <button
              type="button"
              className="text-sm text-muted-foreground hover:text-primary"
              onClick={() => navigate("/cart")}
              disabled={startingGuest}
            >
              العودة للسلة
            </button>
          </div>
        </main>
      </div>
    );
  }

  if (submitted && orderId) {
    return (
      <div className="min-h-screen flex flex-col">
        <Header />
        <main className="flex-1 container py-16 text-center">
          <CheckCircle className="h-20 w-20 mx-auto text-green-500 mb-4" />
          <h2 className="font-heading text-2xl font-bold mb-2">تم تأكيد طلبك بنجاح! 🎉</h2>
          <p className="text-muted-foreground mb-2">
            سيتم التواصل معك على الرقم <span dir="ltr" className="font-semibold text-foreground">{phone}</span> لتأكيد التوصيل
          </p>
          {isGuest && (
            <p className="text-xs text-muted-foreground mb-6 max-w-md mx-auto">
              طلبك باسم {name}. يمكنك متابعة الطلب طالما بقيت هذه الصفحة مفتوحة. إن أغلقتها قد تفقد التتبع ما لم تحفظ حساباً.
            </p>
          )}
          {!isGuest && <div className="mb-6" />}
          <div className="flex flex-wrap gap-3 justify-center">
            <Button onClick={() => navigate(`/order/${orderId}`)}>تتبع الطلب</Button>
            {isGuest && (
              <Button variant="secondary" onClick={() => setAskGuestRegister(true)}>
                حفظ بياناتي / إنشاء حساب
              </Button>
            )}
            <Button variant="outline" onClick={() => navigate("/")}>العودة للتسوق</Button>
          </div>
        </main>
        <AlertDialog open={askGuestRegister} onOpenChange={setAskGuestRegister}>
          <AlertDialogContent dir="rtl">
            <AlertDialogHeader>
              <AlertDialogTitle>حفظ بياناتك كحساب؟ (اختياري)</AlertDialogTitle>
              <AlertDialogDescription>
                يمكنك المتابعة بدون حساب. إن رغبت بتتبع الطلبات لاحقاً أضف بريداً وكلمة مرور. المندوب سيصل إليك بالجوال والعنوان حتى بدون حساب.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="space-y-3 py-2">
              <div>
                <Label className="text-sm">البريد الإلكتروني (إلزامي)</Label>
                <Input
                  type="email"
                  value={guestEmail}
                  onChange={(e) => setGuestEmail(e.target.value)}
                  placeholder="example@email.com"
                  dir="ltr"
                  className="mt-1"
                />
              </div>
              <div>
                <Label className="text-sm">كلمة المرور (إلزامي)</Label>
                <Input
                  type="password"
                  value={guestPassword}
                  onChange={(e) => setGuestPassword(e.target.value)}
                  placeholder="6 أحرف على الأقل"
                  dir="ltr"
                  className="mt-1"
                />
              </div>
              <div>
                <Label className="text-sm">الاسم (اختياري)</Label>
                <Input
                  value={guestRegisterName}
                  onChange={(e) => setGuestRegisterName(e.target.value)}
                  placeholder="اتركه فارغاً للإبقاء على اسم الضيف"
                  className="mt-1"
                />
              </div>
            </div>
            <AlertDialogFooter className="gap-2 sm:gap-0">
              <AlertDialogCancel disabled={registeringGuest}>لاحقاً</AlertDialogCancel>
              <AlertDialogAction
                disabled={registeringGuest}
                onClick={async (e) => {
                  e.preventDefault();
                  setRegisteringGuest(true);
                  try {
                    await convertGuestAccount({
                      email: guestEmail,
                      password: guestPassword,
                      fullName: guestRegisterName || undefined,
                      phone,
                    });
                    setIsGuest(false);
                    if (guestRegisterName.trim()) setName(guestRegisterName.trim());
                    setAskGuestRegister(false);
                    toast({ title: "تم حفظ الحساب", description: "يمكنك تسجيل الدخول بنفس البريد لاحقاً" });
                  } catch (err: any) {
                    toast({
                      title: "تعذر حفظ الحساب",
                      description: translateError(err?.message || String(err)),
                      variant: "destructive",
                    });
                  } finally {
                    setRegisteringGuest(false);
                  }
                }}
              >
                {registeringGuest ? "جاري الحفظ..." : "حفظ الحساب"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    );
  }

  const handleAddressSelected = async (addr: CustomerAddressPayload) => {
    if (addressHasCoords(addr) && !isLocationCovered(addr.lat!, addr.lng!, activeZones)) {
      toast({ title: "خارج نطاق التوصيل", description: OUT_OF_SERVICE_MESSAGE, variant: "destructive" });
      return;
    }
    setSelectedAddress(addr);
    if (addr.national_address) setNationalAddress(addr.national_address);
    setShowMapPicker(false);

    if (user) {
      saveStoredCheckoutAddress(user.id, addr);
    }

    // Persist for guests and registered users so the next checkout in this session keeps the pin.
    if (user && !addr.id) {
      const { count } = await supabase
        .from("user_addresses")
        .select("id", { count: "exact", head: true })
        .eq("user_id", user.id);
      const { data: inserted, error } = await supabase
        .from("user_addresses")
        .insert({
          user_id: user.id,
          label: addr.label,
          address: addr.address,
          lat: addr.lat,
          lng: addr.lng,
          national_address: addr.national_address || null,
          is_default: (count || 0) === 0,
        })
        .select("id, label, address, lat, lng, national_address")
        .maybeSingle();
      if (!error && inserted) {
        setSelectedAddress(inserted as CustomerAddressPayload);
        saveStoredCheckoutAddress(user.id, inserted as CustomerAddressPayload);
        notifyAddressesChanged();
      }
    }
  };

  const handleSelectSavedAddress = (addr: CustomerAddressPayload & { id: string }) => {
    if (addressHasCoords(addr) && !isLocationCovered(addr.lat!, addr.lng!, activeZones)) {
      toast({ title: "خارج نطاق التوصيل", description: OUT_OF_SERVICE_MESSAGE, variant: "destructive" });
      return;
    }
    setSelectedAddress(addr);
    if (user) saveStoredCheckoutAddress(user.id, addr);
    if (addr.national_address) setNationalAddress(normalizeNationalAddress(addr.national_address));
  };

  const placeOrder = async () => {
    if (!selectedBranch || !user) return;

    const effectivePayment =
      !cartSectionRules.allowCash && paymentMethod === "cash" ? "online" : paymentMethod;

    const national = normalizeNationalAddress(nationalAddress || selectedAddress?.national_address || "");
    const hasNational = isValidNationalAddress(national);
    const hasCoords = selectedAddress ? addressHasCoords(selectedAddress) : false;

    setProcessing(true);

    const covered = hasCoords
      ? await checkDeliveryCoverageRpc(
          selectedAddress!.lat!,
          selectedAddress!.lng!,
          selectedBranch.id
        )
      : true;
    if (!covered) {
      setProcessing(false);
      toast({ title: "خارج نطاق التوصيل", description: OUT_OF_SERVICE_MESSAGE, variant: "destructive" });
      return;
    }

    const recaptcha = await verifyRecaptcha("order");
    if (!recaptcha.ok) {
      setProcessing(false);
      toast({ title: "تعذر إكمال التحقق", description: recaptcha.message, variant: "destructive" });
      return;
    }

    const trimmedName = name.trim();
    if (appliedCoupon && couponPreview && "error" in couponPreview) {
      setProcessing(false);
      toast({ title: "القسيمة غير صالحة لهذا الطلب", description: couponPreview.error, variant: "destructive" });
      return;
    }

    const orderPayload = {
      user_id: user.id,
      customer_name: trimmedName || (isGuest ? "ضيف" : trimmedName),
      customer_phone: normalizeSaudiMobile(phone),
      delivery_address: selectedAddress?.address || (hasNational ? `العنوان الوطني: ${national}` : ""),
      delivery_lat: hasCoords ? selectedAddress!.lat : null,
      delivery_lng: hasCoords ? selectedAddress!.lng : null,
      subtotal: totalPrice,
      discount_percent: discountPercent,
      discount_amount: discountAmount,
      delivery_fee: baseDelivery,
      total: Math.max(0, totalPrice - discountAmount - offerDiscount + baseDelivery),
      status: "pending",
      payment_method: effectivePayment === "cash" ? "cash" : "online",
      branch_id: selectedBranch.id,
      national_address: hasNational ? national : null,
      user_coupon_id: userCouponId,
      coupon_code: appliedCoupon?.code || promoCode.trim() || null,
      coupon_discount_amount: couponProductDiscount,
      coupon_delivery_waived: couponDeliveryWaived,
      notes: [
        `وقت التوصيل: ${selectedTime}`,
        `الفرع: ${selectedBranch.name}`,
        ...cartSectionRules.notices.map((n) => `تنبيه: ${n}`),
      ].join(" | "),
    };

    const stockItems = items.map(({ product, quantity }) => ({
      product_id: product.id,
      product_name: product.name,
      product_image: product.image || null,
      unit_price: product.price,
      quantity,
      total_price: product.price * quantity,
      unit: product.unit || null,
    }));

    const { data: stockResult, error: orderError } = await supabase.rpc(
      "create_order_with_stock" as any,
      { p_order: orderPayload, p_items: stockItems },
    );

    const result = stockResult as
      | {
          success?: boolean;
          code?: string;
          order?: { id: string; total?: number; delivery_fee?: number; coupon_discount_amount?: number };
          pricing?: { total?: number; coupon_discount?: number; delivery_fee?: number };
          unavailable?: { id?: string; name?: string; requested?: number; available?: number }[];
        }
      | null;

    if (orderError || !result?.success || !result.order?.id) {
      setProcessing(false);
      const msg = orderError?.message || "";
      if (result?.code === "out_of_stock" || /OUT_OF_STOCK/i.test(msg)) {
        const lines = (result?.unavailable || []).filter((u) => !!u.id) as UnavailableLine[];
        if (lines.length) {
          // Offer in-stock substitutes from the same category/brand instead of a dead end.
          setUnavailableLines(lines);
          setOutOfStockOpen(true);
          return;
        }
        toast({
          title: "كمية غير متوفرة في المخزون",
          description: "بعض المنتجات تجاوزت المخزون المتاح.",
          variant: "destructive",
        });
        return;
      }
      const outOfZone = /خارج نطاق|delivery/i.test(msg);
      toast({
        title: outOfZone ? "خارج نطاق التوصيل" : "حدث خطأ أثناء إنشاء الطلب",
        description: outOfZone ? OUT_OF_SERVICE_MESSAGE : msg || undefined,
        variant: "destructive",
      });
      return;
    }

    const order = result.order;

    // Server-side loyalty redeem after the order id exists (validates balance + caps by merchandise).
    if (loyaltyEligible && loyaltyPointsToRedeem >= loyaltySettings.min_redeem_points) {
      const { error: loyErr } = await (supabase as any).rpc("loyalty_apply_checkout_redeem", {
        p_order_id: order.id,
        p_points: loyaltyPointsToRedeem,
      });
      if (loyErr) {
        toast({
          title: "تعذر استبدال النقاط",
          description: translateError(loyErr.message || "") || "تم إنشاء الطلب بدون خصم الولاء",
          variant: "destructive",
        });
      }
    }

    // Server-side store credit (runs last, on whatever is still payable after coupon + loyalty).
    let creditCoversOrder = false;
    if (storeCreditEligible && storeCreditApplied > 0) {
      const { data: creditRes, error: creditErr } = await (supabase as any).rpc("store_credit_apply_to_order", {
        p_order_id: order.id,
        p_amount: storeCreditApplied,
      });
      if (creditErr) {
        toast({
          title: "تعذر استخدام رصيد المحفظة",
          description: translateError(creditErr.message || "") || "تم إنشاء الطلب بدون خصم الرصيد",
          variant: "destructive",
        });
      } else {
        creditCoversOrder = !!creditRes?.fully_paid;
        setStoreCredit((s) =>
          s ? { ...s, balance: Number(creditRes?.balance_after ?? s.balance) || 0 } : s,
        );
      }
    }

    // Keep profile contact data in sync for next checkout / admin customers list
    if (!isGuest && (trimmedName || phone)) {
      void supabase
        .from("profiles")
        .update({
          ...(trimmedName ? { full_name: trimmedName } : {}),
          ...(phone ? { phone: normalizeSaudiMobile(phone) } : {}),
        } as any)
        .eq("user_id", user.id);
    }

    // Cash on delivery, or an order fully covered by wallet credit → nothing to charge
    if (effectivePayment === "cash" || creditCoversOrder) {
      setOrderId(order.id);
      setSubmitted(true);
      markConverted();
      trackCommerceEvent("purchase", {
        value: Number(order.total ?? total),
        orderId: order.id,
        contentIds: items.map((i) => i.product.id),
      });
      clearCart();
      setProcessing(false);
      toast({ title: "تم إرسال الطلب بنجاح ✅" });
      if (isGuest) setAskGuestRegister(true);
      return;
    }

    // Online payment → Moyasar form. Keep cart until payment succeeds so a failed/cancelled
    // payment does not force empty cart + duplicate pending-looking orders in UX.
    markConverted();
    navigate(`/pay/${order.id}`);
    setProcessing(false);
  };

  const handleSubmit = async () => {
    if (!selectedBranch) {
      toast({ title: "يرجى اختيار الفرع أولاً", variant: "destructive" });
      openPicker();
      return;
    }

    if (totalPrice < minOrder) {
      toast({
        title: "الطلب أقل من الحد الأدنى",
        description: `أقل طلب لهذا الفرع ${minOrder} ر.س`,
        variant: "destructive",
      });
      return;
    }

    if (selectedTime === IMMEDIATE_DELIVERY_LABEL && !isBranchOpenNow(selectedBranch.work_start, selectedBranch.work_end)) {
      toast({
        title: "خارج وقت الدوام",
        description: immediateDeliveryClosedMessage(selectedBranch.work_start, selectedBranch.work_end),
        variant: "destructive",
      });
      return;
    }

    const national = normalizeNationalAddress(nationalAddress || selectedAddress?.national_address || "");
    const hasNational = isValidNationalAddress(national);
    const hasCoords = selectedAddress ? addressHasCoords(selectedAddress) : false;

    if (!selectedTime || (deliveryTimingMode === "later" && selectedTime === IMMEDIATE_DELIVERY_LABEL)) {
      toast({
        title: deliveryTimingMode === "later" ? "يرجى اختيار فترة التوصيل" : "يرجى اختيار وقت التوصيل",
        variant: "destructive",
      });
      return;
    }

    const normalizedPhone = normalizeSaudiMobile(phone);
    if (!isValidSaudiMobile(normalizedPhone)) {
      setPhone(normalizedPhone);
      setEditingPhone(true);
      toast({
        title: "رقم الجوال غير صحيح",
        description: "يجب أن يكون 10 أرقام ويبدأ بـ 05",
        variant: "destructive",
      });
      return;
    }
    if (normalizedPhone !== phone) setPhone(normalizedPhone);

    if (!isGuest && !name.trim()) {
      toast({ title: "يرجى تعبئة الاسم", variant: "destructive" });
      return;
    }

    if (!hasNational && !hasCoords) {
      toast({
        title: "أضف عنوان التوصيل",
        description: "يكفي العنوان الوطني المختصر أو الموقع على الخريطة",
        variant: "destructive",
      });
      return;
    }

    if (national && !hasNational) {
      toast({
        title: "العنوان الوطني المختصر غير صحيح",
        description: "مثال: ANCAW32154",
        variant: "destructive",
      });
      return;
    }

    if (!user) {
      toast({ title: "يرجى تسجيل الدخول أو المتابعة كزائر", variant: "destructive" });
      return;
    }

    if (hasCoords && !isLocationCovered(selectedAddress!.lat!, selectedAddress!.lng!, activeZones)) {
      toast({ title: "خارج نطاق التوصيل", description: OUT_OF_SERVICE_MESSAGE, variant: "destructive" });
      return;
    }

    // First-time phone for registered users: ask to save as default
    if (!isGuest && !savedPhone.trim() && phone.trim()) {
      setAskDefaultPhone(true);
      return;
    }

    if (isGuest && user && isValidSaudiMobile(phone)) {
      await supabase.from("profiles").update({ phone: normalizeSaudiMobile(phone) }).eq("user_id", user.id);
    }

    await placeOrder();
  };

  const savePhoneAsDefault = async (): Promise<boolean> => {
    if (!user) return false;
    const normalizedPhone = normalizeSaudiMobile(phone);
    if (!isValidSaudiMobile(normalizedPhone)) {
      setPhone(normalizedPhone);
      setEditingPhone(true);
      toast({
        title: "رقم الجوال غير صحيح",
        description: "يجب أن يكون 10 أرقام ويبدأ بـ 05",
        variant: "destructive",
      });
      return false;
    }
    const { error } = await supabase
      .from("profiles")
      .update({ phone: normalizedPhone })
      .eq("user_id", user.id);
    if (error) {
      toast({ title: "تعذر حفظ الرقم", description: error.message, variant: "destructive" });
      return false;
    }
    setPhone(normalizedPhone);
    setSavedPhone(normalizedPhone);
    setEditingPhone(false);
    toast({ title: "تم اعتماد الرقم كافتراضي" });
    return true;
  };

  return (
    <div className="min-h-screen flex flex-col" dir="rtl">
      <Header />
      <AlertDialog open={askDefaultPhone} onOpenChange={setAskDefaultPhone}>
        <AlertDialogContent dir="rtl">
          <AlertDialogHeader>
            <AlertDialogTitle>اعتماد رقم الجوال؟</AlertDialogTitle>
            <AlertDialogDescription>
              هل تريد اعتماد الرقم{" "}
              <span className="font-semibold text-foreground" dir="ltr">{phone}</span>
              {" "}كرقم افتراضي في حسابك حتى لا يُطلب منك في كل مرة؟
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="gap-2 sm:gap-0">
            <AlertDialogCancel
              disabled={processing}
              onClick={() => {
                setAskDefaultPhone(false);
                void placeOrder();
              }}
            >
              لا، لهذه المرة فقط
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={processing}
              onClick={async (e) => {
                e.preventDefault();
                const saved = await savePhoneAsDefault();
                if (!saved) return;
                setAskDefaultPhone(false);
                await placeOrder();
              }}
            >
              نعم، احفظه
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <main className="flex-1 container py-6">
        <h1 className="font-heading font-bold text-2xl mb-6">إتمام الطلب</h1>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 space-y-6">
            {/* Delivery info */}
            <div className="bg-card rounded-xl border p-6">
              <h3 className="font-heading font-semibold text-lg mb-4 flex items-center gap-2">
                <MapPin className="h-5 w-5 text-primary" />
                معلومات التوصيل
              </h3>
              <div className="space-y-4">
                <div>
                  <label className="text-sm font-medium mb-1.5 block">
                    {isGuest ? "اسم العميل" : "الاسم الكامل"}
                  </label>
                  {isGuest ? (
                    <div className="p-3 rounded-lg border bg-muted/30">
                      <p className="font-semibold text-sm">{name || "ضيف"}</p>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        يظهر للمناديب والإدارة بهذا الاسم المميّز — الاسم الحقيقي غير مطلوب للضيف
                      </p>
                    </div>
                  ) : (
                    <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="أدخل اسمك" />
                  )}
                </div>
                <div>
                  <label className="text-sm font-medium mb-1.5 block">رقم الجوال</label>
                  {savedPhone && !editingPhone ? (
                    <div className="flex items-center justify-between gap-2 p-3 rounded-lg border bg-muted/30">
                      <div className="flex flex-col">
                        <span className="font-semibold text-sm" dir="ltr">{phone}</span>
                        <span className="text-xs text-muted-foreground">الرقم المسجل في حسابك</span>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setEditingPhone(true)}
                        className="text-xs gap-1"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        تغيير لهذا الطلب
                      </Button>
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      <Input
                        value={phone}
                        onChange={(e) => setPhone(normalizeSaudiMobile(e.target.value))}
                        placeholder="05XXXXXXXX"
                        inputMode="numeric"
                        autoComplete="tel-national"
                        maxLength={10}
                        required
                        aria-invalid={phone.length > 0 && !isValidSaudiMobile(phone)}
                        dir="ltr"
                        className="text-right"
                      />
                      <p className={`text-xs ${phone.length > 0 && !isValidSaudiMobile(phone) ? "text-destructive" : "text-muted-foreground"}`}>
                        إلزامي: 10 أرقام ويبدأ بـ 05
                      </p>
                      {savedPhone && (
                        <button
                          type="button"
                          onClick={() => { setPhone(normalizeSaudiMobile(savedPhone)); setEditingPhone(false); }}
                          className="text-xs text-primary hover:underline"
                        >
                          ↩ العودة للرقم المسجل ({savedPhone})
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Branch */}
            <div className="bg-card rounded-xl border p-6">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm text-muted-foreground">الفرع</p>
                  <p className="font-semibold">{selectedBranch.name}</p>
                  <p className="text-xs text-muted-foreground">{selectedBranch.city}</p>
                </div>
                <Button type="button" variant="outline" size="sm" onClick={openPicker}>
                  تغيير الفرع
                </Button>
              </div>
            </div>

            {/* Address selection */}
            <div className="bg-card rounded-xl border p-6">
              <h3 className="font-heading font-semibold text-lg mb-4 flex items-center gap-2">
                <MapPin className="h-5 w-5 text-primary" />
                عنوان التوصيل
              </h3>

              {selectedAddress && !showMapPicker ? (
                <div className="space-y-3">
                  <div className="p-4 rounded-xl border-2 border-primary bg-primary/5">
                    <p className="font-semibold text-sm">{formatAddressLabel(selectedAddress.label)}</p>
                    <p className="text-sm text-muted-foreground mt-1">{selectedAddress.address}</p>
                    {selectedAddress.national_address && (
                      <p className="text-xs font-mono mt-1" dir="ltr">{selectedAddress.national_address}</p>
                    )}
                  </div>
                  <Button variant="outline" size="sm" onClick={() => { setSelectedAddress(null); setShowMapPicker(false); }}>
                    تغيير العنوان
                  </Button>
                </div>
              ) : showMapPicker ? (
                <AddressMapPicker onAddressSelected={handleAddressSelected} />
              ) : (
                <div className="space-y-3">
                  {user && !isGuest && (
                    <SavedAddresses
                      onSelect={handleSelectSavedAddress}
                      onAddNew={() => setShowMapPicker(true)}
                      selectedId={selectedAddress?.id}
                    />
                  )}
                  {(!user || isGuest) && (
                    <>
                      {isGuest && (
                        <p className="text-xs text-muted-foreground">
                          العنوان إلزامي للضيف حتى يصل المندوب إليك.
                        </p>
                      )}
                      <Button type="button" className="w-full" onClick={() => setShowMapPicker(true)}>
                        تحديد عنوان التوصيل على الخريطة
                      </Button>
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Delivery time */}
            <div className="bg-card rounded-xl border p-6">
              <h3 className="font-heading font-semibold text-lg mb-4 flex items-center gap-2">
                <Clock className="h-5 w-5 text-primary" />
                وقت التوصيل
              </h3>
              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => {
                    if (!canDeliverNow) {
                      toast({
                        title: "خارج وقت الدوام",
                        description: immediateDeliveryClosedMessage(
                          selectedBranch?.work_start,
                          selectedBranch?.work_end,
                        ),
                        variant: "destructive",
                      });
                      setDeliveryTimingMode("later");
                      if (selectedTime === IMMEDIATE_DELIVERY_LABEL) setSelectedTime("");
                      return;
                    }
                    setDeliveryTimingMode("now");
                    setSelectedTime(IMMEDIATE_DELIVERY_LABEL);
                  }}
                  className={`p-4 rounded-lg border-2 text-right transition-all flex items-center gap-3 ${
                    deliveryTimingMode === "now" && selectedTime === IMMEDIATE_DELIVERY_LABEL
                      ? "border-primary bg-primary/5"
                      : canDeliverNow
                        ? "hover:border-primary/30"
                        : "opacity-60 hover:border-primary/30"
                  }`}
                >
                  <Clock className="h-6 w-6 text-primary shrink-0" />
                  <div>
                    <p className="font-semibold text-sm">الآن</p>
                    <p className="text-xs text-muted-foreground">في أقرب وقت</p>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDeliveryTimingMode("later");
                    if (selectedTime === IMMEDIATE_DELIVERY_LABEL) setSelectedTime("");
                  }}
                  className={`p-4 rounded-lg border-2 text-right transition-all flex items-center gap-3 ${
                    deliveryTimingMode === "later"
                      ? "border-primary bg-primary/5"
                      : "hover:border-primary/30"
                  }`}
                >
                  <CalendarClock className="h-6 w-6 text-primary shrink-0" />
                  <div>
                    <p className="font-semibold text-sm">لاحقاً</p>
                    <p className="text-xs text-muted-foreground">اختر فترة التوصيل</p>
                  </div>
                </button>
              </div>

              {deliveryTimingMode === "later" && (
                <div className="mt-4 space-y-2">
                  <p className="text-xs text-muted-foreground">اختر فترة التوصيل المناسبة:</p>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    {scheduledDeliveryTimes.map((time) => (
                      <button
                        key={time}
                        type="button"
                        onClick={() => setSelectedTime(time)}
                        className={`p-3 rounded-lg border text-sm font-medium transition-all ${
                          selectedTime === time
                            ? "border-primary bg-primary/5 text-primary"
                            : "hover:border-primary/30"
                        }`}
                      >
                        {time}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Section notices */}
            {cartSectionRules.notices.length > 0 && (
              <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 space-y-2">
                <h3 className="font-heading font-semibold text-sm flex items-center gap-2 text-amber-900">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  تنبيهات قبل تأكيد الطلب
                </h3>
                <ul className="space-y-1.5 text-sm text-amber-900/90 list-disc list-inside">
                  {cartSectionRules.notices.map((note, i) => (
                    <li key={i}>{note}</li>
                  ))}
                </ul>
              </div>
            )}

            {/* Payment method */}
            <div className="bg-card rounded-xl border p-6">
              <h3 className="font-heading font-semibold text-lg mb-4 flex items-center gap-2">
                <CreditCard className="h-5 w-5 text-primary" />
                طريقة الدفع
              </h3>
              {!cartSectionRules.allowCash && (
                <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3">
                  سلة التسوق تتضمن منتجات تتطلب الدفع الإلكتروني — الدفع عند الاستلام غير متاح
                </p>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  disabled={!cartSectionRules.allowCash}
                  onClick={() => cartSectionRules.allowCash && setPaymentMethod("cash")}
                  className={`p-4 rounded-lg border-2 text-right transition-all flex items-center gap-3 ${
                    !cartSectionRules.allowCash
                      ? "opacity-50 cursor-not-allowed border-border bg-muted/20"
                      : paymentMethod === "cash"
                      ? "border-primary bg-primary/5"
                      : "hover:border-primary/30"
                  }`}
                  title={!cartSectionRules.allowCash ? "الدفع الإلكتروني إلزامي لهذا الطلب" : ""}
                >
                  <Banknote className={`h-6 w-6 ${cartSectionRules.allowCash ? "text-primary" : "text-muted-foreground"}`} />
                  <div>
                    <p className={`font-semibold text-sm ${cartSectionRules.allowCash ? "" : "text-muted-foreground"}`}>
                      الدفع عند الاستلام
                    </p>
                    <p className="text-xs text-muted-foreground">نقداً للمندوب</p>
                  </div>
                </button>
                <button
                  type="button"
                  disabled={!ONLINE_PAYMENT_ENABLED}
                  onClick={() => ONLINE_PAYMENT_ENABLED && setPaymentMethod("online")}
                  className={`p-4 rounded-lg border-2 text-right transition-all flex items-center gap-3 relative ${
                    !ONLINE_PAYMENT_ENABLED
                      ? "opacity-50 cursor-not-allowed border-border bg-muted/20"
                      : paymentMethod === "online"
                      ? "border-primary bg-primary/5"
                      : "hover:border-primary/30"
                  }`}
                  title={!ONLINE_PAYMENT_ENABLED ? "قريباً - قيد إجراءات الترخيص" : ""}
                >
                  <CreditCard className={`h-6 w-6 ${ONLINE_PAYMENT_ENABLED ? "text-primary" : "text-muted-foreground"}`} />
                  <div className="flex-1">
                    <div className="flex items-center gap-2">
                      <p className={`font-semibold text-sm ${ONLINE_PAYMENT_ENABLED ? "" : "text-muted-foreground"}`}>دفع إلكتروني</p>
                      {!ONLINE_PAYMENT_ENABLED && (
                        <span className="text-[10px] bg-amber-100 text-amber-700 px-1.5 py-0.5 rounded-full font-bold flex items-center gap-1">
                          <Lock className="h-2.5 w-2.5" />
                          قريباً
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">مدى · فيزا · STC Pay · أبل باي على آيفون</p>
                  </div>
                </button>
              </div>
            </div>
          </div>

          {/* Summary */}
          <div className="bg-card rounded-xl border p-6 h-fit sticky top-32">
            <h3 className="font-heading font-bold text-lg mb-4">ملخص الطلب</h3>
            <div className="space-y-2 text-sm mb-4">
              {items.map(({ product, quantity }) => (
                <div key={product.id} className="flex justify-between">
                  <span className="text-muted-foreground">{product.name} × {quantity}</span>
                  <span>{(product.price * quantity).toFixed(1)} ر.س</span>
                </div>
              ))}
            </div>
            <div className="mb-4 space-y-2">
              <Label htmlFor="promo-code" className="text-sm">كود خصم / قسيمة</Label>
              <div className="flex gap-2">
                <Input
                  id="promo-code"
                  value={promoCode}
                  onChange={(e) => setPromoCode(e.target.value.toUpperCase())}
                  placeholder="مثال: SANAM10"
                  disabled={!!appliedCoupon}
                  dir="ltr"
                  className="text-sm"
                />
                {appliedCoupon ? (
                  <Button type="button" variant="outline" onClick={clearCoupon}>
                    إزالة
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={applyingCode || !promoCode.trim()}
                    onClick={() => void applyPromoCode()}
                  >
                    {applyingCode ? <Loader2 className="h-4 w-4 animate-spin" /> : "تطبيق"}
                  </Button>
                )}
              </div>
              {appliedCoupon ? (
                <p className="text-xs text-green-700">
                  {appliedCoupon.title} · {formatCouponBenefit(appliedCoupon, "ar")}
                  {appliedCoupon.code ? ` (${appliedCoupon.code})` : ""}
                </p>
              ) : null}
              {couponPreview && "error" in couponPreview ? (
                <p className="text-xs text-destructive">{couponPreview.error}</p>
              ) : null}
            </div>
            {loyaltyEligible && (
              <div className="space-y-2 mb-4">
                <Label className="text-sm flex items-center gap-1.5">
                  <Gift className="h-3.5 w-3.5" />
                  نقاط الولاء
                  <span className="text-muted-foreground font-normal" dir="ltr">
                    ({formatPoints(loyaltyBalance)} متاحة)
                  </span>
                </Label>
                <div className="flex gap-2">
                  <Input
                    type="number"
                    min={loyaltySettings.min_redeem_points}
                    max={maxRedeemPoints}
                    step={1}
                    value={loyaltyPointsInput}
                    onChange={(e) => setLoyaltyPointsInput(e.target.value)}
                    placeholder={`الحد الأدنى ${loyaltySettings.min_redeem_points}`}
                    dir="ltr"
                    disabled={loyaltyPointsToRedeem > 0}
                  />
                  {loyaltyPointsToRedeem > 0 ? (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        setLoyaltyPointsToRedeem(0);
                        setLoyaltyPointsInput("");
                      }}
                    >
                      إزالة
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => {
                        const n = Math.floor(Number(loyaltyPointsInput) || 0);
                        if (n < loyaltySettings.min_redeem_points) {
                          toast({
                            title: `الحد الأدنى ${loyaltySettings.min_redeem_points} نقطة`,
                            variant: "destructive",
                          });
                          return;
                        }
                        if (n > maxRedeemPoints) {
                          toast({
                            title: "تجاوز الحد المسموح",
                            description: `أقصى استبدال لهذا الطلب ${formatPoints(maxRedeemPoints)} نقطة`,
                            variant: "destructive",
                          });
                          return;
                        }
                        setLoyaltyPointsToRedeem(n);
                      }}
                      disabled={!loyaltyPointsInput.trim() || maxRedeemPoints < loyaltySettings.min_redeem_points}
                    >
                      تطبيق
                    </Button>
                  )}
                </div>
                {loyaltyPointsToRedeem > 0 && (
                  <p className="text-xs text-emerald-700">
                    استبدال {formatPoints(loyaltyPointsToRedeem)} نقطة ≈ خصم {loyaltyDiscountPreview.toFixed(2)} ر.س (يُخصم من الخادم بعد إنشاء الطلب)
                  </p>
                )}
              </div>
            )}
            {storeCreditEligible && (
              <div className="space-y-2 mb-4">
                <Label className="text-sm flex items-center gap-1.5">
                  <Wallet className="h-3.5 w-3.5" />
                  رصيد المحفظة
                  <span className="text-muted-foreground font-normal" dir="ltr">
                    ({formatSar(storeCredit?.balance)} ر.س)
                  </span>
                </Label>
                <div className="flex gap-2">
                  <Input
                    type="number"
                    min={0}
                    max={maxStoreCredit}
                    step={0.5}
                    value={storeCreditInput}
                    onChange={(e) => setStoreCreditInput(e.target.value)}
                    placeholder={`حتى ${formatSar(maxStoreCredit)} ر.س`}
                    dir="ltr"
                    disabled={storeCreditToApply > 0}
                  />
                  {storeCreditToApply > 0 ? (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        setStoreCreditToApply(0);
                        setStoreCreditInput("");
                      }}
                    >
                      إزالة
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => {
                        const raw = Number(storeCreditInput);
                        const amount = Math.round((Number.isFinite(raw) && raw > 0 ? raw : maxStoreCredit) * 100) / 100;
                        if (amount <= 0) {
                          toast({ title: "أدخل مبلغاً صحيحاً", variant: "destructive" });
                          return;
                        }
                        const capped = Math.min(amount, maxStoreCredit);
                        setStoreCreditToApply(capped);
                        setStoreCreditInput(formatSar(capped));
                      }}
                      disabled={maxStoreCredit <= 0}
                    >
                      استخدام
                    </Button>
                  )}
                </div>
                <p className="text-[11px] text-muted-foreground">
                  رصيد استرداد يمكنك استخدامه اختيارياً، ويُخصم من الخادم بعد إنشاء الطلب.
                </p>
              </div>
            )}
            <div className="border-t pt-3 space-y-2 text-sm">
              <div className="flex justify-between">
                <span className="text-muted-foreground">المجموع</span>
                <span>{netSubtotal.toFixed(2)} ر.س</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">ضريبة القيمة المضافة (15%)</span>
                <span>{vatAmount.toFixed(2)} ر.س</span>
              </div>
              {discountAmount > 0 && (
                <div className="flex justify-between text-green-600">
                  <span>خصم العميل ({discountPercent}%)</span>
                  <span>−{discountAmount.toFixed(2)} ر.س</span>
                </div>
              )}
              {offerDiscount > 0 && (
                <div className="flex justify-between text-green-600">
                  <span>عروض الكمية</span>
                  <span>−{offerDiscount.toFixed(2)} ر.س</span>
                </div>
              )}
              {couponProductDiscount > 0 && (
                <div className="flex justify-between text-green-600">
                  <span>خصم القسيمة{appliedCoupon?.code ? ` (${appliedCoupon.code})` : ""}</span>
                  <span>−{couponProductDiscount.toFixed(2)} ر.س</span>
                </div>
              )}
              {loyaltyDiscountPreview > 0 && (
                <div className="flex justify-between text-green-600">
                  <span>خصم نقاط الولاء ({formatPoints(loyaltyPointsToRedeem)})</span>
                  <span>−{loyaltyDiscountPreview.toFixed(2)} ر.س</span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-muted-foreground">
                  التوصيل
                  {couponDeliveryWaived > 0 ? (
                    <span className="text-[11px] text-green-600 block">مجاني (قسيمة)</span>
                  ) : distanceKm != null && delivery > 0 ? (
                    <span className="text-[11px] text-muted-foreground/80 block">~{distanceKm.toFixed(1)} كم من الفرع</span>
                  ) : null}
                </span>
                <span className={delivery === 0 ? "text-green-500" : ""}>{delivery === 0 ? "مجاني" : `${delivery} ر.س`}</span>
              </div>
              {storeCreditApplied > 0 && (
                <div className="flex justify-between text-green-600">
                  <span>رصيد المحفظة</span>
                  <span>−{formatSar(storeCreditApplied)} ر.س</span>
                </div>
              )}
              <div className="flex justify-between font-heading font-bold text-lg pt-2 border-t">
                <span>الإجمالي</span>
                <span className="text-primary">{total.toFixed(2)} ر.س</span>
              </div>
            </div>
            <Button className="w-full mt-4" size="lg" onClick={handleSubmit} disabled={processing || totalPrice < minOrder}>
              {processing ? <><Loader2 className="h-4 w-4 ml-2 animate-spin" /> جاري المعالجة...</> :
                totalPrice < minOrder ? `أقل طلب ${minOrder} ر.س` :
                paymentMethod === "online" && total > 0 ? "متابعة للدفع" : "تأكيد الطلب"}
            </Button>
            <Link to="/cart">
              <Button variant="outline" className="w-full mt-2" size="lg">
                <ShoppingCart className="h-4 w-4 ml-2" />
                تعديل السلة
              </Button>
            </Link>
            <Link to="/">
              <Button variant="ghost" className="w-full mt-1 text-muted-foreground" size="lg">
                <ArrowRight className="h-4 w-4 ml-2" />
                متابعة التسوق
              </Button>
            </Link>
          </div>
        </div>
      </main>
      <OutOfStockDialog
        open={outOfStockOpen}
        onOpenChange={setOutOfStockOpen}
        lines={unavailableLines}
        branchId={selectedBranch?.id ?? null}
        onReplace={replaceCartLine}
        onRemove={removeCartLine}
      />
    </div>
  );
};

export default CheckoutPage;
