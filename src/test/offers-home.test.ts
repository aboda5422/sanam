import { describe, expect, it } from "vitest";
import {
  applyOfferSchedule,
  hasLiveDiscount,
  isOfferScheduleLive,
  normalizeStorefrontProduct,
  offerEndsLabel,
} from "@/lib/offer-schedule";
import { planReorder, summarizeReorderSkips } from "@/lib/reorder";
import { isWeekendWindow, pickTodayOffers, pickWeekendOffers, sortByDiscount } from "@/lib/home-sections";
import { mergeHomeLayout } from "@/lib/home-layout";
import type { Product } from "@/types/product";

const NOW = new Date("2026-12-15T12:00:00Z").getTime();
const iso = (deltaMs: number) => new Date(NOW + deltaMs).toISOString();
const H = 3600_000;

const base = (over: Partial<Product> = {}): Product => ({
  id: "p1",
  name: "منتج",
  name_en: null,
  price: 8,
  original_price: 10,
  image: null,
  category_id: null,
  unit: "قطعة",
  description: null,
  is_active: true,
  is_featured: false,
  sort_order: 0,
  stock_quantity: 10,
  ...over,
});

describe("offer schedule", () => {
  it("no schedule → live", () => {
    expect(isOfferScheduleLive(base(), NOW)).toBe(true);
    expect(normalizeStorefrontProduct(base(), NOW).price).toBe(8);
  });

  it("not started yet → list price, no discount", () => {
    const p = normalizeStorefrontProduct(base({ offer_starts_at: iso(2 * H) }), NOW);
    expect(p.price).toBe(10);
    expect(p.original_price).toBeNull();
    expect(hasLiveDiscount(p)).toBe(false);
  });

  it("ended (cron not run yet) → list price", () => {
    const p = normalizeStorefrontProduct(base({ offer_ends_at: iso(-1 * H) }), NOW);
    expect(p.price).toBe(10);
    expect(p.original_price).toBeNull();
  });

  it("inside window → discount stays", () => {
    const p = normalizeStorefrontProduct(base({ offer_starts_at: iso(-H), offer_ends_at: iso(H) }), NOW);
    expect(p.price).toBe(8);
    expect(hasLiveDiscount(p)).toBe(true);
  });

  it("offer_enabled=false hides the offer", () => {
    expect(normalizeStorefrontProduct(base({ offer_enabled: false }), NOW).price).toBe(10);
  });

  it("cashier-only channel is not shown / charged in the app", () => {
    const p = normalizeStorefrontProduct(base({ offer_channel: "cashier" }), NOW);
    expect(p.price).toBe(10);
    expect(p.original_price).toBeNull();
  });

  it("alt unit offer is restored when expired, primary untouched", () => {
    const p = applyOfferSchedule(
      base({
        price: 10,
        original_price: null,
        alt_price: 1,
        alt_original_price: 1.5,
        offer_unit: "alt",
        offer_ends_at: iso(-H),
      }),
      NOW,
    );
    expect(p.alt_price).toBe(1.5);
    expect(p.alt_original_price).toBeNull();
    expect(p.price).toBe(10);
  });

  it("ends label only within 72h", () => {
    expect(offerEndsLabel(base({ offer_ends_at: iso(5 * H) }), "ar", NOW)).toBe("ينتهي خلال 5 س");
    expect(offerEndsLabel(base({ offer_ends_at: iso(100 * H) }), "ar", NOW)).toBeNull();
    expect(offerEndsLabel(base({ offer_ends_at: iso(30 * H) }), "ar", NOW)).toBe("ينتهي خلال 1 يوم");
    expect(offerEndsLabel(base({ offer_ends_at: iso(-H) }), "ar", NOW)).toBeNull();
  });
});

