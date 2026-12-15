import { useCallback, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import AdminLayout from "@/components/admin/AdminLayout";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { Wallet, Loader2, Search } from "lucide-react";
import { toast } from "sonner";
import {
  DEFAULT_STORE_CREDIT_SETTINGS,
  REFUND_DESTINATION_LABELS,
  STORE_CREDIT_SETTINGS_KEY,
  formatSar,
  parseStoreCreditSettings,
  storeCreditReasonLabel,
  storeCreditSourceLabel,
  type RefundDestination,
  type StoreCreditLedgerRow,
  type StoreCreditSettings,
} from "@/lib/store-credit";
import { RETURN_STATUS_LABELS, type OrderReturnStatus } from "@/lib/order-returns";

type CustomerHit = {
  user_id: string;
  full_name: string | null;
  phone: string | null;
  is_guest: boolean | null;
  balance?: number;
};

type ReturnRow = {
  id: string;
  order_id: string;
  refund_amount: number;
  status: OrderReturnStatus;
  refund_destination: RefundDestination;
  store_credit_consent_at: string | null;
  store_credit_amount: number;
  created_at: string;
};

const AdminStoreCreditPage = () => {
  const queryClient = useQueryClient();
  const [settingsForm, setSettingsForm] = useState<StoreCreditSettings>(DEFAULT_STORE_CREDIT_SETTINGS);
  const [search, setSearch] = useState("");
  const [hits, setHits] = useState<CustomerHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState<CustomerHit | null>(null);
  const [adjustDelta, setAdjustDelta] = useState("");
  const [adjustMemo, setAdjustMemo] = useState("");

  const settingsQuery = useQuery({
    queryKey: ["store-settings", STORE_CREDIT_SETTINGS_KEY],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("store_settings")
        .select("value")
        .eq("key", STORE_CREDIT_SETTINGS_KEY)
        .maybeSingle();
      if (error) throw error;
      const parsed = parseStoreCreditSettings(data?.value);
      setSettingsForm(parsed);
      return parsed;
    },
  });

  const ledgerQuery = useQuery({
    queryKey: ["store-credit-ledger-recent"],
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("store_credit_ledger")
        .select("id, user_id, delta_amount, balance_after, reason, source_type, source_id, note, created_at")
        .order("created_at", { ascending: false })
        .limit(80);
      if (error) throw error;
      return (data || []) as StoreCreditLedgerRow[];
    },
  });

  const returnsQuery = useQuery({
    queryKey: ["store-credit-open-returns"],
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("order_returns")
        .select(
          "id, order_id, refund_amount, status, refund_destination, store_credit_consent_at, store_credit_amount, created_at",
        )
        .order("created_at", { ascending: false })
        .limit(40);
      if (error) throw error;
      return (data || []) as ReturnRow[];
    },
  });

  const saveSettings = useMutation({
    mutationFn: async (value: StoreCreditSettings) => {
      const payload = {
        is_enabled: !!value.is_enabled,
        allow_checkout_use: !!value.allow_checkout_use,
        min_apply_amount: Math.max(0, Number(value.min_apply_amount) || 0),
      };
      const { error } = await supabase
        .from("store_settings")
        .upsert(
          { key: STORE_CREDIT_SETTINGS_KEY, value: payload, updated_at: new Date().toISOString() },
          { onConflict: "key" },
        );
      if (error) throw error;
      return parseStoreCreditSettings(payload);
    },
    onSuccess: (value) => {
      queryClient.setQueryData(["store-settings", STORE_CREDIT_SETTINGS_KEY], value);
      toast.success("تم حفظ إعدادات المحفظة");
    },
    onError: (e: Error) => toast.error(e.message || "تعذر الحفظ"),
  });

  const adjust = useMutation({
    mutationFn: async () => {
      if (!selected?.user_id) throw new Error("اختر عميلاً");
      const delta = Math.round((Number(adjustDelta) || 0) * 100) / 100;
      if (!Number.isFinite(delta) || delta === 0) throw new Error("أدخل مبلغاً غير صفري");
      const { data, error } = await (supabase as any).rpc("store_credit_admin_adjust", {
        p_user_id: selected.user_id,
        p_delta: delta,
        p_memo: adjustMemo.trim() || null,
      });
      if (error) throw error;
      return data as { balance_after?: number };
    },
    onSuccess: (res) => {
      toast.success(`تم التعديل — الرصيد الآن ${formatSar(res?.balance_after)} ر.س`);
      setAdjustDelta("");
      setAdjustMemo("");
      if (selected) setSelected({ ...selected, balance: Number(res?.balance_after ?? selected.balance) });
      void queryClient.invalidateQueries({ queryKey: ["store-credit-ledger-recent"] });
    },
    onError: (e: Error) => toast.error(e.message || "تعذر التعديل"),
  });

  const resetDestination = useMutation({
    mutationFn: async (returnId: string) => {
      const { error } = await (supabase as any).rpc("store_credit_choose_return_destination", {
        p_return_id: returnId,
        p_destination: "original",
        p_accept: false,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("تمت إعادة الاسترداد إلى وسيلة الدفع الأصلية");
      void queryClient.invalidateQueries({ queryKey: ["store-credit-open-returns"] });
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
          .from("store_credit_accounts")
          .select("user_id, balance")
          .in("user_id", ids);
        for (const a of accounts || []) bal.set(a.user_id, Number(a.balance) || 0);
      }
      setHits(rows.map((r) => ({ ...r, balance: bal.get(r.user_id) || 0 })));
    } catch (e: any) {
      toast.error(e?.message || "تعذر البحث");
    } finally {
      setSearching(false);
    }
  }, [search]);

  const ledger = ledgerQuery.data || [];
  const returns = returnsQuery.data || [];

  return (
    <AdminLayout title="محفظة رصيد العملاء">
      <div className="space-y-6">
        <p className="text-sm text-muted-foreground max-w-3xl">
          رصيد يُمنح للعميل عند اختياره استلام مبلغ الإرجاع/النواقص كرصيد بدلاً من الاسترداد على وسيلة الدفع الأصلية.
          لا يمكن فرض الرصيد على العميل: الوجهة الافتراضية لأي استرداد هي وسيلة الدفع الأصلية، وتحويلها إلى رصيد
          يتطلب موافقة صريحة من العميل نفسه.
        </p>

        <section className="rounded-xl border bg-card p-4 space-y-4">
          <div className="flex items-center gap-2">
            <Wallet className="h-5 w-5 text-primary" />
            <h2 className="font-semibold">إعدادات المحفظة</h2>
          </div>
          {settingsQuery.isLoading ? (
            <Skeleton className="h-24 w-full" />
          ) : (
            <div className="grid gap-4 sm:grid-cols-3">
              <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2">
                <Label htmlFor="credit-enabled">المحفظة مفعّلة</Label>
                <Switch
                  id="credit-enabled"
                  checked={settingsForm.is_enabled}
                  onCheckedChange={(v) => setSettingsForm((s) => ({ ...s, is_enabled: v }))}
                />
              </div>
              <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2">
                <Label htmlFor="credit-checkout">استخدام الرصيد في الدفع</Label>
                <Switch
                  id="credit-checkout"
                  checked={settingsForm.allow_checkout_use}
                  onCheckedChange={(v) => setSettingsForm((s) => ({ ...s, allow_checkout_use: v }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label>أقل مبلغ استخدام (ر.س)</Label>
                <Input
                  type="number"
                  min={0}
                  step={0.5}
                  value={settingsForm.min_apply_amount}
                  onChange={(e) =>
                    setSettingsForm((s) => ({ ...s, min_apply_amount: Number(e.target.value) || 0 }))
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
          <h2 className="font-semibold">تعديل رصيد عميل</h2>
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
                        {h.is_guest ? <span className="ms-2 text-[10px] text-amber-700">ضيف</span> : null}
                      </td>
                      <td className="p-2" dir="ltr">
                        {h.phone || "—"}
                      </td>
                      <td className="p-2" dir="ltr">
                        {formatSar(h.balance)}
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
                الرصيد: <span dir="ltr">{formatSar(selected.balance)}</span> ر.س
              </div>
              <div className="space-y-1.5">
                <Label>المبلغ (+/−) بالريال</Label>
                <Input
                  type="number"
                  step={0.5}
                  value={adjustDelta}
                  onChange={(e) => setAdjustDelta(e.target.value)}
                  dir="ltr"
                  placeholder="مثلاً 25 أو -10"
                />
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
                <Button className="w-full" onClick={() => adjust.mutate()} disabled={adjust.isPending || !adjustDelta}>
                  {adjust.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "تطبيق التعديل"}
                </Button>
              </div>
            </div>
          )}
        </section>

        <section className="rounded-xl border bg-card p-4 space-y-3">
          <h2 className="font-semibold">طلبات الإرجاع ووجهة الاسترداد</h2>
          {returnsQuery.isLoading ? (
            <Skeleton className="h-32 w-full" />
          ) : returns.length === 0 ? (
            <p className="text-sm text-muted-foreground">لا توجد طلبات إرجاع.</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-sm">
                <thead className="bg-muted/50 text-muted-foreground">
                  <tr>
                    <th className="p-2 text-start font-medium">الوقت</th>
                    <th className="p-2 text-start font-medium">الحالة</th>
                    <th className="p-2 text-start font-medium">المبلغ</th>
                    <th className="p-2 text-start font-medium">الوجهة</th>
                    <th className="p-2 text-start font-medium">موافقة العميل</th>
                    <th className="p-2" />
                  </tr>
                </thead>
                <tbody>
                  {returns.map((row) => (
                    <tr key={row.id} className="border-t">
                      <td className="p-2 whitespace-nowrap" dir="ltr">
                        {new Date(row.created_at).toLocaleString("en-GB")}
                      </td>
                      <td className="p-2">{RETURN_STATUS_LABELS[row.status] || row.status}</td>
                      <td className="p-2" dir="ltr">
                        {formatSar(row.refund_amount)}
                      </td>
                      <td className="p-2">{REFUND_DESTINATION_LABELS[row.refund_destination]}</td>
                      <td className="p-2 text-xs" dir="ltr">
                        {row.store_credit_consent_at
                          ? new Date(row.store_credit_consent_at).toLocaleString("en-GB")
                          : "—"}
                      </td>
                      <td className="p-2 text-end">
                        {row.refund_destination === "store_credit" &&
                        !["refunded", "cancelled"].includes(row.status) ? (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => resetDestination.mutate(row.id)}
                            disabled={resetDestination.isPending}
                          >
                            إرجاع للوسيلة الأصلية
                          </Button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="rounded-xl border bg-card p-4 space-y-3">
          <h2 className="font-semibold">آخر حركات الرصيد</h2>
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
                    <th className="p-2 text-start font-medium">المبلغ</th>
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
                      <td className="p-2">{storeCreditReasonLabel(row.reason)}</td>
                      <td className="p-2">{storeCreditSourceLabel(row.source_type)}</td>
                      <td
                        className={`p-2 font-medium ${Number(row.delta_amount) > 0 ? "text-emerald-700" : "text-red-700"}`}
                        dir="ltr"
                      >
                        {Number(row.delta_amount) > 0 ? "+" : "−"}
                        {formatSar(Math.abs(Number(row.delta_amount)))}
                      </td>
                      <td className="p-2" dir="ltr">
                        {formatSar(row.balance_after)}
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

export default AdminStoreCreditPage;
