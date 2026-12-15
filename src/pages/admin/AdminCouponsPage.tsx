import { useCallback, useEffect, useMemo, useState } from "react";
import AdminLayout from "@/components/admin/AdminLayout";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "sonner";
import { Ticket, Plus, Pencil, Loader2, Percent, Truck, Banknote } from "lucide-react";
import {
  couponAudienceLabel,
  couponKindLabel,
  formatCouponBenefit,
  type Coupon,
  type CouponAudience,
  type CouponKind,
} from "@/lib/coupons";

type CouponRow = Coupon & {
  claims_count?: number;
  redeemed_discount?: number;
  redeemed_delivery?: number;
};

type FormState = {
  title: string;
  description: string;
  code: string;
  kind: CouponKind;
  value: string;
  free_delivery_uses: string;
  audience: CouponAudience;
  starts_at: string;
  ends_at: string;
  validity_days: string;
  max_redemptions_per_user: string;
  max_total_claims: string;
  min_order_amount: string;
  is_active: boolean;
  show_registration_popup: boolean;
  prepaid_balance: string;
  prepaid_single_use: boolean;
};

const emptyForm = (): FormState => ({
  title: "",
  description: "",
  code: "",
  kind: "percent",
  value: "10",
  free_delivery_uses: "1",
  audience: "manual",
  starts_at: "",
  ends_at: "",
  validity_days: "30",
  max_redemptions_per_user: "1",
  max_total_claims: "",
  min_order_amount: "0",
  is_active: true,
  show_registration_popup: false,
  prepaid_balance: "0",
  prepaid_single_use: false,
});

