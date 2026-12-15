/** Customer store credit wallet — labels & shared math (settings live in store_settings.store_credit). */

export const STORE_CREDIT_SETTINGS_KEY = "store_credit";

export type StoreCreditSettings = {
  is_enabled: boolean;
  allow_checkout_use: boolean;
  min_apply_amount: number;
};

export const DEFAULT_STORE_CREDIT_SETTINGS: StoreCreditSettings = {
  is_enabled: true,
  allow_checkout_use: true,
  min_apply_amount: 1,
};

export type StoreCreditSummary = {
  user_id: string;
  balance: number;
  lifetime_credited: number;
  lifetime_debited: number;
  is_enabled: boolean;
  allow_checkout_use: boolean;
  min_apply_amount: number;
  eligible: boolean;
};

export type StoreCreditLedgerRow = {
  id: string;
  user_id: string;
  delta_amount: number;
  balance_after: number;
  reason: string;
  source_type: string;
  source_id: string | null;
  note: string | null;
  created_at: string;
};

/** Where a refund goes. 'original' is always the default; wallet is opt-in only. */
export type RefundDestination = "original" | "store_credit";

export const REFUND_DESTINATION_LABELS: Record<RefundDestination, string> = {
  original: "نفس وسيلة الدفع الأصلية",
  store_credit: "رصيد في محفظة المتجر",
};

export function parseStoreCreditSettings(raw: unknown): StoreCreditSettings {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const minApply = Number(v.min_apply_amount);
  return {
    is_enabled: v.is_enabled === false ? false : true,
    allow_checkout_use: v.allow_checkout_use === false ? false : true,
    min_apply_amount: Number.isFinite(minApply) && minApply >= 0 ? minApply : 1,
  };
}

export function parseStoreCreditSummary(raw: unknown): StoreCreditSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  if (!v.user_id) return null;
  return {
    user_id: String(v.user_id),
    balance: Number(v.balance) || 0,
    lifetime_credited: Number(v.lifetime_credited) || 0,
    lifetime_debited: Number(v.lifetime_debited) || 0,
    is_enabled: v.is_enabled !== false,
    allow_checkout_use: v.allow_checkout_use !== false,
    min_apply_amount: Number(v.min_apply_amount) || 0,
    eligible: v.eligible !== false,
  };
}

export function formatSar(n: number | null | undefined): string {
  return (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);
}

/** Credit the customer may spend on this order: limited by balance and by what is still payable. */
export function maxCreditForOrder(balance: number, payableTotal: number): number {
  const b = Math.max(0, Number(balance) || 0);
  const t = Math.max(0, Number(payableTotal) || 0);
  return Math.round(Math.min(b, t) * 100) / 100;
}

export function storeCreditReasonLabel(reason: string): string {
  const base = reason.split(":")[0]?.trim() || reason;
  const map: Record<string, string> = {
    checkout_apply: "استخدام على طلب",
    reverse_checkout_apply: "إرجاع رصيد طلب ملغي",
    pos_apply: "استخدام في الكاشير",
    reverse_pos_apply: "إرجاع رصيد فاتورة كاشير ملغاة",
    return_refund: "استرداد إرجاع",
    admin_credit: "إضافة إدارية (+)",
    admin_debit: "خصم إداري (−)",
  };
  return map[base] || base;
}

export function storeCreditSourceLabel(sourceType: string): string {
  const map: Record<string, string> = {
    order: "طلب توصيل",
    order_return: "طلب إرجاع",
    admin_adjust: "تعديل يدوي",
    pos_sale: "بيع كاشير",
  };
  return map[sourceType] || sourceType;
}