describe("reorder planner", () => {
  const a = base({ id: "a", name: "أ", stock_quantity: 10 });
  const b = base({ id: "b", name: "ب", stock_quantity: 2 });
  const c = base({ id: "c", name: "ج", stock_quantity: 0 });
  const d = base({ id: "d", name: "د", is_active: false });

  it("matches, merges duplicates, caps stock and lists skipped", () => {
    const plan = planReorder(
      [
        { product_name: "أ", quantity: 2, product_id: "a" },
        { product_name: "أ", quantity: 3, product_id: "a" },
        { product_name: "ب", quantity: 5, product_id: "b" },
        { product_name: "ج", quantity: 1, product_id: "c" },
        { product_name: "د", quantity: 1, product_id: "d" },
        { product_name: "قديم", quantity: 4, product_id: null },
        { product_name: "صفر", quantity: 0, product_id: "a" },
      ],
      [a, b, c, d],
    );
    expect(plan.items.map((i) => [i.product.id, i.quantity])).toEqual([
      ["a", 5],
      ["b", 2],
    ]);
    expect(plan.reduced).toEqual([{ name: "ب", from: 5, to: 2 }]);
    expect(plan.skipped.map((s) => [s.name, s.reason])).toEqual([
      ["ج", "out_of_stock"],
      ["د", "inactive"],
      ["قديم", "not_found"],
    ]);
    expect(summarizeReorderSkips(plan.skipped)).toBe("ج، د، قديم");
  });

  it("everything unavailable → empty items", () => {
    const plan = planReorder([{ product_name: "س", quantity: 1, product_id: "zzz" }], [a]);
    expect(plan.items).toHaveLength(0);
    expect(plan.skipped[0].reason).toBe("not_found");
  });

  it("summarize truncates long lists", () => {
    const skipped = Array.from({ length: 6 }, (_, i) => ({ name: `s${i}`, quantity: 1, reason: "inactive" as const }));
    expect(summarizeReorderSkips(skipped, 2)).toBe("s0، s1 و4 أخرى");
  });
});

describe("home sections helpers", () => {
  it("weekend window = Thu evening, Fri, Sat", () => {
    expect(isWeekendWindow(new Date("2026-12-17T18:00:00"))).toBe(true); // Thu 18:00
    expect(isWeekendWindow(new Date("2026-12-17T09:00:00"))).toBe(false); // Thu morning
    expect(isWeekendWindow(new Date("2026-12-18T10:00:00"))).toBe(true); // Fri
    expect(isWeekendWindow(new Date("2026-12-19T10:00:00"))).toBe(true); // Sat
    expect(isWeekendWindow(new Date("2026-12-20T10:00:00"))).toBe(false); // Sun
  });

  const o1 = base({ id: "o1", price: 9, original_price: 10 });
  const o2 = base({ id: "o2", price: 5, original_price: 10 });
  const o3 = base({ id: "o3", price: 7, original_price: 10 });

  it("sorts by discount desc and limits today's offers", () => {
    expect(sortByDiscount([o1, o2, o3]).map((p) => p.id)).toEqual(["o2", "o3", "o1"]);
    expect(pickTodayOffers([o1, o2, o3], 2).map((p) => p.id)).toEqual(["o2", "o3"]);
  });

  it("weekend offers: labelled always, live offers only in the weekend window, no duplicates", () => {
    const labelled = [o1];
    const weekday = pickWeekendOffers(labelled, [o1, o2, o3], 10, new Date("2026-12-14T10:00:00"));
    expect(weekday.map((p) => p.id)).toEqual(["o1"]);
    const friday = pickWeekendOffers(labelled, [o1, o2, o3], 10, new Date("2026-12-18T10:00:00"));
    expect(friday.map((p) => p.id)).toEqual(["o1", "o2", "o3"]);
    expect(pickWeekendOffers([], [o1, o2, o3], 2, new Date("2026-12-18T10:00:00"))).toHaveLength(2);
  });
});

describe("home layout wiring", () => {
  it("default layout has all sections the storefront renders", () => {
    const ids = mergeHomeLayout(null).sections.map((s) => s.id);
    for (const id of ["today_offers", "weekend_offers", "bestsellers", "order_again", "buy_more_save", "categories"]) {
      expect(ids).toContain(id);
    }
  });

  it("admin override (disabled + reorder) is preserved by the merge", () => {
    const layout = mergeHomeLayout({
      sections: [
        { id: "bestsellers", enabled: false, sortOrder: 0, title: "x", titleEn: "x" },
        { id: "today_offers", enabled: true, sortOrder: 2, title: "عروضي", titleEn: "Mine", maxItems: 5 },
      ],
    });
    const best = layout.sections.find((s) => s.id === "bestsellers")!;
    const today = layout.sections.find((s) => s.id === "today_offers")!;
    expect(best.enabled).toBe(false);
    expect(today.maxItems).toBe(5);
    expect(today.title).toBe("عروضي");
    expect(layout.sections[0].id).toBe("bestsellers");
  });
});
