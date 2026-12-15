// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { MARKETING_STORAGE_KEY } from "@/lib/privacy";
import { parseAbandonedCartSettings, DEFAULT_ABANDONED_CART_SETTINGS } from "@/lib/abandoned-cart";

const PIXEL_SETTINGS = {
  is_enabled: true,
  meta_pixel_id: "111222333",
  tiktok_pixel_id: "CTESTTIKTOK",
  snapchat_pixel_id: "snap-test-id",
  ga_measurement_id: "G-TEST12345",
};

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: { value: PIXEL_SETTINGS }, error: null }),
        }),
      }),
    }),
  },
}));

async function freshModule() {
  vi.resetModules();
  return import("@/lib/tracking-pixels");
}

describe("tracking pixels consent gate", () => {
  beforeEach(() => {
    localStorage.clear();
    document.head.innerHTML = "";
    delete (window as any).fbq;
    delete (window as any).ttq;
    delete (window as any).snaptr;
  });

  it("loads nothing when the visitor never chose", async () => {
    const mod = await freshModule();
    expect(mod.marketingConsentGranted()).toBe(false);
    expect(await mod.initMarketingPixels()).toBe(false);
    expect(mod.anyPixelLoaded()).toBe(false);
    expect(document.getElementById("meta-pixel")).toBeNull();
  });

  it("loads nothing when marketing was refused", async () => {
    localStorage.setItem(MARKETING_STORAGE_KEY, "0");
    const mod = await freshModule();
    expect(mod.marketingConsentGranted()).toBe(false);
    expect(await mod.initMarketingPixels()).toBe(false);
    expect(document.getElementById("tiktok-pixel")).toBeNull();
    expect(document.getElementById("snapchat-pixel")).toBeNull();
  });

  it("injects every configured pixel once consent is granted", async () => {
    localStorage.setItem(MARKETING_STORAGE_KEY, "1");
    const mod = await freshModule();
    expect(mod.marketingConsentGranted()).toBe(true);
    expect(await mod.initMarketingPixels()).toBe(true);
    expect(mod.anyPixelLoaded()).toBe(true);
    expect(document.getElementById("meta-pixel")).not.toBeNull();
    expect(document.getElementById("tiktok-pixel")).not.toBeNull();
    expect(document.getElementById("snapchat-pixel")).not.toBeNull();
    expect(typeof window.fbq).toBe("function");
  });

  it("does not emit events without consent", async () => {
    localStorage.setItem(MARKETING_STORAGE_KEY, "1");
    const mod = await freshModule();
    await mod.initMarketingPixels();
    const fbq = vi.fn();
    (window as any).fbq = fbq;

    localStorage.setItem(MARKETING_STORAGE_KEY, "0");
    mod.trackPixelEvent("purchase", { value: 50, orderId: "o-1" });
    expect(fbq).not.toHaveBeenCalled();

    localStorage.setItem(MARKETING_STORAGE_KEY, "1");
    mod.trackPixelEvent("purchase", { value: 50, orderId: "o-1" });
    expect(fbq).toHaveBeenCalledWith("track", "Purchase", expect.objectContaining({ value: 50, currency: "SAR" }));
  });

  it("falls back to safe pixel settings for malformed values", async () => {
    const mod = await freshModule();
    expect(mod.parsePixelSettings(null)).toEqual({
      is_enabled: true,
      meta_pixel_id: "",
      tiktok_pixel_id: "",
      snapchat_pixel_id: "",
      ga_measurement_id: "",
    });
    expect(mod.parsePixelSettings({ is_enabled: false, meta_pixel_id: "  42 " })).toMatchObject({
      is_enabled: false,
      meta_pixel_id: "42",
    });
  });
});

describe("abandoned cart settings", () => {
  it("defaults to disabled with sane bounds", () => {
    expect(parseAbandonedCartSettings(undefined)).toEqual(DEFAULT_ABANDONED_CART_SETTINGS);
    expect(parseAbandonedCartSettings({ is_enabled: true, delay_minutes: 1, window_hours: 0 })).toMatchObject({
      is_enabled: true,
      delay_minutes: 5,
      window_hours: 1,
    });
  });

  it("keeps admin values when valid", () => {
    expect(
      parseAbandonedCartSettings({
        is_enabled: true,
        delay_minutes: 120,
        window_hours: 24,
        max_per_run: 10,
        min_cart_total: 35.5,
        cooldown_days: 3,
      })
    ).toEqual({
      is_enabled: true,
      delay_minutes: 120,
      window_hours: 24,
      max_per_run: 10,
      min_cart_total: 35.5,
      cooldown_days: 3,
    });
  });
});
