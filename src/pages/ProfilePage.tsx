import { useState, useEffect } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { User, Package, MapPin, Mail, Save, Loader2, AlertTriangle, ShoppingCart, Settings, LogOut, Plus, Pencil, X, KeyRound, FileText, Gift, Wallet } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "sonner";
import Header from "@/components/layout/Header";
import Footer from "@/components/layout/Footer";
import AddressMapPicker from "@/components/address/AddressMapPicker";
import SavedAddresses from "@/components/address/SavedAddresses";
import { useLanguage } from "@/contexts/LanguageContext";
import { notifyAddressesChanged } from "@/lib/branch";
import { translateError } from "@/lib/error-messages";
import { openOrderInvoice } from "@/lib/order-invoice";
import { formatPoints, parseLoyaltySettings, pointsToSar } from "@/lib/loyalty";
import PrivacyAccountControls from "@/components/privacy/PrivacyAccountControls";
import ReorderButton from "@/components/orders/ReorderButton";
import StoreCreditPanel from "@/components/wallet/StoreCreditPanel";
import { formatSar, parseStoreCreditSummary, type StoreCreditSummary } from "@/lib/store-credit";

const PROFILE_TABS = new Set(["profile", "addresses", "orders", "wallet", "settings"]);
const profileTabTriggerClass =
  "group relative flex aspect-square h-auto w-full flex-col items-center justify-center gap-2.5 rounded-2xl border border-border/70 bg-card px-3 py-4 text-sm font-semibold text-muted-foreground shadow-sm transition-all hover:border-primary/30 hover:bg-primary/5 hover:text-foreground data-[state=active]:border-primary data-[state=active]:bg-primary/10 data-[state=active]:text-primary data-[state=active]:shadow-md data-[state=active]:ring-2 data-[state=active]:ring-primary/20";

const statusMap: Record<string, { label: string; labelEn: string; color: string }> = {
  pending: { label: "قيد الانتظار", labelEn: "Pending", color: "bg-yellow-100 text-yellow-800" },
  assigned: { label: "تم التعيين", labelEn: "Assigned", color: "bg-blue-100 text-blue-800" },
  preparing: { label: "جاري التحضير", labelEn: "Preparing", color: "bg-orange-100 text-orange-800" },
  ready: { label: "جاهز للتوصيل", labelEn: "Ready", color: "bg-teal-100 text-teal-800" },
  on_the_way: { label: "في الطريق", labelEn: "On the Way", color: "bg-purple-100 text-purple-800" },
  delivered: { label: "تم التوصيل", labelEn: "Delivered", color: "bg-green-100 text-green-800" },
  cancelled: { label: "ملغي", labelEn: "Cancelled", color: "bg-red-100 text-red-800" },
};

