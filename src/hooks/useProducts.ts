import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import type { Product } from "@/types/product";
import { useBranch } from "@/contexts/BranchContext";
import { CATALOG_BRANCH_PRODUCT_SELECT, CATALOG_BRANCH_VIEW } from "@/lib/catalog";
import { normalizeStorefrontProduct, normalizeStorefrontProducts } from "@/lib/offer-schedule";
import {
  DEFAULT_FILTERS,
  parseFacets,
  type CategoryFacets,
  type CategoryFilters,
} from "@/lib/product-filters";

const OFFER_SCHEDULE_COLUMNS =
  "offer_channel, offer_unit, offer_starts_at, offer_ends_at, offer_enabled, alt_unit, alt_price, alt_original_price, units_per_pack";

/** Lean columns for grids/lists — skip gallery/description blobs. */
export const PRODUCT_LIST_SELECT = `id, name, name_en, price, original_price, image, category_id, unit, is_active, is_featured, sort_order, extra_label, brand, size_label, branch_id, stock_quantity, created_at, ${OFFER_SCHEDULE_COLUMNS}`;

const PRODUCT_DETAIL_SELECT = `id, name, name_en, price, original_price, image, category_id, unit, description, is_active, is_featured, sort_order, barcode, brand, origin_country, size_label, product_form, gallery_urls, extra_label, stock_quantity, cost_price, branch_id, ${OFFER_SCHEDULE_COLUMNS}`;

/** Resolve a product id (legacy or canonical) to the selected branch overlay when needed. */
async function resolveProductForBranch(productId: string, branchId: string): Promise<Product | null> {
  const { data: mapped } = await supabase
    .from("product_id_map" as any)
    .select("canonical_product_id")
    .eq("legacy_product_id", productId)
    .maybeSingle();
  const catalogId =
    (mapped as { canonical_product_id?: string } | null)?.canonical_product_id || productId;

  const { data, error } = await supabase
    .from(CATALOG_BRANCH_VIEW as any)
    .select(CATALOG_BRANCH_PRODUCT_SELECT)
    .eq("branch_id", branchId)
    .eq("catalog_id", catalogId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const row = data as Product & { is_active?: boolean };
  if (row.is_active === false) return null;
  return normalizeStorefrontProduct(row as unknown as Product);
}

export const CATEGORY_PAGE_SIZE = 28;
export const HOME_RAIL_LIMIT = 7;
export const FEATURED_LIMIT = 14;
export const SIMILAR_LIMIT = 8;

type ListOpts = { limit?: number };

export const useProducts = (categoryId?: string, opts?: ListOpts) => {
  const { selectedBranch } = useBranch();
  const branchId = selectedBranch?.id;
  const limit = opts?.limit;
  return useQuery<Product[]>({
    queryKey: ["products", categoryId, branchId, limit ?? "all"],
    enabled: !!branchId && !!categoryId,
    staleTime: 60_000,
    queryFn: async () => {
      let query = supabase
        .from("products")
        .select(PRODUCT_LIST_SELECT)
        .eq("is_active", true)
        .eq("branch_id", branchId!)
        .eq("category_id", categoryId!)
        .gt("stock_quantity", 0)
        .order("sort_order");
      if (limit != null) query = query.limit(limit);
      const { data, error } = await query;
      if (error) throw error;
      return normalizeStorefrontProducts((data || []) as unknown as Product[]);
    },
  });
};

/**
 * Paginated category grid — first page for paint, more on demand.
 * Reads the branch catalog overlay so price/stock/offer filters hit real columns.
 * `offerProductIds` lets a live quantity offer ("اشترِ 2 واحصل على 1") count as an offer.
 */
export const useCategoryProductsInfinite = (
  categoryId?: string,
  filters: CategoryFilters = DEFAULT_FILTERS,
  offerContext: { productIds?: string[]; coversCategory?: boolean } = {},
  pageSize: number = CATEGORY_PAGE_SIZE,
) => {
  const { selectedBranch } = useBranch();
  const branchId = selectedBranch?.id;
  const offerIds = offerContext.productIds ?? [];
  return useInfiniteQuery({
    queryKey: [
      "products-infinite",
      categoryId,
      branchId,
      pageSize,
      filters,
      offerContext.coversCategory ? "offer-all" : offerIds.join(","),
    ],
    enabled: !!branchId && !!categoryId,
    staleTime: 60_000,
    initialPageParam: 0,
    queryFn: async ({ pageParam }) => {
      const from = pageParam * pageSize;
      const to = from + pageSize - 1;
      let query = supabase
        .from(CATALOG_BRANCH_VIEW as any)
        // the first page carries the filtered total so the UI can label it
        .select(CATALOG_BRANCH_PRODUCT_SELECT, pageParam === 0 ? { count: "exact" } : undefined)
        .eq("is_active", true)
        .eq("branch_id", branchId!)
        .eq("category_id", categoryId!);

      if (filters.inStockOnly) query = query.gt("stock_quantity", 0);
      if (filters.minPrice != null) query = query.gte("price", filters.minPrice);
      if (filters.maxPrice != null) query = query.lte("price", filters.maxPrice);
      if (filters.brands.length) query = query.in("brand", filters.brands);
      if (filters.units.length) query = query.in("unit", filters.units);
      if (filters.onOfferOnly && !offerContext.coversCategory) {
        query = offerIds.length
          ? query.or(`has_offer.eq.true,id.in.(${offerIds.join(",")})`)
          : query.eq("has_offer", true);
      }

      if (filters.sort === "price_asc") query = query.order("price", { ascending: true });
      else if (filters.sort === "price_desc") query = query.order("price", { ascending: false });
      else if (filters.sort === "newest") query = query.order("created_at", { ascending: false });
      else query = query.order("sort_order");

      const { data, error, count } = await query.range(from, to);
      if (error) throw error;
      const rows = normalizeStorefrontProducts((data || []) as unknown as Product[]);
      return {
        rows,
        total: count ?? null,
        nextPage: rows.length === pageSize ? pageParam + 1 : undefined,
      };
    },
    getNextPageParam: (last) => last.nextPage,
  });
};

/** Brand / unit / price options for the current branch + category. */
export const useCategoryFacets = (categoryId?: string, inStockOnly = true) => {
  const { selectedBranch } = useBranch();
  const branchId = selectedBranch?.id;
  return useQuery<CategoryFacets>({
    queryKey: ["category-facets", categoryId, branchId, inStockOnly],
    enabled: !!branchId && !!categoryId,
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const { data, error } = await (supabase as any).rpc("category_filter_facets", {
        p_branch_id: branchId,
        p_category_id: categoryId,
        p_in_stock_only: inStockOnly,
      });
      if (error) throw error;
      return parseFacets(data);
    },
  });
};

