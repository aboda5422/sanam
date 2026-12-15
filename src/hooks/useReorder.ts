import { useCallback, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useBranch } from "@/contexts/BranchContext";
import { useCart } from "@/contexts/CartContext";
import { PRODUCT_LIST_SELECT } from "@/hooks/useProducts";
import { normalizeStorefrontProducts } from "@/lib/offer-schedule";
import { toLegacyProduct, type Product } from "@/types/product";
import { planReorder, summarizeReorderSkips, type ReorderLine } from "@/lib/reorder";
import type { Product as LegacyProduct } from "@/data/store-data";

/**
 * One-click reorder: loads the lines of one of my orders into the cart using the branch the customer
 * is browsing now. Lines are matched by product id (via catalog), then barcode, then exact name;
 * unavailable items are skipped and listed in a toast.
 */
export function useReorder() {
  const { selectedBranch, openPicker } = useBranch();
  const { addItem } = useCart();
  const navigate = useNavigate();
  const [pendingOrderId, setPendingOrderId] = useState<string | null>(null);

  const reorder = useCallback(
    async (orderId: string, opts?: { goToCart?: boolean }) => {
      if (!selectedBranch?.id) {
        toast.message("اختر الفرع أولاً لإعادة الطلب");
        openPicker();
        return false;
      }
      setPendingOrderId(orderId);
      try {
        const { data: lineData, error } = await supabase.rpc("get_reorder_lines" as any, {
          p_order_id: orderId,
          p_branch_id: selectedBranch.id,
        });
        if (error) throw error;
        const lines = (lineData || []) as ReorderLine[];
        if (lines.length === 0) {
          toast.error("لا توجد أصناف في هذا الطلب");
          return false;
        }

        const ids = [...new Set(lines.map((l) => l.product_id).filter(Boolean))] as string[];
        let products: Product[] = [];
        if (ids.length) {
          const { data, error: pErr } = await supabase
            .from("products")
            .select(PRODUCT_LIST_SELECT)
            .in("id", ids)
            .eq("branch_id", selectedBranch.id);
          if (pErr) throw pErr;
          products = normalizeStorefrontProducts((data || []) as unknown as Product[]);
        }

        const plan = planReorder(lines, products);
        for (const line of plan.items) {
          addItem(toLegacyProduct(line.product) as LegacyProduct, line.quantity);
        }

        if (plan.items.length === 0) {
          toast.error("تعذرت إعادة الطلب: كل الأصناف غير متوفرة في هذا الفرع", {
            description: summarizeReorderSkips(plan.skipped),
            duration: 9000,
          });
          return false;
        }

        if (plan.skipped.length || plan.reduced.length) {
          const parts: string[] = [];
          if (plan.skipped.length) parts.push(`غير متوفر: ${summarizeReorderSkips(plan.skipped)}`);
          if (plan.reduced.length) {
            parts.push(
              `كمية مخفّضة: ${plan.reduced
                .slice(0, 3)
                .map((r) => `${r.name} (${r.from}→${r.to})`)
                .join("، ")}`,
            );
          }
          toast.warning(`تمت إضافة ${plan.items.length} صنف للسلة`, {
            description: parts.join(" · "),
            duration: 9000,
          });
        } else {
          toast.success(`تمت إضافة ${plan.items.length} صنف للسلة`);
        }
        if (opts?.goToCart !== false) navigate("/cart");
        return true;
      } catch (e: any) {
        console.error("[reorder]", e);
        toast.error(e?.message || "تعذرت إعادة الطلب");
        return false;
      } finally {
        setPendingOrderId(null);
      }
    },
    [selectedBranch?.id, openPicker, addItem, navigate],
  );

  return { reorder, pendingOrderId };
}
