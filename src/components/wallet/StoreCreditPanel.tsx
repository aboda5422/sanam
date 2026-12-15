import { useCallback, useEffect, useState } from "react";
import { Wallet, Loader2, RefreshCcw } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { translateError } from "@/lib/error-messages";
import { RETURN_STATUS_LABELS, type OrderReturnStatus } from "@/lib/order-returns";
import {
  formatSar,
  parseStoreCreditSummary,
  storeCreditReasonLabel,
  storeCreditSourceLabel,
  type RefundDestination,
  type StoreCreditLedgerRow,
  type StoreCreditSummary,
} from "@/lib/store-credit";

type OpenReturn = {
  id: string;
  order_id: string;
  refund_amount: number;
  status: OrderReturnStatus;
  refund_destination: RefundDestination;
  store_credit_consent_at: string | null;
  store_credit_amount: number;
  created_at: string;
  orders?: { order_number: number | null } | null;
};

/** Customer wallet: balance, history and the refund-destination choice for open returns. */
const StoreCreditPanel = ({ userId }: { userId: string }) => {
  const [loading, setLoading] = useState(true);
  const [summary, setSummary] = useState<StoreCreditSummary | null>(null);
  const [ledger, setLedger] = useState<StoreCreditLedgerRow[]>([]);
  const [returns, setReturns] = useState<OpenReturn[]>([]);
  const [draftDestination, setDraftDestination] = useState<Record<string, RefundDestination>>({});
  const [accepted, setAccepted] = useState<Record<string, boolean>>({});
  const [savingId, setSavingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [summaryRes, ledgerRes, returnsRes] = await Promise.all([
      (supabase as any).rpc("store_credit_get_summary", { p_user_id: null }),
      (supabase as any)
        .from("store_credit_ledger")
        .select("id, user_id, delta_amount, balance_after, reason, source_type, source_id, note, created_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(50),
      (supabase as any)
        .from("order_returns")
        .select(
          "id, order_id, refund_amount, status, refund_destination, store_credit_consent_at, store_credit_amount, created_at, orders:order_id(order_number)",
        )
        .not("status", "in", "(refunded,cancelled)")
        .order("created_at", { ascending: false }),
    ]);

    setSummary(parseStoreCreditSummary(summaryRes.data));
    setLedger((ledgerRes.data || []) as StoreCreditLedgerRow[]);
    const open = (returnsRes.data || []) as OpenReturn[];
    setReturns(open);
    setDraftDestination(Object.fromEntries(open.map((r) => [r.id, r.refund_destination])));
    setLoading(false);
  }, [userId]);

  useEffect(() => {
    void load();
  }, [load]);

  const saveDestination = async (row: OpenReturn) => {
    const destination = draftDestination[row.id] || "original";
    if (destination === "store_credit" && !accepted[row.id]) {
      toast.error("يلزم تأكيد موافقتك على استلام المبلغ كرصيد");
      return;
    }
    setSavingId(row.id);
    try {
      const { error } = await (supabase as any).rpc("store_credit_choose_return_destination", {
        p_return_id: row.id,
        p_destination: destination,
        p_accept: destination === "store_credit",
      });
      if (error) throw error;
      toast.success(
        destination === "store_credit"
          ? "سيتم إضافة مبلغ الإرجاع إلى رصيد محفظتك"
          : "سيتم الاسترداد على نفس وسيلة الدفع الأصلية",
      );
      await load();
    } catch (e: any) {
      toast.error(translateError(e?.message || String(e)));
    } finally {
      setSavingId(null);
    }
  };

  if (loading) {
    return <Skeleton className="h-64 w-full" />;
  }

  const balance = summary?.balance ?? 0;

  return (
    <div className="space-y-4">
      <Card className="border-primary/20 bg-primary/5">
        <CardContent className="py-4 flex items-center gap-3">
          <div className="rounded-full bg-primary/10 p-2.5">
            <Wallet className="h-5 w-5 text-primary" />
          </div>
          <div className="flex-1">
            <p className="text-sm text-muted-foreground">رصيد المحفظة</p>
            <p className="font-heading font-bold text-xl" dir="ltr">
              {formatSar(balance)}
              <span className="text-sm font-normal text-muted-foreground ms-2">ر.س</span>
            </p>
          </div>
          <Button variant="ghost" size="icon" onClick={() => void load()} aria-label="تحديث">
            <RefreshCcw className="h-4 w-4" />
          </Button>
        </CardContent>
      </Card>

      <p className="text-xs text-muted-foreground leading-relaxed">
        رصيد المحفظة يأتي من مبالغ الاسترداد التي تختار استلامها كرصيد، ويمكنك استخدامه اختيارياً عند إتمام أي طلب.
        استلام الاسترداد كرصيد اختياري دائماً، ويمكنك بدلاً من ذلك استرداد المبلغ على نفس وسيلة الدفع الأصلية.
      </p>

      {returns.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-lg text-start">طلبات إرجاع قيد المعالجة</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {returns.map((row) => {
              const destination = draftDestination[row.id] || "original";
              const locked = row.status === "refunded" || row.status === "cancelled";
              return (
                <div key={row.id} className="rounded-lg border p-3 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-sm">
                      <span className="font-semibold">طلب #{row.orders?.order_number ?? "—"}</span>
                      <span className="text-muted-foreground"> · مبلغ الاسترداد </span>
                      <span dir="ltr">{formatSar(row.refund_amount)} ر.س</span>
                    </div>
                    <Badge variant="secondary">
                      {RETURN_STATUS_LABELS[row.status] || row.status}
                    </Badge>
                  </div>

                  <div className="space-y-2">
                    <Label className="text-sm">وجهة الاسترداد</Label>
                    <RadioGroup
                      value={destination}
                      onValueChange={(v) =>
                        setDraftDestination((d) => ({ ...d, [row.id]: v as RefundDestination }))
                      }
                      disabled={locked}
                      className="gap-2"
                    >
                      <div className="flex items-center gap-2">
                        <RadioGroupItem value="original" id={`dest-original-${row.id}`} />
                        <Label htmlFor={`dest-original-${row.id}`} className="font-normal">
                          استرداد على نفس وسيلة الدفع الأصلية
                        </Label>
                      </div>
                      <div className="flex items-center gap-2">
                        <RadioGroupItem value="store_credit" id={`dest-credit-${row.id}`} />
                        <Label htmlFor={`dest-credit-${row.id}`} className="font-normal">
                          إضافة المبلغ إلى رصيد محفظتي
                        </Label>
                      </div>
                    </RadioGroup>
                  </div>

                  {destination === "store_credit" && row.refund_destination !== "store_credit" && (
                    <div className="flex items-start gap-2 rounded-md bg-muted/40 p-2">
                      <Checkbox
                        id={`accept-${row.id}`}
                        checked={!!accepted[row.id]}
                        onCheckedChange={(v) => setAccepted((a) => ({ ...a, [row.id]: v === true }))}
                      />
                      <Label htmlFor={`accept-${row.id}`} className="text-xs font-normal leading-relaxed">
                        أوافق صراحةً على استلام مبلغ {formatSar(row.refund_amount)} ر.س كرصيد في محفظة المتجر بدلاً من
                        استرداده على وسيلة الدفع الأصلية.
                      </Label>
                    </div>
                  )}

                  {row.refund_destination === "store_credit" && row.store_credit_consent_at && (
                    <p className="text-xs text-emerald-700">
                      تم تسجيل موافقتك على الاسترداد كرصيد بتاريخ{" "}
                      <span dir="ltr">{new Date(row.store_credit_consent_at).toLocaleString("en-GB")}</span>
                    </p>
                  )}

                  <Button
                    size="sm"
                    onClick={() => void saveDestination(row)}
                    disabled={locked || savingId === row.id || destination === row.refund_destination}
                  >
                    {savingId === row.id ? <Loader2 className="h-4 w-4 animate-spin" /> : "حفظ الاختيار"}
                  </Button>
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-lg text-start">سجل الحركات</CardTitle>
        </CardHeader>
        <CardContent>
          {ledger.length === 0 ? (
            <p className="text-sm text-muted-foreground">لا توجد حركات على المحفظة بعد.</p>
          ) : (
            <div className="space-y-2">
              {ledger.map((row) => (
                <div key={row.id} className="flex items-center justify-between gap-3 rounded-lg border p-2.5 text-sm">
                  <div className="min-w-0">
                    <p className="font-medium truncate">{storeCreditReasonLabel(row.reason)}</p>
                    <p className="text-xs text-muted-foreground">
                      {storeCreditSourceLabel(row.source_type)} ·{" "}
                      <span dir="ltr">{new Date(row.created_at).toLocaleString("en-GB")}</span>
                    </p>
                    {row.note && <p className="text-xs text-muted-foreground">{row.note}</p>}
                  </div>
                  <div className="text-end shrink-0">
                    <p
                      className={`font-semibold ${Number(row.delta_amount) > 0 ? "text-emerald-700" : "text-red-700"}`}
                      dir="ltr"
                    >
                      {Number(row.delta_amount) > 0 ? "+" : "−"}
                      {formatSar(Math.abs(Number(row.delta_amount)))}
                    </p>
                    <p className="text-xs text-muted-foreground" dir="ltr">
                      {formatSar(row.balance_after)} ر.س
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
};

export default StoreCreditPanel;
