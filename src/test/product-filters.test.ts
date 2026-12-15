import { describe, expect, it } from "vitest";
import {
  DEFAULT_FILTERS,
  activeFilterCount,
  applyFiltersToParams,
  filtersFromSearchParams,
  filtersToSearchParams,
  filtersSummary,
  isDefaultFilters,
  normalizePriceRange,
  parseFacets,
  toggleValue,
  type CategoryFilters,
} from "@/lib/product-filters";

const withFilters = (patch: Partial<CategoryFilters>): CategoryFilters => ({
  ...DEFAULT_FILTERS,
  ...patch,
});

describe("product filters", () => {
  it("treats the default state as empty", () => {
    expect(isDefaultFilters(DEFAULT_FILTERS)).toBe(true);
    expect(activeFilterCount(DEFAULT_FILTERS)).toBe(0);
    expect(filtersToSearchParams(DEFAULT_FILTERS)).toEqual({});
  });

  it("counts each applied group once", () => {
    const filters = withFilters({
      minPrice: 5,
      maxPrice: 20,
      brands: ["المراعي", "نادك"],
      units: ["كيلو"],
      inStockOnly: false,
      onOfferOnly: true,
      sort: "price_asc",
    });
    expect(activeFilterCount(filters)).toBe(6);
  });

  it("round-trips through the URL", () => {
    const filters = withFilters({
      minPrice: 3,
      maxPrice: 44,
      brands: ["المراعي"],
      units: ["1*1", "كرتون"],
      inStockOnly: false,
      onOfferOnly: true,
      sort: "price_desc",
    });
    const params = new URLSearchParams(filtersToSearchParams(filters));
    expect(filtersFromSearchParams(params)).toEqual(filters);
  });

  it("keeps unrelated query params such as the branch location", () => {
    const current = new URLSearchParams("location=riyadh-rimal&sort=price_asc&brand=نادك");
    const next = applyFiltersToParams(current, withFilters({ onOfferOnly: true }));
    expect(next.get("location")).toBe("riyadh-rimal");
    expect(next.get("sort")).toBeNull();
    expect(next.get("brand")).toBeNull();
    expect(next.get("offers")).toBe("1");
  });

  it("defaults to in-stock only and ignores unknown sorts", () => {
    const parsed = filtersFromSearchParams(new URLSearchParams("sort=cheapest&min=abc"));
    expect(parsed.inStockOnly).toBe(true);
    expect(parsed.sort).toBe("default");
    expect(parsed.minPrice).toBeNull();
  });

  it("swaps an inverted price range and drops junk", () => {
    expect(normalizePriceRange(50, 10)).toEqual({ minPrice: 10, maxPrice: 50 });
    expect(normalizePriceRange(-4, Number.NaN)).toEqual({ minPrice: null, maxPrice: null });
    expect(normalizePriceRange(2.4, 9.1)).toEqual({ minPrice: 2, maxPrice: 10 });
  });

  it("toggles multi-select values", () => {
    expect(toggleValue([], "a")).toEqual(["a"]);
    expect(toggleValue(["a", "b"], "a")).toEqual(["b"]);
  });

  it("parses facets defensively", () => {
    const facets = parseFacets({
      brands: [{ name: "المراعي", count: 4 }, { name: "", count: 9 }],
      units: null,
      min_price: "2",
      max_price: 30,
      total: 12,
    });
    expect(facets.brands).toEqual([{ name: "المراعي", count: 4 }]);
    expect(facets.units).toEqual([]);
    expect(facets.min_price).toBe(2);
    expect(facets.in_stock_count).toBe(0);
    expect(parseFacets(undefined).total).toBe(0);
  });

  it("summarises applied filters in Arabic", () => {
    const summary = filtersSummary(
      withFilters({ minPrice: 5, brands: ["نادك"], onOfferOnly: true, inStockOnly: false }),
    );
    expect(summary).toContain("من 5 ر.س");
    expect(filtersSummary(withFilters({ maxPrice: 3 }))).toContain("حتى 3 ر.س");
    expect(filtersSummary(withFilters({ minPrice: 5, maxPrice: 30 }))).toContain("السعر 5 – 30 ر.س");
    expect(summary).toContain("العلامة: نادك");
    expect(summary).toContain("العروض فقط");
    expect(summary).toContain("يشمل غير المتوفر");
  });
});
