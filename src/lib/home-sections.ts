import type { Product } from "@/types/product";
import { discountPercent } from "@/lib/home-layout";

/** Saudi weekend window: Thursday evening, Friday and Saturday. */
export function isWeekendWindow(date: Date = new Date()): boolean {
  const day = date.getDay(); // 0 Sun … 4 Thu, 5 Fri, 6 Sat
  if (day === 5 || day === 6) return true;
  return day === 4 && date.getHours() >= 16;
}

export function sortByDiscount(products: Product[]): Product[] {
  return [...products].sort(
    (a, b) =>
      discountPercent(b.price, b.original_price) - discountPercent(a.price, a.original_price) ||
      (a.sort_order ?? 0) - (b.sort_order ?? 0),
  );
}

export function uniqueById(products: Product[]): Product[] {
  const seen = new Set<string>();
  const out: Product[] = [];
  for (const p of products) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    out.push(p);
  }
  return out;
}

/**
 * Weekend offers = products explicitly labelled for the weekend (any day)
 * plus, during the weekend window, the best live discounts of the branch.
 */
export function pickWeekendOffers(
  labelled: Product[],
  liveOffers: Product[],
  max: number,
  date: Date = new Date(),
): Product[] {
  const labelledOffers = sortByDiscount(labelled);
  const extra = isWeekendWindow(date) ? sortByDiscount(liveOffers) : [];
  return uniqueById([...labelledOffers, ...extra]).slice(0, max);
}

/** Today's offers: best live discounts first. */
export function pickTodayOffers(liveOffers: Product[], max: number): Product[] {
  return sortByDiscount(liveOffers).slice(0, max);
}
