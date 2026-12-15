/**
 * Quantity offers ("اشترِ 2 واحصل على 1").
 *
 * The math here mirrors public.quantity_offer_compute 1:1 so the cart preview matches
 * what create_order_with_stock will charge. The server stays the source of truth: it
 * recomputes the discount from the live rules and branch prices on every order.
 */

export type QuantityOfferScope = "product" | "category" | "all";

export type QuantityOffer = {
  id: string;
  title: string;
  description: string | null;
  buy_quantity: number;
  get_quantity: number;
  reward_percent: number;
  scope_kind: QuantityOfferScope;
  product_id: string | null;
  category_id: string | null;
  branch_ids: string[] | null;
  starts_at: string | null;
  ends_at: string | null;
  is_active: boolean;
  max_rewards_per_order: number | null;
  priority: number;
};

export type OfferTarget = {
  productId: string;
  categoryId?: string | null;
  branchId?: string | null;
};

export type OfferLineResult = {
  offer: QuantityOffer;
  freeQuantity: number;
  discount: number;
};

export function isOfferLive(offer: QuantityOffer, now: Date = new Date()): boolean {
  if (!offer.is_active) return false;
  if (offer.starts_at && new Date(offer.starts_at).getTime() > now.getTime()) return false;
  if (offer.ends_at && new Date(offer.ends_at).getTime() < now.getTime()) return false;
  return true;
}

export function offerAppliesTo(offer: QuantityOffer, target: OfferTarget): boolean {
  const branches = offer.branch_ids;
  if (branches && branches.length > 0) {
    if (!target.branchId || !branches.includes(target.branchId)) return false;
  }
  if (offer.scope_kind === "all") return true;
  if (offer.scope_kind === "product") return offer.product_id === target.productId;
  return !!target.categoryId && offer.category_id === target.categoryId;
}

/** Group size = buy + get: every full group earns `get_quantity` rewarded units. */
export function freeUnitsFor(offer: QuantityOffer, quantity: number): number {
  const groupSize = offer.buy_quantity + offer.get_quantity;
  if (groupSize <= 0 || quantity < groupSize) return 0;
  const units = Math.floor(quantity / groupSize) * offer.get_quantity;
  if (offer.max_rewards_per_order != null) return Math.min(units, offer.max_rewards_per_order);
  return units;
}

export function offerDiscountFor(offer: QuantityOffer, quantity: number, unitPrice: number): number {
  const free = freeUnitsFor(offer, quantity);
  if (free <= 0 || unitPrice <= 0) return 0;
  return Math.round(free * unitPrice * (offer.reward_percent / 100) * 100) / 100;
}

/** Best live rule for a product regardless of quantity (used for storefront badges). */
export function badgeOfferFor(
  offers: QuantityOffer[] | undefined,
  target: OfferTarget,
  now: Date = new Date(),
): QuantityOffer | null {
  if (!offers?.length) return null;
  const matches = offers.filter((o) => isOfferLive(o, now) && offerAppliesTo(o, target));
  if (!matches.length) return null;
  return matches.sort((a, b) => {
    const scopeRank = (o: QuantityOffer) => (o.scope_kind === "product" ? 0 : o.scope_kind === "category" ? 1 : 2);
    return scopeRank(a) - scopeRank(b) || b.priority - a.priority;
  })[0];
}

/** Best rule for one cart line, picked by the discount it actually produces. */
export function bestOfferForLine(
  offers: QuantityOffer[] | undefined,
  target: OfferTarget,
  quantity: number,
  unitPrice: number,
  now: Date = new Date(),
): OfferLineResult | null {
  if (!offers?.length) return null;
  let best: OfferLineResult | null = null;
  for (const offer of offers) {
    if (!isOfferLive(offer, now) || !offerAppliesTo(offer, target)) continue;
    const freeQuantity = freeUnitsFor(offer, quantity);
    if (freeQuantity <= 0) continue;
    const discount = offerDiscountFor(offer, quantity, unitPrice);
    if (discount <= 0) continue;
    if (!best || discount > best.discount || (discount === best.discount && offer.priority > best.offer.priority)) {
      best = { offer, freeQuantity, discount };
    }
  }
  return best;
}

export type OfferCartLine = {
  productId: string;
  categoryId?: string | null;
  quantity: number;
  unitPrice: number;
};

export type CartOffersResult = {
  discount: number;
  /** Keyed by product id for easy lookup next to each cart row. */
  byProduct: Record<string, OfferLineResult>;
};

export function computeCartOffers(
  lines: OfferCartLine[],
  offers: QuantityOffer[] | undefined,
  branchId?: string | null,
  now: Date = new Date(),
): CartOffersResult {
  const byProduct: Record<string, OfferLineResult> = {};
  let discount = 0;
  for (const line of lines) {
    const result = bestOfferForLine(
      offers,
      { productId: line.productId, categoryId: line.categoryId, branchId },
      line.quantity,
      line.unitPrice,
      now,
    );
    if (!result) continue;
    byProduct[line.productId] = result;
    discount += result.discount;
  }
  return { discount: Math.round(discount * 100) / 100, byProduct };
}

/** Short Arabic/English label for badges, e.g. "اشترِ 2 واحصل على 1 مجاناً". */
export function offerBadgeLabel(offer: QuantityOffer, lang: "ar" | "en" = "ar"): string {
  const free = offer.reward_percent >= 100;
  if (lang === "en") {
    return free
      ? `Buy ${offer.buy_quantity} get ${offer.get_quantity} free`
      : `Buy ${offer.buy_quantity} get ${offer.get_quantity} at ${offer.reward_percent}% off`;
  }
  return free
    ? `اشترِ ${offer.buy_quantity} واحصل على ${offer.get_quantity} مجاناً`
    : `اشترِ ${offer.buy_quantity} واحصل على ${offer.get_quantity} بخصم ${offer.reward_percent}%`;
}

/** Nudge shown when the customer is close to earning the reward. */
export function unitsToNextReward(offer: QuantityOffer, quantity: number): number {
  const groupSize = offer.buy_quantity + offer.get_quantity;
  if (groupSize <= 0) return 0;
  if (offer.max_rewards_per_order != null && freeUnitsFor(offer, quantity) >= offer.max_rewards_per_order) {
    return 0;
  }
  return groupSize - (quantity % groupSize);
}

export function parseQuantityOffer(row: Record<string, unknown>): QuantityOffer {
  return {
    id: String(row.id),
    title: String(row.title ?? ""),
    description: (row.description as string) ?? null,
    buy_quantity: Number(row.buy_quantity ?? 0),
    get_quantity: Number(row.get_quantity ?? 0),
    reward_percent: Number(row.reward_percent ?? 100),
    scope_kind: (row.scope_kind as QuantityOfferScope) ?? "product",
    product_id: (row.product_id as string) ?? null,
    category_id: (row.category_id as string) ?? null,
    branch_ids: (row.branch_ids as string[]) ?? null,
    starts_at: (row.starts_at as string) ?? null,
    ends_at: (row.ends_at as string) ?? null,
    is_active: row.is_active !== false,
    max_rewards_per_order:
      row.max_rewards_per_order == null ? null : Number(row.max_rewards_per_order),
    priority: Number(row.priority ?? 0),
  };
}
