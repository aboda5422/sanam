import { useEffect, useState } from "react";
import { Loader2, PackageX, Trash2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import type { AlternativeProduct } from "@/lib/substitutions";

export type UnavailableLine = {
  id: string;
  name?: string;
  requested?: number;
  available?: number;
};

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lines: UnavailableLine[];
  branchId: string | null;
  /** Swap the cart line for the chosen alternative. */
  onReplace: (unavailableProductId: string, alternativeProductId: string, quantity: number) => Promise<void> | void;
  onRemove: (unavailableProductId: string) => void;
};

/**
 * Checkout blocker: instead of just saying "out of stock", offer in-stock products from
 * the same category/brand in the selected branch.
 */
const OutOfStockDialog = ({ open, onOpenChange, lines, branchId, onReplace, onRemove }: Props) => {
  const [alternatives, setAlternatives] = useState<Record<string, AlternativeProduct[]>>({});
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !branchId || lines.length === 0) return;
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      const next: Record<string, AlternativeProduct[]> = {};
      for (const line of lines) {
        const { data, error } = await (supabase as any).rpc("product_alternatives", {
          p_product_id: line.id,
          p_branch_id: branchId,
          p_limit: 4,
          p_min_stock: Math.max(1, line.requested || 1),
        });
        if (cancelled) return;
        if (!error) next[line.id] = (data || []) as AlternativeProduct[];
      }
      if (!cancelled) {
        setAlternatives(next);
        setLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [open, branchId, lines]);

  const replace = async (line: UnavailableLine, alt: AlternativeProduct) => {
    setBusy(line.id);
    try {
      await onReplace(line.id, alt.product_id, Math.max(1, line.requested || 1));
      toast.success(`تم استبدال «${line.name || "المنتج"}» بـ «${alt.name}»`);
    } catch (e) {
      toast.error((e as Error).message || "تعذر الاستبدال");
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent dir="rtl" className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <PackageX className="h-5 w-5 text-destructive" />
            أصناف غير متوفرة بالكمية المطلوبة
          </DialogTitle>
          <DialogDescription>
            اختر بديلاً متوفراً في نفس الفرع، أو احذف الصنف ثم أكمل الطلب.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 max-h-[60vh] overflow-y-auto">
          {lines.map((line) => {
            const options = alternatives[line.id] || [];
            return (
              <div key={line.id} className="rounded-xl border p-3 space-y-3">
                <div>
                  <p className="font-semibold text-sm">{line.name || "منتج"}</p>
                  <p className="text-xs text-muted-foreground">
                    المطلوب {line.requested ?? "—"} · المتاح {line.available ?? 0}
                  </p>
                </div>

                {loading && !options.length ? (
                  <div className="flex justify-center py-3">
                    <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                  </div>
                ) : options.length ? (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {options.map((alt) => (
                      <button
                        key={alt.product_id}
                        type="button"
                        disabled={busy === line.id}
                        onClick={() => replace(line, alt)}
                        className="flex items-center gap-2 rounded-lg border p-2 text-start hover:border-primary hover:bg-primary/5 transition-colors disabled:opacity-60"
                      >
                        <img
                          src={alt.image || "/placeholder.webp"}
                          alt=""
                          className="h-12 w-12 rounded-md bg-white object-contain shrink-0"
                          loading="lazy"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block text-xs font-semibold line-clamp-2">{alt.name}</span>
                          <span className="block text-[11px] text-muted-foreground">
                            {Number(alt.price).toFixed(2)} ر.س{alt.unit ? ` / ${alt.unit}` : ""}
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">لا توجد بدائل مقترحة في هذا الفرع.</p>
                )}

                <Button
                  variant="outline"
                  size="sm"
                  className="w-full text-destructive"
                  onClick={() => onRemove(line.id)}
                >
                  <Trash2 className="h-4 w-4 ml-2" />
                  احذف الصنف من السلة
                </Button>
              </div>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
};

export default OutOfStockDialog;
