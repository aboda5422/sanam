import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useBranch } from "@/contexts/BranchContext";
import { PRODUCT_LIST_SELECT } from "@/hooks/useProducts";
import type { Product } from "@/types/product";
import { labelMatches } from "@/lib/home-layout";
import {
  hasLiveDiscount,
  normalizeStorefrontProducts,
} from "@/lib/offer-schedule";

export const BESTSELLER_DAYS = 30;

export type BestsellerRow = { product_id: string; total_qty: number; orders_count: number };

/** Keep the order of `ids` after `.in("id", ids)` (PostgREST returns arbitrary order). */
export function orderProductsByIds(ids: string[], products: Product[]): Product[] {
  const byId = new Map(products.map((p) => [p.id, p]));
  const out: Product[] = [];
  for (const id of ids) {
    const p = byId.get(id);
    if (p) out.push(p);
  }
  return out;
}

async function fetchProductsByIds(ids: string[], branchId: string): Promise<Product[]> {
  if (!ids.length) return [];
  const { data, error } = await supabase
    .from("products")
    .select(PRODUCT_LIST_SELECT)
    .in("id", ids)
    .eq("branch_id", branchId)
    .eq("is_active", true)
    .gt("stock_quantity", 0);
  if (error) throw error;
  return orderProductsByIds(ids, normalizeStorefrontProducts((data || []) as unknown as Product[]));
}

export type BestsellersResult = {
  products: Product[];
  /** "sales" = aggregated from delivered orders; "featured" = fallback to is_featured. */
  source: "sales" | "featured" | "none";
};

/** Best sellers of the selected branch: real delivered-order quantities, fallback to is_featured. */
export function useBranchBestsellers(limit = 12, days = BESTSELLER_DAYS) {
  const { selectedBranch } = useBranch();
  const branchId = selectedBranch?.id;
  return useQuery<BestsellersResult>({
    queryKey: ["home-bestsellers", branchId, limit, days],
    enabled: !!branchId,
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_branch_bestsellers" as any, {
        p_branch_id: branchId!,
        p_days: days,
        p_limit: limit,
      });
      if (error) throw error;
      const rows = (data || []) as BestsellerRow[];
      const ids = rows.map((r) => r.product_id);
      const fromSales = await fetchProductsByIds(ids, branchId!);
      if (fromSales.length > 0) return { products: fromSales, source: "sales" as const };

      const { data: featured, error: fErr } = await supabase
        .from("products")
        .select(PRODUCT_LIST_SELECT)
        .eq("is_active", true)
        .eq("is_featured", true)
        .eq("branch_id", branchId!)
        .gt("stock_quantity", 0)
        .order("sort_order")
        .limit(limit);
      if (fErr) throw fErr;
      const list = normalizeStorefrontProducts((featured || []) as unknown as Product[]);
      return { products: list, source: list.length ? ("featured" as const) : ("none" as const) };
    },
  });
}

/** Products the signed-in customer already received (delivered), most reordered first. */
export function useOrderAgainProducts(limit = 12, enabled = true) {
  const { selectedBranch } = useBranch();
  const branchId = selectedBranch?.id;
  return useQuery<Product[]>({
    queryKey: ["home-order-again", branchId, limit],
    enabled: !!branchId && enabled,
    staleTime: 2 * 60_000,
    queryFn: async () => {
      const { data: sess } = await supabase.auth.getSession();
      if (!sess.session) return [];
      const { data, error } = await supabase.rpc("get_my_reorder_products" as any, {
        p_branch_id: branchId!,
        p_limit: limit,
      });
      if (error) throw error;
      const ids = ((data || []) as { product_id: string }[]).map((r) => r.product_id);
      return fetchProductsByIds(ids, branchId!);
    },
  });
}

/** Products currently carrying a live discount (schedule + channel respected). */
export function useBranchOfferProducts(maxScan = 300) {
  const { selectedBranch } = useBranch();
  const branchId = selectedBranch?.id;
  return useQuery<Product[]>({
    queryKey: ["home-offers", branchId, maxScan],
    enabled: !!branchId,
    staleTime: 60_000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("products")
        .select(PRODUCT_LIST_SELECT)
        .eq("is_active", true)
        .eq("branch_id", branchId!)
        .gt("stock_quantity", 0)
        .not("original_price", "is", null)
        .order("sort_order")
        .limit(maxScan);
      if (error) throw error;
      return normalizeStorefrontProducts((data || []) as unknown as Product[]).filter(hasLiveDiscount);
    },
  });
}

/** Products whose `extra_label` (or name) matches the section label pattern. */
export function useLabelProducts(pattern: string | undefined, maxScan = 300, enabled = true) {
  const { selectedBranch } = useBranch();
  const branchId = selectedBranch?.id;
  return useQuery<Product[]>({
    queryKey: ["home-label-products", branchId, pattern, maxScan],
    enabled: !!branchId && !!pattern && enabled,
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("products")
        .select(PRODUCT_LIST_SELECT)
        .eq("is_active", true)
        .eq("branch_id", branchId!)
        .gt("stock_quantity", 0)
        .not("extra_label", "is", null)
        .order("sort_order")
        .limit(maxScan);
      if (error) throw error;
      return normalizeStorefrontProducts((data || []) as unknown as Product[]).filter((p) =>
        labelMatches(p.extra_label, pattern),
      );
    },
  });
}

export function useNewArrivals(limit = 12, enabled = true) {
  const { selectedBranch } = useBranch();
  const branchId = selectedBranch?.id;
  return useQuery<Product[]>({
    queryKey: ["home-new-arrivals", branchId, limit],
    enabled: !!branchId && enabled,
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("products")
        .select(PRODUCT_LIST_SELECT)
        .eq("is_active", true)
        .eq("branch_id", branchId!)
        .gt("stock_quantity", 0)
        .order("created_at", { ascending: false })
        .limit(limit);
      if (error) throw error;
      return normalizeStorefrontProducts((data || []) as unknown as Product[]);
    },
  });
}

export function useUnderPriceProducts(priceMax: number | undefined, limit = 12, enabled = true) {
  const { selectedBranch } = useBranch();
  const branchId = selectedBranch?.id;
  return useQuery<Product[]>({
    queryKey: ["home-under-price", branchId, priceMax, limit],
    enabled: !!branchId && !!priceMax && enabled,
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("products")
        .select(PRODUCT_LIST_SELECT)
        .eq("is_active", true)
        .eq("branch_id", branchId!)
        .gt("stock_quantity", 0)
        .gt("price", 0)
        .lte("price", priceMax!)
        .order("sort_order")
        .limit(limit);
      if (error) throw error;
      return normalizeStorefrontProducts((data || []) as unknown as Product[]);
    },
  });
}
