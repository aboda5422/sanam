import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useBranch } from "@/contexts/BranchContext";
import { parseQuantityOffer, type QuantityOffer } from "@/lib/quantity-offers";

/**
 * Live quantity rules for the selected branch. One cached query feeds every product
 * badge and the cart preview, so cards stay cheap.
 */
export function useQuantityOffers() {
  const { selectedBranch } = useBranch();
  const branchId = selectedBranch?.id ?? null;

  const query = useQuery({
    queryKey: ["quantity-offers", branchId],
    staleTime: 5 * 60 * 1000,
    queryFn: async (): Promise<QuantityOffer[]> => {
      const { data, error } = await (supabase as any)
        .from("quantity_offers")
        .select(
          "id, title, description, buy_quantity, get_quantity, reward_percent, scope_kind, product_id, category_id, branch_ids, starts_at, ends_at, is_active, max_rewards_per_order, priority",
        )
        .eq("is_active", true)
        .order("priority", { ascending: false });
      if (error) throw error;
      const rows = (data || []) as Record<string, unknown>[];
      return rows
        .map(parseQuantityOffer)
        .filter((o) => !o.branch_ids?.length || (branchId ? o.branch_ids.includes(branchId) : false));
    },
  });

  return { offers: query.data ?? [], isLoading: query.isLoading, branchId };
}