export const useFeaturedProducts = (limit: number = FEATURED_LIMIT) => {
  const { selectedBranch } = useBranch();
  const branchId = selectedBranch?.id;
  return useQuery<Product[]>({
    queryKey: ["featured-products", branchId, limit],
    enabled: !!branchId,
    staleTime: 60_000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("products")
        .select(PRODUCT_LIST_SELECT)
        .eq("is_active", true)
        .eq("is_featured", true)
        .eq("branch_id", branchId!)
        .gt("stock_quantity", 0)
        .order("sort_order")
        .limit(limit);
      if (error) throw error;
      return normalizeStorefrontProducts((data || []) as unknown as Product[]);
    },
  });
};

/**
 * Load a product by id even before branch selection (SEO / deep links).
 * Content renders behind the forced branch picker; after a branch is chosen,
 * remap to that branch's catalog overlay when the row belongs elsewhere.
 */
export const useProduct = (id?: string) => {
  const { selectedBranch } = useBranch();
  const branchId = selectedBranch?.id;
  return useQuery<Product | null>({
    queryKey: ["product", id, branchId ?? "any"],
    enabled: !!id,
    staleTime: 60_000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("products")
        .select(PRODUCT_DETAIL_SELECT)
        .eq("id", id!)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;

      const product = normalizeStorefrontProduct(data as unknown as Product);
      if (branchId && product.branch_id && product.branch_id !== branchId) {
        const remapped = await resolveProductForBranch(id!, branchId);
        if (remapped) return remapped;
        // Keep SEO content visible; cart remap handles availability after switch.
      }
      return product;
    },
  });
};

export const useAllProducts = () => {
  const { selectedBranch } = useBranch();
  const branchId = selectedBranch?.id;
  return useQuery<Product[]>({
    queryKey: ["all-products", branchId],
    enabled: !!branchId,
    staleTime: 60_000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("products")
        .select(PRODUCT_LIST_SELECT)
        .eq("is_active", true)
        .eq("branch_id", branchId!)
        .gt("stock_quantity", 0)
        .order("sort_order")
        .limit(500);
      if (error) throw error;
      return normalizeStorefrontProducts((data || []) as unknown as Product[]);
    },
  });
};
