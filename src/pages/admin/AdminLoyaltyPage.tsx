import { useCallback, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import AdminLayout from "@/components/admin/AdminLayout";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { Gift, Loader2, Search } from "lucide-react";
import { toast } from "sonner";
import {
  DEFAULT_LOYALTY_SETTINGS,
  LOYALTY_SETTINGS_KEY,
  formatPoints,
  loyaltyReasonLabel,
  loyaltySourceLabel,
  parseLoyaltySettings,
  pointsToSar,
  type LoyaltySettings,
} from "@/lib/loyalty";

type LedgerRow = {
  id: string;
  user_id: string;
  delta_points: number;
  balance_after: number;
  reason: string;
  source_type: string;
  source_id: string | null;
  created_at: string;
};

type CustomerHit = {
  user_id: string;
  full_name: string | null;
  phone: string | null;
  is_guest: boolean | null;
  points_balance?: number;
};

const AdminLoyaltyPage = () => {
  const queryClient = useQueryClient();
  const [settingsForm, setSettingsForm] = useState<LoyaltySettings>(DEFAULT_LOYALTY_SETTINGS);
  const [search, setSearch] = useState("");
  const [hits, setHits] = useState<CustomerHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState<CustomerHit | null>(null);
  const [adjustDelta, setAdjustDelta] = useState("");
  const [adjustMemo, setAdjustMemo] = useState("");

  const settingsQuery = useQuery({
    queryKey: ["store-settings", LOYALTY_SETTINGS_KEY],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("store_settings")
        .select("value")
        .eq("key", LOYALTY_SETTINGS_KEY)
        .maybeSingle();
      if (error) throw error;
      return parseLoyaltySettings(data?.value);
    },
  });

  useEffect(() => {
    if (settingsQuery.data) setSettingsForm(settingsQuery.data);
  }, [settingsQuery.data]);

  const ledgerQuery = useQuery({
    queryKey: ["loyalty-ledger-recent"],
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("loyalty_ledger")
        .select("id, user_id, delta_points, balance_after, reason, source_type, source_id, created_at")
        .order("created_at", { ascending: false })
        .limit(80);
      if (error) throw error;
      return (data || []) as LedgerRow[];
    },
  });

  const saveSettings = useMutation({
    mutationFn: async (value: LoyaltySettings) => {
      const payload = {
        is_enabled: !!value.is_enabled,
        points_per_sar: Number(value.points_per_sar) || 0,
        sar_per_point_redeem: Number(value.sar_per_point_redeem) || 0,
        min_redeem_points: Math.max(0, Math.floor(Number(value.min_redeem_points) || 0)),
      };
      const { error } = await supabase
        .from("store_settings")
        .upsert(
          { key: LOYALTY_SETTINGS_KEY, value: payload, updated_at: new Date().toISOString() },
          { onConflict: "key" },
        );
      if (error) throw error;
      return parseLoyaltySettings(payload);
    },
    onSuccess: (value) => {
      queryClient.setQueryData(["store-settings", LOYALTY_SETTINGS_KEY], value);
      toast.success("تم حفظ إعدادات الولاء");
    },
    onError: (e: Error) => toast.error(e.message || "تعذر الحفظ"),
  });

  const adjust = useMutation({
    mutationFn: async () => {
      if (!selected?.user_id) throw new Error("اختر عميلاً");
      const delta = Math.trunc(Number(adjustDelta));
      if (!Number.isFinite(delta) || delta === 0) throw new Error("أدخل فرقاً غير صفري");
      const { data, error } = await (supabase as any).rpc("loyalty_admin_adjust", {
        p_user_id: selected.user_id,
        p_delta: delta,
        p_memo: adjustMemo.trim() || null,
      });
      if (error) throw error;
      return data as { balance_after?: number };
    },
    onSuccess: (res) => {
      toast.success(`تم التعديل — الرصيد الآن ${formatPoints(res?.balance_after)} نقطة`);
      setAdjustDelta("");
      setAdjustMemo("");
      if (selected) {
        setSelected({ ...selected, points_balance: Number(res?.balance_after ?? selected.points_balance) });
      }
      void queryClient.invalidateQueries({ queryKey: ["loyalty-ledger-recent"] });
    },
    onError: (e: Error) => toast.error(e.message || "تعذر التعديل"),
  });

  const runSearch = useCallback(async () => {
    const q = search.trim();
    if (q.length < 2) {
      toast.error("اكتب حرفين على الأقل للبحث");
      return;
    }
    setSearching(true);
    try {
      const { data, error } = await supabase
        .from("profiles")
        .select("user_id, full_name, phone, is_guest")
        .or(`full_name.ilike.%${q}%,phone.ilike.%${q}%`)
        .limit(20);
      if (error) throw error;
      const rows = (data || []) as CustomerHit[];
      const ids = rows.map((r) => r.user_id);
      const bal = new Map<string, number>();
      if (ids.length) {
        const { data: accounts } = await (supabase as any)
          .from("loyalty_accounts")
          .select("user_id, points_balance")
          .in("user_id", ids);
        for (const a of accounts || []) bal.set(a.user_id, Number(a.points_balance) || 0);
      }
      setHits(rows.map((r) => ({ ...r, points_balance: bal.get(r.user_id) || 0 })));
    } catch (e: any) {
      toast.error(e?.message || "تعذر البحث");
    } finally {
      setSearching(false);
    }
  }, [search]);

  const redeemPreview = useMemo(() => {
    const pts = Math.floor(Number(adjustDelta) || 0);
    if (pts <= 0) return null;
    return pointsToSar(pts, settingsForm);
  }, [adjustDelta, settingsForm]);

  const ledger = ledgerQuery.data || [];

  return (
    <AdminLayout title="الولاء">
      <div className="space-y-6">
        <p className="text-sm text-muted-foreground max-w-2xl">
          نقاط تُكتسب عند تسليم طلب التوصيل أو إتمام بيع كاشير مرتبط بعميل، وتُستبدل خصماً بالريال من الدفع أو يدوياً من هنا.
        </p>

        <section className="rounded-xl border bg-card p-4 space-y-4">
          <div className="flex items-center gap-2">
            <Gift className="h-5 w-5 text-primary" />
            <h2 className="font-semibold">إعدادات البرنامج</h2>
          </div>
          {settingsQuery.isLoading ? (
            <Skeleton className="h-28 w-full" />
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2 sm:col-span-2 lg:col-span-1">
                <Label htmlFor="loyalty-enabled">مفعّل</Label>
                <Switch
                  id="loyalty-enabled"
                  checked={settingsForm.is_enabled}
                  onCheckedChange={(v) => setSettingsForm((s) => ({ ...s, is_enabled: v }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label>نقاط لكل ريال إنفاق</Label>
                <Input
                  type="number"
                  min={0}
                  step={0.1}
                  value={settingsForm.points_per_sar}
                  onChange={(e) =>
                    setSettingsForm((s) => ({ ...s, points_per_sar: Number(e.target.value) }))
                  }
                  dir="ltr"
                />
              </div>
              <div className="space-y-1.5">
                <Label>ريال لكل نقطة استبدال</Label>
                <Input
                  type="number"
                  min={0}
                  step={0.001}
                  value={settingsForm.sar_per_point_redeem}
                  onChange={(e) =>
                    setSettingsForm((s) => ({ ...s, sar_per_point_redeem: Number(e.target.value) }))
                  }
                  dir="ltr"
                />
                <p className="text-[11px] text-muted-foreground">
                  مثال: 0.01 → 100 نقطة = 1 ر.س
                </p>
              </div>
              <div className="space-y-1.5">
                <Label>حد أدنى للاستبدال (نقاط)</Label>
                <Input
                  type="number"
                  min={0}
                  step={1}
                  value={settingsForm.min_redeem_points}
                  onChange={(e) =>
                    setSettingsForm((s) => ({
                      ...s,
                      min_redeem_points: Math.floor(Number(e.target.value) || 0),
                    }))
                  }
                  dir="ltr"
                />
              </div>
            </div>
          )}
          <Button
            onClick={() => saveSettings.mutate(settingsForm)}
            disabled={saveSettings.isPending || settingsQuery.isLoading}
          >
            {saveSettings.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "حفظ الإعدادات"}
          </Button>
        </section>

        <section className="rounded-xl border bg-card p-4 space-y-4">
          <h2 className="font-semibold">تعديل يدوي لعميل</h2>
          <div className="flex flex-wrap gap-2">
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="بحث بالاسم أو الجوال"
              className="max-w-sm"
              onKeyDown={(e) => {
                if (e.key === "Enter") void runSearch();
              }}
            />
            <Button type="button" variant="secondary" onClick={() => void runSearch()} disabled={searching}>
              {searching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
              بحث
            </Button>
          </div>
          {hits.length > 0 && (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-sm">
                <thead className="bg-muted/50 text-muted-foreground">
                  <tr>
                    <th className="p-2 text-start font-medium">الاسم</th>
                    <th className="p-2 text-start font-medium">الجوال</th>
                    <th className="p-2 text-start font-medium">الرصيد</th>
                    <th className="p-2" />
                  </tr>
                </thead>
                <tbody>
                  {hits.map((h) => (
                    <tr key={h.user_id} className="border-t">
                      <td className="p-2">
                        {h.full_name || "—"}
                        {h.is_guest ? (
                          <span className="ms-2 text-[10px] text-amber-700">ضيف</span>
                        ) : null}
                      </td>
                      <td className="p-2" dir="ltr">
                        {h.phone || "—"}
                      </td>
                      <td className="p-2" dir="ltr">
                        {formatPoints(h.points_balance)}
                      </td>
                      <td className="p-2 text-end">
                        <Button
                          size="sm"
                          variant={selected?.user_id === h.user_id ? "default" : "outline"}
                          disabled={!!h.is_guest}
                          onClick={() => setSelected(h)}
                        >
                          اختيار
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {selected && (
            <div className="grid gap-3 sm:grid-cols-3 rounded-lg border p-3 bg-muted/20">
              <div className="sm:col-span-3 text-sm">
                العميل: <strong>{selected.full_name || selected.phone || selected.user_id}</strong>
                {" · "}
                الرصيد: <span dir="ltr">{formatPoints(selected.points_balance)}</span> نقطة
              </div>
              <div className="space-y-1.5">
                <Label>فرق النقاط (+/−)</Label>
                <Input
                  type="number"
                  step={1}
                  value={adjustDelta}
                  onChange={(e) => setAdjustDelta(e.target.value)}
                  dir="ltr"
                  placeholder="مثلاً 50 أو -20"
                />
                {redeemPreview != null && Number(adjustDelta) > 0 && (
                  <p className="text-[11px] text-muted-foreground">
                    يعادل تقريباً {redeemPreview.toFixed(2)} ر.س عند الاستبدال
                  </p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label>ملاحظة</Label>
                <Input
                  value={adjustMemo}
                  onChange={(e) => setAdjustMemo(e.target.value)}
                  placeholder="سبب التعديل"
                />
              </div>
              <div className="flex items-end">
                <Button
                  className="w-full"
                  onClick={() => adjust.mutate()}
                  disabled={adjust.isPending || !adjustDelta}
                >
                  {adjust.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "تطبيق التعديل"}
                </Button>
              </div>
            </div>
          )}
        </section>

        <section className="rounded-xl border bg-card p-4 space-y-3">
          <h2 className="font-semibold">آخر الحركات</h2>
          {ledgerQuery.isLoading ? (
            <Skeleton className="h-40 w-full" />
          ) : ledger.length === 0 ? (
            <p className="text-sm text-muted-foreground">لا توجد حركات بعد.</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-sm">
                <thead className="bg-muted/50 text-muted-foreground">
                  <tr>
                    <th className="p-2 text-start font-medium">الوقت</th>
                    <th className="p-2 text-start font-medium">النوع</th>
                    <th className="p-2 text-start font-medium">المصدر</th>
                    <th className="p-2 text-start font-medium">الفرق</th>
                    <th className="p-2 text-start font-medium">بعدها</th>
                    <th className="p-2 text-start font-medium">العميل</th>
                  </tr>
                </thead>
                <tbody>
                  {ledger.map((row) => (
                    <tr key={row.id} className="border-t">
                      <td className="p-2 whitespace-nowrap" dir="ltr">
                        {new Date(row.created_at).toLocaleString("en-GB")}
                      </td>
                      <td className="p-2">{loyaltyReasonLabel(row.reason)}</td>
                      <td className="p-2">{loyaltySourceLabel(row.source_type)}</td>
                      <td
                        className={`p-2 font-medium ${row.delta_points > 0 ? "text-emerald-700" : "text-red-700"}`}
                        dir="ltr"
                      >
                        {row.delta_points > 0 ? "+" : ""}
                        {formatPoints(row.delta_points)}
                      </td>
                      <td className="p-2" dir="ltr">
                        {formatPoints(row.balance_after)}
                      </td>
                      <td className="p-2 font-mono text-xs" dir="ltr">
                        {row.user_id.slice(0, 8)}…
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </AdminLayout>
  );
};

export default AdminLoyaltyPage;
