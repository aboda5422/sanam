/** Loyalty lite — labels & formatting (rates come from store_settings.loyalty). */

export type LoyaltySettings = {
  is_enabled: boolean;
  points_per_sar: number;
  sar_per_point_redeem: number;
  min_redeem_points: number;
};

export const DEFAULT_LOYALTY_SETTINGS: LoyaltySettings = {
  is_enabled: true,
  points_per_sar: 1,
  sar_per_point_redeem: 0.01,
  min_redeem_points: 100,
};

export const LOYALTY_SETTINGS_KEY = "loyalty";

export function parseLoyaltySettings(raw: unknown): LoyaltySettings {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const pointsPerSar = Number(v.points_per_sar);
  const sarPerPoint = Number(v.sar_per_point_redeem);
  const minRedeem = Number(v.min_redeem_points);
  return {
    is_enabled: v.is_enabled === false ? false : true,
    points_per_sar: Number.isFinite(pointsPerSar) && pointsPerSar >= 0 ? pointsPerSar : 1,
    sar_per_point_redeem: Number.isFinite(sarPerPoint) && sarPerPoint >= 0 ? sarPerPoint : 0.01,
    min_redeem_points: Number.isFinite(minRedeem) && minRedeem >= 0 ? Math.floor(minRedeem) : 100,
  };
}

export function formatPoints(n: number | null | undefined): string {
  const v = Math.trunc(Number(n) || 0);
  return v.toLocaleString("en-US");
}

export function pointsToSar(points: number, settings: Pick<LoyaltySettings, "sar_per_point_redeem">): number {
  const p = Math.max(0, Math.floor(Number(points) || 0));
  const rate = Number(settings.sar_per_point_redeem) || 0;
  return Math.round(p * rate * 100) / 100;
}

export function sarToPointsFloor(sar: number, settings: Pick<LoyaltySettings, "sar_per_point_redeem">): number {
  const rate = Number(settings.sar_per_point_redeem) || 0;
  if (rate <= 0) return 0;
  return Math.floor(Math.max(0, Number(sar) || 0) / rate);
}

export function loyaltyReasonLabel(reason: string): string {
  const base = reason.split(":")[0]?.trim() || reason;
  const map: Record<string, string> = {
    earn: "اكتساب",
    reverse_earn: "عكس اكتساب",
    redeem: "استبدال",
    admin_credit: "تعديل إداري (+)",
    admin_debit: "تعديل إداري (−)",
  };
  const label = map[base] || base;
  if (reason.includes(":")) {
    return `${label} — ${reason.slice(reason.indexOf(":") + 1).trim()}`;
  }
  return label;
}

export function loyaltySourceLabel(sourceType: string): string {
  const map: Record<string, string> = {
    order: "طلب توصيل",
    pos_sale: "بيع كاشير",
    admin_adjust: "تعديل يدوي",
  };
  return map[sourceType] || sourceType;
}
