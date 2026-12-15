import type { Product } from "@/types/product";

/** One resolved line coming from `get_reorder_lines` (product_id = this branch's product or null). */
export type ReorderLine = {
  order_item_id?: string;
  product_name: string | null;
  quantity: number;
  product_id: string | null;
};

export type ReorderSkipReason = "not_found" | "inactive" | "out_of_stock";

export type ReorderSkipped = {
  name: string;
  quantity: number;
  reason: ReorderSkipReason;
};

export type ReorderPlan = {
  /** Lines ready to be added to the cart (quantities already capped to stock). */
  items: { product: Product; quantity: number }[];
  skipped: ReorderSkipped[];
  /** Lines where the quantity was lowered because of stock. */
  reduced: { name: string; from: number; to: number }[];
};

/**
 * Pure planner: merge duplicate lines, match each to a live branch product, skip what is
 * unavailable (with reason) and cap quantities to stock.
 */
export function planReorder(lines: ReorderLine[], products: Product[]): ReorderPlan {
  const byId = new Map(products.map((p) => [p.id, p]));
  const merged = new Map<string, { name: string; quantity: number; productId: string | null }>();

  for (const line of lines) {
    const qty = Math.floor(Number(line.quantity) || 0);
    if (qty <= 0) continue;
    const name = (line.product_name || "").trim() || "صنف";
    const key = line.product_id ? `id:${line.product_id}` : `name:${name}`;
    const existing = merged.get(key);
    if (existing) existing.quantity += qty;
    else merged.set(key, { name, quantity: qty, productId: line.product_id });
  }

  const plan: ReorderPlan = { items: [], skipped: [], reduced: [] };

  for (const entry of merged.values()) {
    const product = entry.productId ? byId.get(entry.productId) : undefined;
    if (!product) {
      plan.skipped.push({ name: entry.name, quantity: entry.quantity, reason: "not_found" });
      continue;
    }
    if (product.is_active === false) {
      plan.skipped.push({ name: product.name || entry.name, quantity: entry.quantity, reason: "inactive" });
      continue;
    }
    const stock = product.stock_quantity;
    if (typeof stock === "number" && stock <= 0) {
      plan.skipped.push({ name: product.name || entry.name, quantity: entry.quantity, reason: "out_of_stock" });
      continue;
    }
    let qty = entry.quantity;
    if (typeof stock === "number" && stock < qty) {
      plan.reduced.push({ name: product.name || entry.name, from: qty, to: Math.floor(stock) });
      qty = Math.floor(stock);
    }
    plan.items.push({ product, quantity: qty });
  }

  return plan;
}

export function summarizeReorderSkips(skipped: ReorderSkipped[], max = 4): string {
  if (!skipped.length) return "";
  const names = skipped.slice(0, max).map((s) => s.name);
  const more = skipped.length > max ? ` و${skipped.length - max} أخرى` : "";
  return `${names.join("، ")}${more}`;
}
