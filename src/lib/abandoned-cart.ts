/**
 * Abandoned-cart reminder settings (store_settings.abandoned_cart_reminders).
 * Sending itself happens in the database (send_abandoned_cart_reminders) and only
 * targets customers with marketing_opt_in = true — PDPL.
 */
export const ABANDONED_CART_SETTINGS_KEY = "abandoned_cart_reminders";

export type AbandonedCartSettings = {
  is_enabled: boolean;
  /** Wait this long after the cart was last touched before nudging. */
  delay_minutes: number;
  /** Ignore carts older than this. */
  window_hours: number;
  max_per_run: number;
  min_cart_total: number;
  /** Do not nudge the same customer twice within this many days. */
  cooldown_days: number;
};

export const DEFAULT_ABANDONED_CART_SETTINGS: AbandonedCartSettings = {
  is_enabled: false,
  delay_minutes: 90,
  window_hours: 48,
  max_per_run: 25,
  min_cart_total: 0,
  cooldown_days: 7,
};

function num(value: unknown, fallback: number, min: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, n);
}

export function parseAbandonedCartSettings(raw: unknown): AbandonedCartSettings {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_ABANDONED_CART_SETTINGS;
  return {
    is_enabled: v.is_enabled === true,
    delay_minutes: num(v.delay_minutes, d.delay_minutes, 5),
    window_hours: num(v.window_hours, d.window_hours, 1),
    max_per_run: num(v.max_per_run, d.max_per_run, 1),
    min_cart_total: num(v.min_cart_total, d.min_cart_total, 0),
    cooldown_days: num(v.cooldown_days, d.cooldown_days, 0),
  };
}