const ProfilePage = () => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { t, lang } = useLanguage();
  const [user, setUser] = useState<any>(null);
  const [profile, setProfile] = useState<any>(null);
  const [orders, setOrders] = useState<any[]>([]);
  const [ordersError, setOrdersError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const tabFromUrl = searchParams.get("tab");
  const activeTab = tabFromUrl && PROFILE_TABS.has(tabFromUrl) ? tabFromUrl : "profile";

  // Active orders live on /orders (storefront), not under حسابي.
  useEffect(() => {
    if (tabFromUrl === "orders") navigate("/orders", { replace: true });
  }, [tabFromUrl, navigate]);

  const [form, setForm] = useState({ full_name: "", phone: "", address: "", city: "" });
  const [editingProfile, setEditingProfile] = useState(false);
  const [cancelOrderId, setCancelOrderId] = useState<string | null>(null);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelling, setCancelling] = useState(false);
  const [showAddAddress, setShowAddAddress] = useState(false);
  const [addressesRefreshKey, setAddressesRefreshKey] = useState(0);
  const [showPasswordForm, setShowPasswordForm] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [savingPassword, setSavingPassword] = useState(false);
  const [loyaltyBalance, setLoyaltyBalance] = useState<number | null>(null);
  const [loyaltyEnabled, setLoyaltyEnabled] = useState(false);
  const [loyaltySarPerPoint, setLoyaltySarPerPoint] = useState(0.01);
  const [storeCredit, setStoreCredit] = useState<StoreCreditSummary | null>(null);

  const setActiveTab = (tab: string) => {
    const next = new URLSearchParams(searchParams);
    if (tab === "profile") next.delete("tab");
    else next.set("tab", tab);
    setSearchParams(next, { replace: true });
  };

  const handleLogout = async () => {
    await supabase.auth.signOut();
    toast.success(t("تم تسجيل الخروج", "Signed out"));
    navigate("/auth", { replace: true });
  };

  const needsCurrentPassword = Boolean(
    user?.identities?.some((i: { provider?: string }) => i.provider === "email") ||
      user?.app_metadata?.provider === "email" ||
      (Array.isArray(user?.app_metadata?.providers) && user.app_metadata.providers.includes("email"))
  );

  const handleChangePassword = async () => {
    if (newPassword.length < 6) {
      toast.error(t("يجب أن تكون كلمة المرور 6 أحرف على الأقل", "Password must be at least 6 characters"));
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error(t("كلمتا المرور غير متطابقتين", "Passwords do not match"));
      return;
    }
    if (needsCurrentPassword && !currentPassword) {
      toast.error(t("أدخل كلمة المرور الحالية", "Enter your current password"));
      return;
    }
    if (!user?.email) {
      toast.error(t("لا يمكن تغيير كلمة المرور لهذا الحساب", "Password cannot be changed for this account"));
      return;
    }
    setSavingPassword(true);
    try {
      if (needsCurrentPassword) {
        const { error: reauth } = await supabase.auth.signInWithPassword({
          email: user.email,
          password: currentPassword,
        });
        if (reauth) throw reauth;
      }
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) throw error;
      toast.success(t("تم تحديث كلمة المرور بنجاح", "Password updated successfully"));
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setShowPasswordForm(false);
    } catch (e: any) {
      toast.error(translateError(e?.message || String(e)));
    } finally {
      setSavingPassword(false);
    }
  };

  useEffect(() => {
    const init = async () => {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) { navigate("/auth"); return; }
      setUser(session.user);

      const [profileRes, ordersRes, loyaltyAccRes, loyaltySettingsRes, storeCreditRes] = await Promise.all([
        supabase.from("profiles").select("*").eq("user_id", session.user.id).maybeSingle(),
        supabase.from("orders").select("*, order_items(*)").eq("user_id", session.user.id).order("created_at", { ascending: false }),
        (supabase as any).from("loyalty_accounts").select("points_balance").eq("user_id", session.user.id).maybeSingle(),
        supabase.from("store_settings").select("value").eq("key", "loyalty").maybeSingle(),
        (supabase as any).rpc("store_credit_get_summary", { p_user_id: null }),
      ]);

      const loyaltySettings = parseLoyaltySettings(loyaltySettingsRes.data?.value);
      const isGuestProfile = Boolean((profileRes.data as any)?.is_guest);
      setStoreCredit(isGuestProfile ? null : parseStoreCreditSummary(storeCreditRes.data));
      setLoyaltyEnabled(Boolean(loyaltySettings.is_enabled && !isGuestProfile));
      setLoyaltySarPerPoint(Number(loyaltySettings.sar_per_point_redeem) || 0.01);
      setLoyaltyBalance(isGuestProfile ? null : Number((loyaltyAccRes.data as any)?.points_balance ?? 0) || 0);

      if (profileRes.data) {
        setProfile(profileRes.data);
        setForm({
          full_name: profileRes.data.full_name || session.user.user_metadata?.full_name || "",
          phone: profileRes.data.phone || session.user.user_metadata?.phone || "",
          address: profileRes.data.address || "",
          city: profileRes.data.city || "",
        });
      } else {
        setForm(f => ({ ...f, full_name: session.user.user_metadata?.full_name || "" }));
      }
      if (ordersRes.error) {
        console.error("orders fetch failed", ordersRes.error);
        setOrders([]);
        setOrdersError(ordersRes.error.message || "orders_fetch_failed");
      } else {
        setOrders(ordersRes.data || []);
        setOrdersError(null);
      }
      setLoading(false);
    };
    init();
  }, [navigate]);

  const handleSave = async () => {
    if (!user) return;
    setSaving(true);
    const { error } = await supabase.from("profiles").update(form).eq("user_id", user.id);
    if (error) {
      toast.error("فشل الحفظ: " + error.message);
    } else {
      setProfile((p: any) => ({ ...(p || {}), ...form }));
      setEditingProfile(false);
      toast.success(t("تم حفظ البيانات بنجاح", "Profile saved successfully"));
    }
    setSaving(false);
  };

  const handleCancelOrder = async () => {
    if (!cancelOrderId || !cancelReason.trim()) {
      toast.error(t("يرجى كتابة سبب الإلغاء", "Please provide a cancellation reason"));
      return;
    }
    setCancelling(true);
    const { data, error } = await supabase.rpc("request_order_cancel" as any, {
      p_order_id: cancelOrderId,
      p_reason: cancelReason.trim(),
    });
    const result = data as { success?: boolean; code?: string } | null;
    if (error || !result?.success) {
      const code = result?.code || error?.message || "";
      toast.error(
        code === "not_allowed"
          ? t("لا يمكن إلغاء هذا الطلب في حالته الحالية", "This order cannot be cancelled in its current status")
          : t("فشل إلغاء الطلب", "Failed to cancel order"),
      );
    } else {
      toast.success(t("تم إرسال طلب الإلغاء", "Cancellation request submitted"));
      setOrders((prev) =>
        prev.map((o) =>
          o.id === cancelOrderId ? { ...o, status: "cancelled", notes: cancelReason } : o,
        ),
      );
    }
    setCancelOrderId(null);
    setCancelReason("");
    setCancelling(false);
  };

  if (loading) {
    return (
      <div className="min-h-screen flex flex-col">
        <Header />
        <main className="flex-1 container py-8 space-y-4">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="h-64 w-full" />
        </main>
        <Footer />
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col" dir={lang === "ar" ? "rtl" : "ltr"}>
      <Header />
      <main className="flex-1 container py-6 max-w-3xl">
        <h1 className="font-heading font-bold text-2xl mb-6 flex items-center gap-2">
          <User className="h-6 w-6 text-primary" />
          {t("حسابي", "My Account")}
        </h1>

        <Tabs
          value={activeTab}
          onValueChange={setActiveTab}
          className="space-y-4"
          dir={lang === "ar" ? "rtl" : "ltr"}
        >
          <TabsList className="!grid h-auto w-full grid-cols-2 gap-3 bg-transparent p-0 text-muted-foreground">
            <TabsTrigger value="profile" className={profileTabTriggerClass}>
              <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-muted/80 text-current transition-colors group-data-[state=active]:bg-primary group-data-[state=active]:text-primary-foreground">
                <User className="h-6 w-6" aria-hidden />
              </span>
              <span>{t("حسابي", "Profile")}</span>
            </TabsTrigger>
            <TabsTrigger value="addresses" className={profileTabTriggerClass}>
              <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-muted/80 text-current transition-colors group-data-[state=active]:bg-primary group-data-[state=active]:text-primary-foreground">
                <MapPin className="h-6 w-6" aria-hidden />
              </span>
              <span>{t("عناويني", "Addresses")}</span>
            </TabsTrigger>
            <TabsTrigger value="orders" className={profileTabTriggerClass}>
              <span className="relative flex h-12 w-12 items-center justify-center rounded-2xl bg-muted/80 text-current transition-colors group-data-[state=active]:bg-primary group-data-[state=active]:text-primary-foreground">
                <Package className="h-6 w-6" aria-hidden />
                {orders.length > 0 && (
                  <span className="absolute -end-1 -top-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground ring-2 ring-background">
                    {orders.length > 99 ? "99+" : orders.length}
                  </span>
                )}
              </span>
              <span>{t("طلباتي", "Orders")}</span>
            </TabsTrigger>
            {storeCredit?.is_enabled && (
              <TabsTrigger value="wallet" className={profileTabTriggerClass}>
                <span className="relative flex h-12 w-12 items-center justify-center rounded-2xl bg-muted/80 text-current transition-colors group-data-[state=active]:bg-primary group-data-[state=active]:text-primary-foreground">
                  <Wallet className="h-6 w-6" aria-hidden />
                </span>
                <span>
                  {t("المحفظة", "Wallet")}
                  {(storeCredit?.balance || 0) > 0 && (
                    <span className="block text-[11px] font-normal text-muted-foreground" dir="ltr">
                      {formatSar(storeCredit?.balance)} {t("ر.س", "SAR")}
                    </span>
                  )}
                </span>
              </TabsTrigger>
            )}
            <TabsTrigger value="settings" className={profileTabTriggerClass}>
              <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-muted/80 text-current transition-colors group-data-[state=active]:bg-primary group-data-[state=active]:text-primary-foreground">
                <Settings className="h-6 w-6" aria-hidden />
              </span>
              <span>{t("إعدادات", "Settings")}</span>
            </TabsTrigger>
          </TabsList>

          {/* Profile Tab */}
          <TabsContent value="profile">
            {loyaltyEnabled && loyaltyBalance != null && (
              <Card className="mb-4 border-primary/20 bg-primary/5">
                <CardContent className="py-4 flex items-center gap-3">
                  <div className="rounded-full bg-primary/10 p-2.5">
                    <Gift className="h-5 w-5 text-primary" />
                  </div>
                  <div className="flex-1">
                    <p className="text-sm text-muted-foreground">{t("رصيد نقاط الولاء", "Loyalty points")}</p>
                    <p className="font-heading font-bold text-xl" dir="ltr">
                      {formatPoints(loyaltyBalance)}
                      <span className="text-sm font-normal text-muted-foreground ms-2">
                        ≈ {pointsToSar(loyaltyBalance, { sar_per_point_redeem: loyaltySarPerPoint }).toFixed(2)} {t("ر.س", "SAR")}
                      </span>
                    </p>
                  </div>
                </CardContent>
              </Card>
            )}
            <Card>
              <CardHeader>
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="text-lg text-start">{t("البيانات الشخصية", "Personal Info")}</CardTitle>
                  {!editingProfile && (
                    <button
                      type="button"
                      onClick={() => setEditingProfile(true)}
                      className="shrink-0 rounded-full p-2 text-muted-foreground hover:bg-muted hover:text-primary transition-colors"
                      aria-label={t("تعديل", "Edit")}
                    >
                      <Pencil className="h-4 w-4" />
                    </button>
                  )}
                </div>
              </CardHeader>
              <CardContent className="space-y-4" dir={lang === "ar" ? "rtl" : "ltr"}>
                {editingProfile ? (
                  <>
                    <div className="rounded-xl border bg-muted/30 px-3 py-2.5">
                      <p className="text-xs text-muted-foreground">{t("البريد الإلكتروني", "Email")}</p>
                      <div className="mt-1 flex items-center gap-2 text-sm text-muted-foreground">
                        <Mail className="h-4 w-4 shrink-0" />
                        <span dir="ltr" className="min-w-0 flex-1 truncate text-start">
                          {user?.email}
                        </span>
                      </div>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <Label className="text-start block">{t("الاسم الكامل", "Full Name")}</Label>
                        <Input
                          value={form.full_name}
                          onChange={(e) => setForm((f) => ({ ...f, full_name: e.target.value }))}
                          className="mt-1 text-start"
                          dir={lang === "ar" ? "rtl" : "ltr"}
                        />
                      </div>
                      <div>
                        <Label className="text-start block">{t("رقم الجوال", "Phone")}</Label>
                        <Input
                          value={form.phone}
                          onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))}
                          placeholder="05xxxxxxxx"
                          dir="ltr"
                          className={`mt-1 ${lang === "ar" ? "text-right" : "text-left"}`}
                        />
                      </div>
                      <div className="sm:col-span-2">
                        <Label className="text-start block">{t("المدينة", "City")}</Label>
                        <select
                          dir={lang === "ar" ? "rtl" : "ltr"}
                          value={form.city === "Makkah" || form.city === "مكة المكرمة" ? "مكة المكرمة" : form.city === "Riyadh" || form.city === "الرياض" ? "الرياض" : form.city}
                          onChange={(e) => setForm((f) => ({ ...f, city: e.target.value }))}
                          className="mt-1 flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-start"
                        >
                          <option value="مكة المكرمة">{t("مكة المكرمة", "Makkah")}</option>
                          <option value="الرياض">{t("الرياض", "Riyadh")}</option>
                        </select>
                      </div>
                    </div>
                    <div className="flex gap-2">
                      <Button onClick={handleSave} disabled={saving} className="flex-1 gap-2">
                        {saving ? (
                          <>
                            <Loader2 className="h-4 w-4 animate-spin" />
                            {t("جاري الحفظ...", "Saving...")}
                          </>
                        ) : (
                          <>
                            <Save className="h-4 w-4" />
                            {t("حفظ البيانات", "Save")}
                          </>
                        )}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={saving}
                        className="gap-2"
                        onClick={() => {
                          setForm({
                            full_name: profile?.full_name || user?.user_metadata?.full_name || "",
                            phone: profile?.phone || "",
                            address: profile?.address || "",
                            city: profile?.city || "",
                          });
                          setEditingProfile(false);
                        }}
                      >
                        <X className="h-4 w-4" />
                        {t("إلغاء", "Cancel")}
                      </Button>
                    </div>
                  </>
                ) : (
                  <div className="overflow-hidden rounded-xl border divide-y">
                    {[
                      {
                        key: "email",
                        label: t("البريد الإلكتروني", "Email"),
                        value: user?.email || "",
                        ltr: true,
                        icon: Mail,
                      },
                      { key: "full_name", label: t("الاسم الكامل", "Full Name"), value: form.full_name },
                      { key: "phone", label: t("رقم الجوال", "Phone"), value: form.phone, ltr: true },
                      {
                        key: "city",
                        label: t("المدينة", "City"),
                        value:
                          form.city === "Riyadh" || form.city === "الرياض"
                            ? t("الرياض", "Riyadh")
                            : form.city === "Makkah" || form.city === "مكة المكرمة" || !form.city
                              ? t("مكة المكرمة", "Makkah")
                              : form.city,
                      },
                    ].map((row) => {
                      const Icon = "icon" in row ? row.icon : null;
                      const display = row.value?.trim()
                        ? row.value
                        : t("غير محدد", "Not set");
                      const empty = !row.value?.trim();
                      return (
                        <div
                          key={row.key}
                          className="flex items-center justify-between gap-3 px-3.5 py-3"
                        >
                          <p className="shrink-0 text-xs text-muted-foreground">{row.label}</p>
                          <p
                            className={`min-w-0 text-sm font-medium ${
                              empty ? "text-muted-foreground" : "text-foreground"
                            } ${lang === "ar" ? "text-left" : "text-right"}`}
                          >
                            {row.ltr ? (
                              <span dir="ltr" className="inline-flex max-w-full items-center gap-1.5 truncate">
                                {Icon ? <Icon className="h-3.5 w-3.5 shrink-0 opacity-60" /> : null}
                                {display}
                              </span>
                            ) : (
                              display
                            )}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {/* Addresses Tab */}
          <TabsContent value="addresses">
            <Card>
              <CardHeader>
                <CardTitle className="text-lg flex items-center gap-2">
                  <MapPin className="h-5 w-5 text-primary" />
                  {t("عناويني المحفوظة", "Saved Addresses")}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-6">
                {user && (
                  <SavedAddresses
                    onSelect={() => {}}
                    onAddNew={() => setShowAddAddress(true)}
                    showAddButton={false}
                    refreshKey={addressesRefreshKey}
                  />
                )}

                {showAddAddress ? (
                  <div className="border-t pt-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="font-semibold">{t("إضافة عنوان جديد", "Add New Address")}</h3>
                      <Button variant="ghost" size="sm" onClick={() => setShowAddAddress(false)}>
                        {t("إلغاء", "Cancel")}
                      </Button>
                    </div>
                    <AddressMapPicker
                      onAddressSelected={async (addr) => {
                        if (!user) return;
                        const { count } = await supabase
                          .from("user_addresses")
                          .select("id", { count: "exact", head: true })
                          .eq("user_id", user.id);
                        const { error } = await supabase.from("user_addresses").insert({
                          user_id: user.id,
                          label: addr.label,
                          address: addr.address,
                          lat: addr.lat,
                          lng: addr.lng,
                          national_address: addr.national_address || null,
                          is_default: (count || 0) === 0,
                        });
                        if (error) {
                          toast.error(t("فشل حفظ العنوان", "Failed to save address"));
                        } else {
                          toast.success(t("تم حفظ العنوان بنجاح! يمكنك الآن التسوق", "Address saved! You can now start shopping"));
                          setShowAddAddress(false);
                          setAddressesRefreshKey((k) => k + 1);
                          notifyAddressesChanged();
                        }
                      }}
                    />
                  </div>
                ) : (
                  <Button variant="outline" className="w-full gap-2" onClick={() => setShowAddAddress(true)}>
                    <Plus className="h-4 w-4" />
                    {t("إضافة عنوان جديد", "Add New Address")}
                  </Button>
                )}

                <Button onClick={() => navigate("/")} variant="outline" className="w-full gap-2">
                  <ShoppingCart className="h-4 w-4" />
                  {t("متابعة التسوق", "Continue Shopping")}
                </Button>
              </CardContent>
            </Card>
          </TabsContent>

          {/* Orders Tab */}
          <TabsContent value="orders">
            {ordersError ? (
              <Card>
                <CardContent className="py-12 text-center">
                  <AlertTriangle className="h-12 w-12 mx-auto text-destructive mb-3" />
                  <p className="text-muted-foreground mb-4">
                    {t("تعذر تحميل الطلبات. حاول مرة أخرى.", "Could not load orders. Please try again.")}
                  </p>
                  <Button
                    variant="outline"
                    onClick={() => {
                      setLoading(true);
                      setOrdersError(null);
                      window.location.reload();
                    }}
                  >
                    {t("إعادة المحاولة", "Retry")}
                  </Button>
                </CardContent>
              </Card>
            ) : orders.length === 0 ? (
              <Card>
                <CardContent className="py-12 text-center">
                  <Package className="h-12 w-12 mx-auto text-muted-foreground mb-3" />
                  <p className="text-muted-foreground">{t("لا توجد طلبات بعد", "No orders yet")}</p>
                  <Button variant="outline" className="mt-4" onClick={() => navigate("/")}>{t("تسوّق الآن", "Shop Now")}</Button>
                </CardContent>
              </Card>
            ) : (
              <div className="space-y-6">
                {/* Active Orders */}
                {orders.filter(o => !["delivered", "cancelled"].includes(o.status)).length > 0 && (
                  <div>
                    <h3 className="font-heading font-bold text-sm mb-3 text-primary">{t("طلبات نشطة", "Active Orders")}</h3>
                    <div className="space-y-3">
                      {orders.filter(o => !["delivered", "cancelled"].includes(o.status)).map(order => {
                        const status = statusMap[order.status] || statusMap.pending;
                        return (
                          <Card key={order.id} className="overflow-hidden cursor-pointer hover:border-primary/30 transition-colors border-primary/20">
                            <CardContent className="p-4">
                              <div className="flex items-center justify-between mb-3" onClick={() => navigate(`/order/${order.id}`)}>
                                <div>
                                  <span className="font-bold text-sm">{t("طلب", "Order")} #{order.order_number}</span>
                                  <p className="text-xs text-muted-foreground mt-0.5">
                                    {new Date(order.created_at).toLocaleDateString(lang === "ar" ? "ar-SA" : "en-US", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                                  </p>
                                </div>
                                <Badge className={`${status.color} border-0 text-xs`}>{lang === "ar" ? status.label : status.labelEn}</Badge>
                              </div>
                              {order.order_items?.length > 0 && (
                                <div className="space-y-1.5 mb-3" onClick={() => navigate(`/order/${order.id}`)}>
                                  {order.order_items.slice(0, 3).map((item: any) => (
                                    <div key={item.id} className="flex justify-between text-sm">
                                      <span>{item.product_name} × {item.quantity}</span>
                                      <span className="font-medium">{item.total_price} {t("ر.س", "SAR")}</span>
                                    </div>
                                  ))}
                                </div>
                              )}
                              <div className="flex items-center justify-between pt-2 border-t">
                                <div className="flex items-center gap-2">
                                  <span className="text-sm text-primary font-medium cursor-pointer" onClick={() => navigate(`/order/${order.id}`)}>{t("تتبع الطلب ←", "Track Order →")}</span>
                                  {order.status === "pending" && (
                                    <button
                                      onClick={(e) => { e.stopPropagation(); setCancelOrderId(order.id); }}
                                      className="text-xs text-destructive hover:underline"
                                    >
                                      {t("إلغاء", "Cancel")}
                                    </button>
                                  )}
                                </div>
                                <span className="font-bold text-primary">{order.total} {t("ر.س", "SAR")}</span>
                              </div>
                            </CardContent>
                          </Card>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Past Orders */}
                {orders.filter(o => ["delivered", "cancelled"].includes(o.status)).length > 0 && (
                  <div>
                    <h3 className="font-heading font-bold text-sm mb-3 text-muted-foreground">{t("طلبات سابقة", "Past Orders")}</h3>
                    <div className="space-y-3">
                      {orders.filter(o => ["delivered", "cancelled"].includes(o.status)).map(order => {
                        const status = statusMap[order.status] || statusMap.pending;
                        return (
                          <Card key={order.id} className="overflow-hidden hover:border-primary/30 transition-colors">
                            <CardContent className="p-4">
                              <div className="flex items-center justify-between mb-3">
                                <div className="cursor-pointer flex-1" onClick={() => navigate(`/order/${order.id}`)}>
                                  <span className="font-bold text-sm">{t("طلب", "Order")} #{order.order_number}</span>
                                  <p className="text-xs text-muted-foreground mt-0.5">
                                    {new Date(order.created_at).toLocaleDateString(lang === "ar" ? "ar-SA" : "en-US", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                                  </p>
                                </div>
                                <div className="flex items-center gap-2">
                                  <Badge className={`${status.color} border-0 text-xs`}>{lang === "ar" ? status.label : status.labelEn}</Badge>
                                  {order.status === "delivered" && (
                                    <button
                                      onClick={(e) => { e.stopPropagation(); navigate(`/complaints?order=${order.id}`); }}
                                      className="w-8 h-8 rounded-full bg-destructive/10 text-destructive flex items-center justify-center hover:bg-destructive/20 transition-colors"
                                      title={t("تقديم شكوى", "File Complaint")}
                                    >
                                      <AlertTriangle className="h-4 w-4" />
                                    </button>
                                  )}
                                </div>
                              </div>
                              <div className="flex items-center justify-between pt-2 border-t">
                                <div className="flex items-center gap-3">
                                  <span
                                    className="text-sm text-muted-foreground cursor-pointer hover:text-primary"
                                    onClick={() => navigate(`/order/${order.id}`)}
                                  >
                                    {t("عرض التفاصيل", "View Details")}
                                  </span>
                                  {order.status === "delivered" && (
                                    <button
                                      type="button"
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        try {
                                          await openOrderInvoice(order);
                                        } catch {
                                          toast.error(t("تعذر فتح الفاتورة. اسمح بالنوافذ المنبثقة ثم أعد المحاولة.", "Could not open the invoice. Allow pop-ups and try again."));
                                        }
                                      }}
                                      className="inline-flex items-center gap-1 text-sm text-primary font-medium hover:underline"
                                    >
                                      <FileText className="h-4 w-4" />
                                      {t("الفاتورة", "Invoice")}
                                    </button>
                                  )}
                                </div>
                                <div className="flex items-center gap-2">
                                  {order.status === "delivered" && <ReorderButton orderId={order.id} />}
                                  <span className="font-bold text-primary">{order.total} {t("ر.س", "SAR")}</span>
                                </div>
                              </div>
                            </CardContent>
                          </Card>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </TabsContent>

          {/* Wallet Tab */}
          <TabsContent value="wallet">
            {storeCredit?.is_enabled && user?.id ? (
              <StoreCreditPanel userId={user.id} />
            ) : (
              <p className="text-sm text-muted-foreground">
                {t("محفظة الرصيد غير مفعّلة حالياً.", "The store credit wallet is currently disabled.")}
              </p>
            )}
          </TabsContent>

          {/* Settings Tab */}
          <TabsContent value="settings">
            <Card>
              <CardHeader>
                <CardTitle className="text-lg flex items-center gap-2">
                  <Settings className="h-5 w-5 text-primary" />
                  {t("الإعدادات", "Settings")}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <PrivacyAccountControls />
                <div className="space-y-2">
                  <button
                    type="button"
                    onClick={() => navigate("/complaints")}
                    className="flex w-full items-center gap-3 rounded-xl border bg-card px-4 py-3.5 text-start transition-colors hover:bg-muted/50"
                  >
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-500/10 text-amber-700">
                      <AlertTriangle className="h-5 w-5" />
                    </span>
                    <span className="flex-1 text-sm font-medium">
                      {t("شكاوى واقتراحات", "Complaints & suggestions")}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowPasswordForm((v) => !v)}
                    className="flex w-full items-center gap-3 rounded-xl border bg-card px-4 py-3.5 text-start transition-colors hover:bg-muted/50"
                  >
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                      <KeyRound className="h-5 w-5" />
                    </span>
                    <span className="flex-1 text-sm font-medium">
                      {t("تعديل كلمة المرور", "Change password")}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={handleLogout}
                    className="flex w-full items-center gap-3 rounded-xl border border-destructive/20 bg-card px-4 py-3.5 text-start transition-colors hover:bg-destructive/5"
                    aria-label={t("تسجيل الخروج", "Sign out")}
                  >
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-destructive/10 text-destructive">
                      <LogOut className="h-5 w-5" />
                    </span>
                    <span className="flex-1 text-sm font-medium text-destructive">
                      {t("تسجيل الخروج", "Sign out")}
                    </span>
                  </button>
                </div>

                {showPasswordForm && (
                  <div className="rounded-xl border p-4 space-y-3">
                    <h3 className="font-bold text-sm">{t("تعديل كلمة المرور", "Change password")}</h3>
                    {needsCurrentPassword && (
                      <div>
                        <Label>{t("كلمة المرور الحالية", "Current password")}</Label>
                        <Input
                          type="password"
                          value={currentPassword}
                          onChange={(e) => setCurrentPassword(e.target.value)}
                          className="mt-1"
                          dir="ltr"
                          autoComplete="current-password"
                        />
                      </div>
                    )}
                    <div>
                      <Label>{t("كلمة المرور الجديدة", "New password")}</Label>
                      <Input
                        type="password"
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        className="mt-1"
                        dir="ltr"
                        autoComplete="new-password"
                        minLength={6}
                      />
                    </div>
                    <div>
                      <Label>{t("تأكيد كلمة المرور", "Confirm password")}</Label>
                      <Input
                        type="password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        className="mt-1"
                        dir="ltr"
                        autoComplete="new-password"
                        minLength={6}
                      />
                    </div>
                    <div className="flex gap-2">
                      <Button onClick={handleChangePassword} disabled={savingPassword} className="flex-1 gap-2">
                        {savingPassword ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
                        {t("حفظ كلمة المرور", "Save password")}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={savingPassword}
                        onClick={() => {
                          setShowPasswordForm(false);
                          setCurrentPassword("");
                          setNewPassword("");
                          setConfirmPassword("");
                        }}
                      >
                        {t("إلغاء", "Cancel")}
                      </Button>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </main>
      <Footer />

      {/* Cancel Order Dialog */}
      {cancelOrderId && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => { setCancelOrderId(null); setCancelReason(""); }}>
          <div className="bg-card rounded-xl p-6 max-w-sm w-full space-y-4" onClick={e => e.stopPropagation()} dir={lang === "ar" ? "rtl" : "ltr"}>
            <h3 className="font-heading font-bold text-lg text-center">{t("إلغاء الطلب", "Cancel Order")}</h3>
            <p className="text-sm text-muted-foreground text-center">{t("يرجى كتابة سبب الإلغاء", "Please provide a reason for cancellation")}</p>
            <textarea
              value={cancelReason}
              onChange={e => setCancelReason(e.target.value)}
              placeholder={t("سبب الإلغاء...", "Reason...")}
              className="w-full border rounded-lg p-3 text-sm resize-none h-24 bg-background"
            />
            <div className="flex gap-2">
              <Button onClick={handleCancelOrder} disabled={cancelling || !cancelReason.trim()} variant="destructive" className="flex-1">
                {cancelling ? <Loader2 className="h-4 w-4 animate-spin" /> : t("تأكيد الإلغاء", "Confirm Cancel")}
              </Button>
              <Button variant="outline" onClick={() => { setCancelOrderId(null); setCancelReason(""); }} className="flex-1">
                {t("تراجع", "Back")}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ProfilePage;
