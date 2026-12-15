import { useEffect, useState } from "react";
import { AlertTriangle, Check, Loader2, PackageX, Trash2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { toast } from "sonner";
import type { AlternativeProduct, OrderItemSubstitution } from "@/lib/substitutions";

type Props = {
  items: OrderItemSubstitution[];
  onResolved: () => void;
};

/**
 * Shown on the tracking page when the preparer could not find an item: the customer
 * either swaps it for a suggestion (same price) or drops that single line.
 */
const OutOfStockResolver = ({ items, onResolved }: Props) => {
  const pending = items.filter((i) => i.substitution_status === "pending_customer");
  const [alternatives, setAlternatives] = useState<Record<string, AlternativeProduct[]>>({});
  const [loadingFor, setLoadingFor] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      for (const item of pending) {
        if (alternatives[item.id]) continue;
        setLoadingFor(item.id);
        const { data, error } = await (supabase as any).rpc("order_item_alternatives", {
          p_order_item_id: item.id,
          p_limit: 6,
        });
        if (cancelled) return;
        if (error) {
          toast.error(error.message || "تعذر جلب البدائل");
        } else {
          setAlternatives((prev) => ({ ...prev, [item.id]: (data || []) as AlternativeProduct[] }));
        }
        setLoadingFor(null);
      }
    };
    if (pending.length) void load();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending.map((i) => i.id).join(",")]);

  if (!pending.length) return null;

  const choose = async (itemId: string, productId: string) => {
    setBusy(itemId);
    try {
      const { error } = await (supabase as any).rpc("customer_choose_substitute", {
        p_order_item_id: itemId,
        p_product_id: productId,
      });
      if (error) throw error;
      toast.success("تم اختيار البديل بنفس السعر");
      onResolved();
    } catch (e) {
      toast.error((e as Error).message || "تعذر اختيار البديل");
    } finally {
      setBusy(null);
    }
  };

  const drop = async (itemId: string) => {
    setBusy(itemId);
    try {
      const { data, error } = await (supabase as any).rpc("customer_cancel_unavailable_item", {
        p_order_item_id: itemId,
      });
      if (error) throw error;
      const refundDue = Number((data as any)?.refund_due || 0);
      toast.success(
        refundDue > 0
          ? `تم حذف الصنف — سيتم إعادة ${refundDue.toFixed(2)} ر.س من إدارة المتجر`
          : "تم حذف الصنف وخصم قيمته من الطلب",
      );
      onResolved();
    } catch (e) {
      toast.error((e as Error).message || "تعذر حذف الصنف");
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card className="border-amber-300 bg-amber-50/60">
      <CardContent className="p-4 space-y-4">
        <div className="flex items-start gap-2">
          <AlertTriangle className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
          <div>
            <h3 className="font-bold text-sm">أصناف غير متوفرة في الفرع</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              اختر بديلاً بنفس السعر، أو احذف الصنف وسيُخصم من إجمالي طلبك.
            </p>
          </div>
        </div>

        {pending.map((item) => {
          const options = alternatives[item.id] || [];
          return (
            <div key={item.id} className="rounded-xl border bg-background p-3 space-y-3">
              <div className="flex items-center gap-2">
                <PackageX className="h-4 w-4 text-destructive shrink-0" />
                <div className="min-w-0">
                  <p className="font-semibold text-sm truncate">{item.product_name}</p>
                  <p className="text-xs text-muted-foreground">
                    الكمية {item.quantity} · {Number(item.total_price).toFixed(2)} ر.س
                    {item.substitution_note ? ` · ${item.substitution_note}` : ""}
                  </p>
                </div>
              </div>

              {loadingFor === item.id && !options.length ? (
                <div className="flex justify-center py-4">
                  <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                </div>
              ) : options.length ? (
                <div className="grid gap-2 sm:grid-cols-2">
                  {options.map((alt) => (
                    <button
                      key={alt.product_id}
                      type="button"
                      disabled={busy === item.id}
                      onClick={() => choose(item.id, alt.product_id)}
                      className="flex items-center gap-2 rounded-lg border p-2 text-start hover:border-primary hover:bg-primary/5 transition-colors disabled:opacity-60"
                    >
                      <img
                        src={alt.image || "/placeholder.webp"}
                        alt=""
                        className="h-12 w-12 rounded-md object-contain bg-white shrink-0"
                        loading="lazy"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block text-xs font-semibold line-clamp-2">{alt.name}</span>
                        <span className="block text-[11px] text-muted-foreground">
                          {Number(alt.price).toFixed(2)} ر.س
                          {alt.unit ? ` / ${alt.unit}` : ""}
                        </span>
                      </span>
                      {busy === item.id ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Check className="h-4 w-4 text-primary" />
                      )}
                    </button>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  لا توجد بدائل مقترحة حالياً — يمكنك حذف الصنف من الطلب.
                </p>
              )}

              <Button
                variant="outline"
                size="sm"
                className="w-full text-destructive"
                disabled={busy === item.id}
                onClick={() => drop(item.id)}
              >
                <Trash2 className="h-4 w-4 ml-2" />
                احذف الصنف من الطلب
              </Button>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
};

export default OutOfStockResolver;
