/**
 * Out-of-stock substitutions. A line waiting on the customer blocks preparation until
 * they pick an alternative (charged at the original line price) or drop the line.
 */

export type SubstitutionStatus = "none" | "pending_customer" | "substituted" | "cancelled";

export type OrderItemSubstitution = {
  id: string;
  product_id: string | null;
  product_name: string;
  quantity: number;
  unit_price: number;
  total_price: number;
  substitution_status: SubstitutionStatus;
  substitution_note: string | null;
  original_product_name: string | null;
};

export type AlternativeProduct = {
  product_id: string;
  name: string;
  image: string | null;
  price: number;
  brand: string | null;
  unit: string | null;
  stock_quantity: number;
  same_brand: boolean;
};

export const SUBSTITUTION_LABELS: Record<SubstitutionStatus, string> = {
  none: "",
  pending_customer: "بانتظار اختيار العميل",
  substituted: "تم استبداله ببديل",
  cancelled: "ملغي لعدم التوفر",
};

export function substitutionLabel(status: string | null | undefined): string {
  if (!status) return "";
  return SUBSTITUTION_LABELS[status as SubstitutionStatus] ?? "";
}

export function isAwaitingCustomer(status: string | null | undefined): boolean {
  return status === "pending_customer";
}

export function isLineDropped(status: string | null | undefined): boolean {
  return status === "cancelled";
}

/** Lines that still count toward the bill and the preparation progress. */
export function activeLines<T extends { substitution_status?: string | null }>(items: T[]): T[] {
  return items.filter((i) => i.substitution_status !== "cancelled");
}

export function pendingSubstitutionCount<T extends { substitution_status?: string | null }>(
  items: T[],
): number {
  return items.filter((i) => i.substitution_status === "pending_customer").length;
}
