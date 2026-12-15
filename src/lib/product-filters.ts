/**
 * Storefront category filters. State lives in the URL so a filtered list can be
 * refreshed or shared, and every filter maps to a real query on
 * catalog_branch_products (branch price / stock overlay).
 */

export type ProductSort = "default" | "price_asc" | "price_desc" | "newest";

export type CategoryFilters = {
  minPrice: number | null;
  maxPrice: number | null;
  brands: string[];
  units: string[];
  inStockOnly: boolean;
  onOfferOnly: boolean;
  sort: ProductSort;
};

export type FacetOption = { name: string; count: number };

export type CategoryFacets = {
  brands: FacetOption[];
  units: FacetOption[];
  min_price: number;
  max_price: number;
  offers_count: number;
  in_stock_count: number;
  total: number;
};

export const EMPTY_FACETS: CategoryFacets = {
  brands: [],
  units: [],
  min_price: 0,
  max_price: 0,
  offers_count: 0,
  in_stock_count: 0,
  total: 0,
};

export const DEFAULT_FILTERS: CategoryFilters = {
  minPrice: null,
  maxPrice: null,
  brands: [],
  units: [],
  inStockOnly: true,
  onOfferOnly: false,
  sort: "default",
};

export const SORT_OPTIONS: { value: ProductSort; ar: string; en: string }[] = [
  { value: "default", ar: "الترتيب الافتراضي", en: "Default" },
  { value: "price_asc", ar: "الأقل سعراً", en: "Price: low to high" },
  { value: "price_desc", ar: "الأعلى سعراً", en: "Price: high to low" },
  { value: "newest", ar: "الأحدث", en: "Newest" },
];

export function parseFacets(raw: unknown): CategoryFacets {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const list = (value: unknown): FacetOption[] =>
    Array.isArray(value)
      ? value
          .map((o) => {
            const row = (o || {}) as Record<string, unknown>;
            return { name: String(row.name ?? "").trim(), count: Number(row.count ?? 0) };
          })
          .filter((o) => o.name.length > 0)
      : [];
  return {
    brands: list(v.brands),
    units: list(v.units),
    min_price: Number(v.min_price ?? 0),
    max_price: Number(v.max_price ?? 0),
    offers_count: Number(v.offers_count ?? 0),
    in_stock_count: Number(v.in_stock_count ?? 0),
    total: Number(v.total ?? 0),
  };
}

/** Number of filters the shopper actively changed (drives the badge on the button). */
export function activeFilterCount(f: CategoryFilters): number {
  let n = 0;
  if (f.minPrice != null || f.maxPrice != null) n += 1;
  if (f.brands.length) n += 1;
  if (f.units.length) n += 1;
  if (!f.inStockOnly) n += 1;
  if (f.onOfferOnly) n += 1;
  if (f.sort !== "default") n += 1;
  return n;
}

export function isDefaultFilters(f: CategoryFilters): boolean {
  return activeFilterCount(f) === 0;
}

function numberOrNull(value: string | null): number | null {
  if (!value) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function filtersFromSearchParams(params: URLSearchParams): CategoryFilters {
  const list = (key: string) =>
    (params.get(key) || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  const sort = params.get("sort") as ProductSort | null;
  return {
    minPrice: numberOrNull(params.get("min")),
    maxPrice: numberOrNull(params.get("max")),
    brands: list("brand"),
    units: list("unit"),
    // in-stock is the default view, so the URL only ever records the opt-out
    inStockOnly: params.get("stock") !== "all",
    onOfferOnly: params.get("offers") === "1",
    sort: SORT_OPTIONS.some((o) => o.value === sort) ? (sort as ProductSort) : "default",
  };
}

export function filtersToSearchParams(f: CategoryFilters): Record<string, string> {
  const out: Record<string, string> = {};
  if (f.minPrice != null) out.min = String(f.minPrice);
  if (f.maxPrice != null) out.max = String(f.maxPrice);
  if (f.brands.length) out.brand = f.brands.join(",");
  if (f.units.length) out.unit = f.units.join(",");
  if (!f.inStockOnly) out.stock = "all";
  if (f.onOfferOnly) out.offers = "1";
  if (f.sort !== "default") out.sort = f.sort;
  return out;
}

const FILTER_KEYS = ["min", "max", "brand", "unit", "stock", "offers", "sort"] as const;

/**
 * Write the filters into an existing query string without dropping params that
 * belong to someone else (e.g. `?location=` from the branch picker).
 */
export function applyFiltersToParams(
  current: URLSearchParams,
  filters: CategoryFilters,
): URLSearchParams {
  const next = new URLSearchParams(current);
  for (const key of FILTER_KEYS) next.delete(key);
  for (const [key, value] of Object.entries(filtersToSearchParams(filters))) {
    next.set(key, value);
  }
  return next;
}

/** Keep the typed range sane: non-negative and min <= max. */
export function normalizePriceRange(
  min: number | null,
  max: number | null,
): { minPrice: number | null; maxPrice: number | null } {
  const lo = min != null && Number.isFinite(min) && min > 0 ? Math.floor(min) : null;
  const hi = max != null && Number.isFinite(max) && max > 0 ? Math.ceil(max) : null;
  if (lo != null && hi != null && lo > hi) return { minPrice: hi, maxPrice: lo };
  return { minPrice: lo, maxPrice: hi };
}

export function toggleValue(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

/** Short Arabic summary of the applied filters, shown above the grid. */
export function filtersSummary(f: CategoryFilters): string[] {
  const parts: string[] = [];
  if (f.minPrice != null && f.maxPrice != null) {
    parts.push(`السعر ${f.minPrice} – ${f.maxPrice} ر.س`);
  } else if (f.maxPrice != null) {
    parts.push(`حتى ${f.maxPrice} ر.س`);
  } else if (f.minPrice != null) {
    parts.push(`من ${f.minPrice} ر.س`);
  }
  if (f.brands.length) parts.push(`العلامة: ${f.brands.join("، ")}`);
  if (f.units.length) parts.push(`الوحدة: ${f.units.join("، ")}`);
  if (f.onOfferOnly) parts.push("العروض فقط");
  if (!f.inStockOnly) parts.push("يشمل غير المتوفر");
  return parts;
}