function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromLocalInput(v: string): string | null {
  if (!v.trim()) return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

const AdminCouponsPage = () => {
  const [rows, setRows] = useState<CouponRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<CouponRow | null>(null);
  const [form, setForm] = useState<FormState>(emptyForm);
  const [saving, setSaving] = useState(false);

  const fetchRows = useCallback(async () => {
    setLoading(true);
    const { data, error } = await (supabase as any)
      .from("coupons")
      .select("*")
      .order("created_at", { ascending: false });
    if (error) {
      toast.error(error.message);
      setLoading(false);
      return;
    }
    const list = (data || []) as CouponRow[];
    const ids = list.map((c) => c.id);
    const claimsMap = new Map<string, number>();
    const discMap = new Map<string, number>();
    const delMap = new Map<string, number>();
    if (ids.length) {
      const [{ data: claims }, { data: reds }] = await Promise.all([
        (supabase as any).from("user_coupons").select("coupon_id").in("coupon_id", ids),
        (supabase as any)
          .from("coupon_redemptions")
          .select("coupon_id, discount_amount, delivery_waived")
          .in("coupon_id", ids),
      ]);
      for (const r of claims || []) {
        claimsMap.set(r.coupon_id, (claimsMap.get(r.coupon_id) || 0) + 1);
      }
      for (const r of reds || []) {
        discMap.set(r.coupon_id, (discMap.get(r.coupon_id) || 0) + Number(r.discount_amount || 0));
        delMap.set(r.coupon_id, (delMap.get(r.coupon_id) || 0) + Number(r.delivery_waived || 0));
      }
    }
    setRows(
      list.map((c) => ({
        ...c,
        claims_count: claimsMap.get(c.id) || 0,
        redeemed_discount: discMap.get(c.id) || 0,
        redeemed_delivery: delMap.get(c.id) || 0,
      })),
    );
    setLoading(false);
  }, []);

  useEffect(() => {
    void fetchRows();
  }, [fetchRows]);

  const totals = useMemo(() => {
    const discount = rows.reduce((s, r) => s + (r.redeemed_discount || 0), 0);
    const delivery = rows.reduce((s, r) => s + (r.redeemed_delivery || 0), 0);
    return { discount, delivery, claims: rows.reduce((s, r) => s + (r.claims_count || 0), 0) };
  }, [rows]);

  const openCreate = () => {
    setEditing(null);
    setForm(emptyForm());
    setOpen(true);
  };

  const openEdit = (c: CouponRow) => {
    setEditing(c);
    setForm({
      title: c.title,
      description: c.description || "",
      code: c.code || "",
      kind: c.kind,
      value: String(c.value ?? 0),
      free_delivery_uses: String(c.free_delivery_uses ?? 1),
      audience: c.audience,
      starts_at: toLocalInput(c.starts_at),
      ends_at: toLocalInput(c.ends_at),
      validity_days: c.validity_days != null ? String(c.validity_days) : "",
      max_redemptions_per_user: String(c.max_redemptions_per_user ?? 1),
      max_total_claims: c.max_total_claims != null ? String(c.max_total_claims) : "",
      min_order_amount: String(c.min_order_amount ?? 0),
      is_active: c.is_active,
      show_registration_popup: c.show_registration_popup,
      prepaid_balance: String(c.prepaid_balance ?? 0),
      prepaid_single_use: Boolean(c.prepaid_single_use),
    });
    setOpen(true);
  };

  const save = async () => {
    if (!form.title.trim()) {
      toast.error("أدخل عنوان القسيمة");
      return;
    }
    const isPrepaid = form.kind === "prepaid";
    const prepaidBalance = Math.max(0, Number(form.prepaid_balance) || 0);
    if (isPrepaid && !form.code.trim()) {
      toast.error("الكوبون المدفوع يحتاج كوداً");
      return;
    }
    if (isPrepaid && prepaidBalance <= 0) {
      toast.error("أدخل رصيداً أكبر من صفر للكوبون المدفوع");
      return;
    }
    setSaving(true);
    const payload = {
      title: form.title.trim(),
      description: form.description.trim() || null,
      code: form.code.trim() || null,
      kind: form.kind,
      value: isPrepaid ? prepaidBalance : Number(form.value) || 0,
      ...(isPrepaid
        ? { prepaid_balance: prepaidBalance, prepaid_single_use: form.prepaid_single_use }
        : { prepaid_balance: 0, prepaid_single_use: false }),
      free_delivery_uses: Math.max(1, Number(form.free_delivery_uses) || 1),
      audience: form.audience,
      starts_at: fromLocalInput(form.starts_at),
      ends_at: fromLocalInput(form.ends_at),
      validity_days: form.validity_days.trim() ? Math.max(1, Number(form.validity_days) || 1) : null,
      max_redemptions_per_user: Math.max(1, Number(form.max_redemptions_per_user) || 1),
      max_total_claims: form.max_total_claims.trim() ? Math.max(1, Number(form.max_total_claims) || 1) : null,
      min_order_amount: Math.max(0, Number(form.min_order_amount) || 0),
      is_active: form.is_active,
      show_registration_popup: form.show_registration_popup,
      retail_only: true,
      updated_at: new Date().toISOString(),
    };
    const q = editing
      ? (supabase as any).from("coupons").update(payload).eq("id", editing.id)
      : (supabase as any).from("coupons").insert(payload);
    const { error } = await q;
    setSaving(false);
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success(editing ? "تم تحديث القسيمة" : "تم إنشاء القسيمة");
    setOpen(false);
    void fetchRows();
  };

  return (
    <AdminLayout title="القسائم والكوبونات">
      <div className="space-y-6" dir="rtl">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">
            أكواد خصم وتوصيل مجاني — تظهر في الدفع والكاشير عبر preview_coupon_code
          </p>
          <Button onClick={openCreate}>
            <Plus className="h-4 w-4 ml-1" />
            قسيمة جديدة
          </Button>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <Card>
            <CardContent className="p-4 flex items-center gap-3">
              <Ticket className="h-8 w-8 text-primary" />
              <div>
                <p className="text-xs text-muted-foreground">إجمالي المطالبات</p>
                <p className="text-xl font-bold">{totals.claims}</p>
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4 flex items-center gap-3">
              <Banknote className="h-8 w-8 text-amber-600" />
              <div>
                <p className="text-xs text-muted-foreground">خصومات مستخدمة</p>
                <p className="text-xl font-bold">{totals.discount.toFixed(2)} ر.س</p>
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4 flex items-center gap-3">
              <Truck className="h-8 w-8 text-emerald-600" />
              <div>
                <p className="text-xs text-muted-foreground">توصيل مُعفى</p>
                <p className="text-xl font-bold">{totals.delivery.toFixed(2)} ر.س</p>
              </div>
            </CardContent>
          </Card>
        </div>

        {loading ? (
          <div className="grid gap-3 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            <Skeleton className="aspect-square w-full rounded-xl" />
            <Skeleton className="aspect-square w-full rounded-xl" />
            <Skeleton className="aspect-square w-full rounded-xl" />
            <Skeleton className="aspect-square w-full rounded-xl" />
          </div>
        ) : rows.length === 0 ? (
          <Card>
            <CardContent className="p-10 text-center text-muted-foreground">
              لا توجد قسائم بعد — أنشئ كود خصم أو توصيل مجاني
            </CardContent>
          </Card>
        ) : (
          <div className="grid gap-3 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {rows.map((c) => {
              const KindIcon =
                c.kind === "free_delivery" ? Truck : c.kind === "prepaid" ? Banknote : Percent;
              return (
                <Card
                  key={c.id}
                  className={`overflow-hidden ${!c.is_active ? "opacity-60" : ""}`}
                >
                  <CardContent className="p-4 aspect-square flex flex-col gap-3">
                    <div className="flex items-start justify-between gap-2">
                      <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary/10 text-primary shrink-0">
                        <KindIcon className="h-5 w-5" />
                      </span>
                      <Badge variant={c.is_active ? "default" : "secondary"} className="shrink-0">
                        {c.is_active ? "نشطة" : "متوقفة"}
                      </Badge>
                    </div>

                    <div className="min-w-0 flex-1 space-y-1.5">
                      <h3 className="font-bold text-base leading-snug line-clamp-2">{c.title}</h3>
                      <div className="flex flex-wrap gap-1">
                        <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                          {couponKindLabel(c.kind)}
                        </Badge>
                        <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                          {couponAudienceLabel(c.audience)}
                        </Badge>
                      </div>
                      <p className="text-sm font-medium text-primary tabular-nums">
                        {formatCouponBenefit(c)}
                      </p>
                      <p className="text-xs text-muted-foreground font-mono" dir="ltr">
                        {c.code ? c.code : "بدون كود"}
                      </p>
                      {c.description ? (
                        <p className="text-xs text-muted-foreground line-clamp-2">{c.description}</p>
                      ) : null}
                    </div>

                    <div className="mt-auto space-y-2 border-t pt-2">
                      <p className="text-[11px] text-muted-foreground">
                        مطالبات: {c.claims_count || 0} · خصم: {(c.redeemed_discount || 0).toFixed(2)} ر.س
                      </p>
                      <Button variant="outline" size="sm" className="w-full" onClick={() => openEdit(c)}>
                        <Pencil className="h-3.5 w-3.5 ml-1" />
                        تعديل
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto" dir="rtl">
          <DialogHeader>
            <DialogTitle>{editing ? "تعديل قسيمة" : "قسيمة جديدة"}</DialogTitle>
            <DialogDescription>تُستخدم في الدفع الإلكتروني والكاشير عبر كود القسيمة</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label>العنوان</Label>
              <Input value={form.title} onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} />
            </div>
            <div>
              <Label>الوصف</Label>
              <Textarea
                value={form.description}
                onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                rows={2}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>النوع</Label>
                <Select
                  value={form.kind}
                  onValueChange={(v) => setForm((f) => ({ ...f, kind: v as CouponKind }))}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="percent">نسبة %</SelectItem>
                    <SelectItem value="fixed">مبلغ ثابت</SelectItem>
                    <SelectItem value="free_delivery">توصيل مجاني</SelectItem>
                    <SelectItem value="prepaid">كوبون رصيد</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label>الجمهور</Label>
                <Select
                  value={form.audience}
                  onValueChange={(v) => setForm((f) => ({ ...f, audience: v as CouponAudience }))}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="manual">كود / يدوي</SelectItem>
                    <SelectItem value="all">جميع العملاء</SelectItem>
                    <SelectItem value="new_registration">تسجيل جديد</SelectItem>
                    <SelectItem value="first_order">الطلب الأول فقط</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            {form.kind === "free_delivery" ? (
              <div>
                <Label>عدد التوصيلات المجانية</Label>
                <Input
                  type="number"
                  min={1}
                  value={form.free_delivery_uses}
                  onChange={(e) => setForm((f) => ({ ...f, free_delivery_uses: e.target.value }))}
                />
              </div>
            ) : form.kind === "prepaid" ? (
              <div className="space-y-3">
                <div>
                  <Label>رصيد الكوبون (ر.س)</Label>
                  <Input
                    type="number"
                    min={0}
                    value={form.prepaid_balance}
                    onChange={(e) => setForm((f) => ({ ...f, prepaid_balance: e.target.value }))}
                  />
                  {editing ? (
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      تعديل الرصيد هنا يستبدل الرصيد الحالي مباشرة
                    </p>
                  ) : null}
                </div>
                <div className="flex items-center justify-between gap-3 rounded-lg border p-3">
                  <div>
                    <p className="text-sm font-medium">استخدام لمرة واحدة</p>
                    <p className="text-xs text-muted-foreground">يتوقف الكوبون بعد أول استخدام ناجح</p>
                  </div>
                  <Switch
                    checked={form.prepaid_single_use}
                    onCheckedChange={(v) => setForm((f) => ({ ...f, prepaid_single_use: v }))}
                  />
                </div>
              </div>
            ) : (
              <div>
                <Label className="flex items-center gap-1">
                  {form.kind === "percent" ? <Percent className="h-3.5 w-3.5" /> : null}
                  القيمة {form.kind === "percent" ? "(%)" : "(ر.س)"}
                </Label>
                <Input
                  type="number"
                  min={0}
                  value={form.value}
                  onChange={(e) => setForm((f) => ({ ...f, value: e.target.value }))}
                />
              </div>
            )}
            <div>
              <Label>كود الخصم</Label>
              <Input
                value={form.code}
                onChange={(e) => setForm((f) => ({ ...f, code: e.target.value.toUpperCase() }))}
                placeholder="مثال: SANAM10"
                dir="ltr"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>تبدأ</Label>
                <Input
                  type="datetime-local"
                  value={form.starts_at}
                  onChange={(e) => setForm((f) => ({ ...f, starts_at: e.target.value }))}
                />
              </div>
              <div>
                <Label>تنتهي</Label>
                <Input
                  type="datetime-local"
                  value={form.ends_at}
                  onChange={(e) => setForm((f) => ({ ...f, ends_at: e.target.value }))}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>حد أدنى للطلب (ر.س)</Label>
                <Input
                  type="number"
                  min={0}
                  value={form.min_order_amount}
                  onChange={(e) => setForm((f) => ({ ...f, min_order_amount: e.target.value }))}
                />
              </div>
              <div>
                <Label>حد لكل عميل</Label>
                <Input
                  type="number"
                  min={1}
                  value={form.max_redemptions_per_user}
                  onChange={(e) => setForm((f) => ({ ...f, max_redemptions_per_user: e.target.value }))}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>مدة الصلاحية بعد الاستلام (أيام)</Label>
                <Input
                  type="number"
                  min={1}
                  value={form.validity_days}
                  onChange={(e) => setForm((f) => ({ ...f, validity_days: e.target.value }))}
                  placeholder="بدون حد"
                />
              </div>
              <div>
                <Label>الحد الأقصى لإجمالي المطالبات</Label>
                <Input
                  type="number"
                  min={1}
                  value={form.max_total_claims}
                  onChange={(e) => setForm((f) => ({ ...f, max_total_claims: e.target.value }))}
                  placeholder="غير محدود"
                />
              </div>
            </div>
            <div className="flex items-center justify-between gap-3 rounded-lg border p-3">
              <div>
                <p className="text-sm font-medium">عرض في نافذة التسجيل</p>
                <p className="text-xs text-muted-foreground">
                  تُمنح تلقائياً للعملاء الجدد (مع جمهور «تسجيل جديد»)
                </p>
              </div>
              <Switch
                checked={form.show_registration_popup}
                onCheckedChange={(v) => setForm((f) => ({ ...f, show_registration_popup: v }))}
              />
            </div>
            <div className="flex items-center justify-between gap-3 rounded-lg border p-3">
              <div>
                <p className="text-sm font-medium">نشطة</p>
              </div>
              <Switch checked={form.is_active} onCheckedChange={(v) => setForm((f) => ({ ...f, is_active: v }))} />
            </div>
            <Button className="w-full" onClick={() => void save()} disabled={saving}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : "حفظ"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </AdminLayout>
  );
};

export default AdminCouponsPage;
