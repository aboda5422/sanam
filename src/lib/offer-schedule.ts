import { forAppChannelPrices, type OfferPriced } from "@/lib/offer-channel";

/**
 * Timed offers. The DB keeps the discounted `price` + `original_price` (list price);
 * the schedule decides when that discount is really visible / charged on the storefront.
 *  - offer_enabled === false     → offer hidden (list price charged)
 *  - offer_starts_at in future   → not started yet (list price charged)
 *  - offer_ends_at in the past   → ended; DB cron (expire_product_offers) restores the list price,
 *                                  the client does the same instantly until the cron runs.
 */
export type OfferScheduleFields = OfferPriced & {
  offer_starts_at?: string | null;
  offer_ends_at?: string | null;
  offer_enabled?: boolean | null;
  offer_unit?: string | null;
  alt_price?: number | null;
  alt_original_price?: number | null;
};

function ts(value: string | null | undefined): number | null {
  if (!value) return null;
  const n = new Date(value).getTime();
  return Number.isFinite(n) ? n : null;
}

/** True when the offer window allows the discount right now (or there is no schedule). */
export function isOfferScheduleLive(p: OfferScheduleFields, now: number = Date.now()): boolean {
  if (p.offer_enabled === false) return false;
  const start = ts(p.offer_starts_at);
  const end = ts(p.offer_ends_at);
  if (start != null && start > now) return false;
  if (end != null && end <= now) return false;
  return true;
}

/** Milliseconds left until the offer ends, or null when no end / not live / already ended. */
export function offerMsRemaining(p: OfferScheduleFields, now: number = Date.now()): number | null {
  const end = ts(p.offer_ends_at);
  if (end == null || end <= now) return null;
  if (!isOfferScheduleLive(p, now)) return null;
  return end - now;
}

/** Short Arabic/English countdown for cards: «ينتهي خلال 5 س». Only shown for ≤ 72h. */
export function offerEndsLabel(
  p: OfferScheduleFields,
  lang: "ar" | "en" = "ar",
  now: number = Date.now(),
): string | null {
  const ms = offerMsRemaining(p, now);
  if (ms == null || ms > 72 * 3600_000) return null;
  const hours = Math.floor(ms / 3600_000);
  const minutes = Math.max(1, Math.floor((ms % 3600_000) / 60_000));
  if (lang === "en") {
    return hours >= 1 ? `Ends in ${hours}h` : `Ends in ${minutes}m`;
  }
  if (hours >= 24) return `ينتهي خلال ${Math.floor(hours / 24)} يوم`;
  return hours >= 1 ? `ينتهي خلال ${hours} س` : `ينتهي خلال ${minutes} د`;
}

/**
 * When the schedule is not live: charge the list price and drop the discount marker.
 * Primary / alt units follow `offer_unit` like the rest of the offer code.
 */
export function applyOfferSchedule<T extends OfferScheduleFields>(p: T, now: number = Date.now()): T {
  if (isOfferScheduleLive(p, now)) return p;
  const unit = p.offer_unit || "primary";
  const next: T = { ...p };
  const primaryOffer =
    (unit === "primary" || unit === "both") &&
    p.original_price != null &&
    Number(p.original_price) > Number(p.price);
  const altOffer =
    (unit === "alt" || unit === "both") &&
    p.alt_original_price != null &&
    Number(p.alt_original_price) > Number(p.alt_price ?? 0);
  if (primaryOffer) {
    next.price = Number(p.original_price);
    next.original_price = null;
  }
  if (altOffer) {
    next.alt_price = Number(p.alt_original_price);
    next.alt_original_price = null;
  }
  return next;
}

/** Everything the storefront needs before showing / charging a product: schedule, then channel. */
export function normalizeStorefrontProduct<T extends OfferScheduleFields>(p: T, now: number = Date.now()): T {
  return forAppChannelPrices(applyOfferSchedule(p, now));
}

export function normalizeStorefrontProducts<T extends OfferScheduleFields>(list: T[], now: number = Date.now()): T[] {
  return list.map((p) => normalizeStorefrontProduct(p, now));
}

/** True when the (already normalized) product still carries a visible discount. */
export function hasLiveDiscount(p: OfferPriced): boolean {
  return p.original_price != null && Number(p.original_price) > Number(p.price);
}
