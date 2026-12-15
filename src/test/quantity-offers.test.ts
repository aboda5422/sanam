import { describe, it, expect } from "vitest";
import {
  badgeOfferFor,
  bestOfferForLine,
  computeCartOffers,
  freeUnitsFor,
  isOfferLive,
  offerAppliesTo,
  offerBadgeLabel,
  offerDiscountFor,
  unitsToNextReward,
  type QuantityOffer,
} from "@/lib/quantity-offers";

const base: QuantityOffer = {
  id: "offer-1",
  title: "اشترِ 2 واحصل على 1",
  description: null,
  buy_quantity: 2,
  get_quantity: 1,
  reward_percent: 100,
  scope_kind: "product",
  product_id: "p1",
  category_id: null,
  branch_ids: null,
  starts_at: null,
  ends_at: null,
  is_active: true,
  max_rewards_per_order: null,
  priority: 0,
};

const now = new Date("2026-12-15T12:00:00Z");

describe("quantity offer math", () => {
  it("rewards one unit per full group", () => {
    expect(freeUnitsFor(base, 1)).toBe(0);
    expect(freeUnitsFor(base, 2)).toBe(0);
    expect(freeUnitsFor(base, 3)).toBe(1);
    expect(freeUnitsFor(base, 5)).toBe(1);
    expect(freeUnitsFor(base, 6)).toBe(2);
    expect(freeUnitsFor(base, 7)).toBe(2);
  });

  it("honours the per-order reward cap", () => {
    const capped = { ...base, max_rewards_per_order: 1 };
    expect(freeUnitsFor(capped, 9)).toBe(1);
  });

  it("prices free units at the reward percentage", () => {
    expect(offerDiscountFor(base, 3, 5)).toBe(5);
    expect(offerDiscountFor({ ...base, reward_percent: 50 }, 3, 5)).toBe(2.5);
    expect(offerDiscountFor(base, 2, 5)).toBe(0);
  });

  it("counts units left before the next reward", () => {
    expect(unitsToNextReward(base, 1)).toBe(2);
    expect(unitsToNextReward(base, 2)).toBe(1);
    expect(unitsToNextReward(base, 3)).toBe(3);
    expect(unitsToNextReward({ ...base, max_rewards_per_order: 1 }, 3)).toBe(0);
  });
});

describe("quantity offer eligibility", () => {
  it("respects the schedule and the active flag", () => {
    expect(isOfferLive(base, now)).toBe(true);
    expect(isOfferLive({ ...base, is_active: false }, now)).toBe(false);
    expect(isOfferLive({ ...base, starts_at: "2026-12-16T00:00:00Z" }, now)).toBe(false);
    expect(isOfferLive({ ...base, ends_at: "2026-12-14T00:00:00Z" }, now)).toBe(false);
  });

  it("respects product, category and branch scope", () => {
    expect(offerAppliesTo(base, { productId: "p1" })).toBe(true);
    expect(offerAppliesTo(base, { productId: "p2" })).toBe(false);

    const byCategory = { ...base, scope_kind: "category" as const, product_id: null, category_id: "c1" };
    expect(offerAppliesTo(byCategory, { productId: "p9", categoryId: "c1" })).toBe(true);
    expect(offerAppliesTo(byCategory, { productId: "p9", categoryId: "c2" })).toBe(false);

    const everything = { ...base, scope_kind: "all" as const, product_id: null };
    expect(offerAppliesTo(everything, { productId: "anything" })).toBe(true);

    const branchScoped = { ...base, branch_ids: ["b1"] };
    expect(offerAppliesTo(branchScoped, { productId: "p1", branchId: "b1" })).toBe(true);
    expect(offerAppliesTo(branchScoped, { productId: "p1", branchId: "b2" })).toBe(false);
    expect(offerAppliesTo(branchScoped, { productId: "p1" })).toBe(false);
  });

  it("picks the rule that discounts the most for a line", () => {
    const weak = { ...base, id: "weak", buy_quantity: 5, get_quantity: 1 };
    const strong = { ...base, id: "strong" };
    const result = bestOfferForLine([weak, strong], { productId: "p1" }, 6, 10, now);
    expect(result?.offer.id).toBe("strong");
    expect(result?.freeQuantity).toBe(2);
    expect(result?.discount).toBe(20);
  });

  it("prefers product scope for the storefront badge", () => {
    const wide = { ...base, id: "wide", scope_kind: "all" as const, product_id: null };
    expect(badgeOfferFor([wide, base], { productId: "p1" }, now)?.id).toBe("offer-1");
    expect(badgeOfferFor([wide], { productId: "p1" }, now)?.id).toBe("wide");
    expect(badgeOfferFor([], { productId: "p1" }, now)).toBeNull();
  });
});

describe("cart totals", () => {
  it("sums rewards across lines and keys them by product", () => {
    const second: QuantityOffer = { ...base, id: "offer-2", product_id: "p2", get_quantity: 2, buy_quantity: 4 };
    const result = computeCartOffers(
      [
        { productId: "p1", quantity: 3, unitPrice: 5 },
        { productId: "p2", quantity: 6, unitPrice: 2 },
        { productId: "p3", quantity: 10, unitPrice: 9 },
      ],
      [base, second],
      null,
      now,
    );
    expect(result.discount).toBe(9);
    expect(result.byProduct.p1.discount).toBe(5);
    expect(result.byProduct.p2.freeQuantity).toBe(2);
    expect(result.byProduct.p3).toBeUndefined();
  });

  it("returns nothing when no rule is live", () => {
    const result = computeCartOffers([{ productId: "p1", quantity: 9, unitPrice: 5 }], [], null, now);
    expect(result.discount).toBe(0);
    expect(result.byProduct).toEqual({});
  });
});

describe("labels", () => {
  it("describes free and discounted rewards", () => {
    expect(offerBadgeLabel(base)).toBe("اشترِ 2 واحصل على 1 مجاناً");
    expect(offerBadgeLabel({ ...base, reward_percent: 50 })).toBe("اشترِ 2 واحصل على 1 بخصم 50%");
    expect(offerBadgeLabel(base, "en")).toBe("Buy 2 get 1 free");
  });
});
