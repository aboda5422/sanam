/**
 * Marketing pixels (Meta / TikTok / Snapchat) + GA4, configured from the admin panel
 * (store_settings.tracking_pixels) and injected ONLY after the visitor granted
 * marketing consent — PDPL: no tracking scripts before an explicit opt-in.
 */
import { supabase } from "@/integrations/supabase/client";
import { readMarketingChoice } from "@/lib/privacy";

export const TRACKING_PIXELS_SETTINGS_KEY = "tracking_pixels";

export type TrackingPixelSettings = {
  is_enabled: boolean;
  meta_pixel_id: string;
  tiktok_pixel_id: string;
  snapchat_pixel_id: string;
  ga_measurement_id: string;
};

export const EMPTY_PIXEL_SETTINGS: TrackingPixelSettings = {
  is_enabled: true,
  meta_pixel_id: "",
  tiktok_pixel_id: "",
  snapchat_pixel_id: "",
  ga_measurement_id: "",
};

export type PixelEventName = "page_view" | "add_to_cart" | "begin_checkout" | "purchase";

export type PixelEventPayload = {
  value?: number;
  currency?: string;
  contentIds?: string[];
  contentName?: string;
  quantity?: number;
  orderId?: string;
  path?: string;
};

declare global {
  interface Window {
    fbq?: ((...args: unknown[]) => void) & { callMethod?: (...args: unknown[]) => void; queue?: unknown[] };
    _fbq?: unknown;
    ttq?: Record<string, unknown> & {
      track?: (name: string, props?: Record<string, unknown>) => void;
      page?: () => void;
      load?: (id: string) => void;
    };
    snaptr?: (...args: unknown[]) => void;
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function parsePixelSettings(raw: unknown): TrackingPixelSettings {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    is_enabled: v.is_enabled === false ? false : true,
    meta_pixel_id: text(v.meta_pixel_id),
    tiktok_pixel_id: text(v.tiktok_pixel_id),
    snapchat_pixel_id: text(v.snapchat_pixel_id),
    ga_measurement_id: text(v.ga_measurement_id),
  };
}

/** True when the visitor explicitly allowed marketing measurement. */
export function marketingConsentGranted(): boolean {
  return readMarketingChoice() === "granted";
}

let settingsPromise: Promise<TrackingPixelSettings> | null = null;
let cachedSettings: TrackingPixelSettings | null = null;

export async function loadPixelSettings(): Promise<TrackingPixelSettings> {
  if (cachedSettings) return cachedSettings;
  if (!settingsPromise) {
    settingsPromise = (async () => {
      try {
        const { data } = await supabase
          .from("store_settings")
          .select("value")
          .eq("key", TRACKING_PIXELS_SETTINGS_KEY)
          .maybeSingle();
        cachedSettings = parsePixelSettings(data?.value);
      } catch {
        cachedSettings = EMPTY_PIXEL_SETTINGS;
      }
      return cachedSettings;
    })();
  }
  return settingsPromise;
}

/** Drop the cache so a settings change in the panel takes effect without a reload. */
export function resetPixelSettingsCache() {
  cachedSettings = null;
  settingsPromise = null;
}

const loaded = {
  meta: false,
  tiktok: false,
  snapchat: false,
};

function appendScript(id: string, src: string) {
  if (document.getElementById(id)) return;
  const script = document.createElement("script");
  script.id = id;
  script.async = true;
  script.src = src;
  document.head.appendChild(script);
}

function loadMetaPixel(pixelId: string) {
  if (loaded.meta || !pixelId) return;
  if (!window.fbq) {
    const fbq = function (...args: unknown[]) {
      if (fbq.callMethod) fbq.callMethod(...args);
      else (fbq.queue = fbq.queue || []).push(args);
    } as NonNullable<Window["fbq"]>;
    window.fbq = fbq;
    window._fbq = fbq;
  }
  appendScript("meta-pixel", "https://connect.facebook.net/en_US/fbevents.js");
  window.fbq?.("init", pixelId);
  loaded.meta = true;
}

function loadTikTokPixel(pixelId: string) {
  if (loaded.tiktok || !pixelId) return;
  const w = window as Window & { TiktokAnalyticsObject?: string };
  w.TiktokAnalyticsObject = "ttq";
  const ttq = (window.ttq || {}) as NonNullable<Window["ttq"]>;
  const queue: unknown[] = ((ttq as Record<string, unknown>)._q as unknown[]) || [];
  (ttq as Record<string, unknown>)._q = queue;
  for (const method of ["page", "track", "identify", "instances", "ready", "load"]) {
    if (typeof (ttq as Record<string, unknown>)[method] !== "function") {
      (ttq as Record<string, unknown>)[method] = (...args: unknown[]) => {
        queue.push([method, ...args]);
      };
    }
  }
  window.ttq = ttq;
  appendScript("tiktok-pixel", `https://analytics.tiktok.com/i18n/pixel/events.js?sdkid=${pixelId}&lib=ttq`);
  window.ttq.load?.(pixelId);
  loaded.tiktok = true;
}

function loadSnapchatPixel(pixelId: string) {
  if (loaded.snapchat || !pixelId) return;
  if (!window.snaptr) {
    const queue: unknown[] = [];
    const snaptr = function (...args: unknown[]) {
      queue.push(args);
    } as NonNullable<Window["snaptr"]> & { queue?: unknown[] };
    snaptr.queue = queue;
    window.snaptr = snaptr;
  }
  appendScript("snapchat-pixel", "https://sc-static.net/scevent.min.js");
  window.snaptr?.("init", pixelId);
  loaded.snapchat = true;
}

/** Inject every configured pixel. No-op without marketing consent. */
export async function initMarketingPixels(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  if (!marketingConsentGranted()) return false;
  const settings = await loadPixelSettings();
  if (!settings.is_enabled) return false;
  loadMetaPixel(settings.meta_pixel_id);
  loadTikTokPixel(settings.tiktok_pixel_id);
  loadSnapchatPixel(settings.snapchat_pixel_id);
  return true;
}

export function anyPixelLoaded(): boolean {
  return loaded.meta || loaded.tiktok || loaded.snapchat;
}

const META_EVENTS: Record<PixelEventName, string> = {
  page_view: "PageView",
  add_to_cart: "AddToCart",
  begin_checkout: "InitiateCheckout",
  purchase: "Purchase",
};

const TIKTOK_EVENTS: Record<PixelEventName, string> = {
  page_view: "Pageview",
  add_to_cart: "AddToCart",
  begin_checkout: "InitiateCheckout",
  purchase: "CompletePayment",
};

const SNAP_EVENTS: Record<PixelEventName, string> = {
  page_view: "PAGE_VIEW",
  add_to_cart: "ADD_CART",
  begin_checkout: "START_CHECKOUT",
  purchase: "PURCHASE",
};

/** Mirror one ecommerce event to every loaded pixel. No-op without consent. */
export function trackPixelEvent(name: PixelEventName, payload: PixelEventPayload = {}): void {
  if (typeof window === "undefined" || !marketingConsentGranted()) return;

  const currency = payload.currency || "SAR";
  const value = typeof payload.value === "number" ? Math.round(payload.value * 100) / 100 : undefined;

  if (loaded.meta && window.fbq) {
    window.fbq("track", META_EVENTS[name], {
      ...(value != null ? { value, currency } : {}),
      ...(payload.contentIds?.length ? { content_ids: payload.contentIds, content_type: "product" } : {}),
      ...(payload.contentName ? { content_name: payload.contentName } : {}),
    });
  }

  if (loaded.tiktok && window.ttq) {
    if (name === "page_view") window.ttq.page?.();
    else
      window.ttq.track?.(TIKTOK_EVENTS[name], {
        ...(value != null ? { value, currency } : {}),
        ...(payload.contentIds?.length ? { content_id: payload.contentIds[0], content_type: "product" } : {}),
        ...(payload.contentName ? { content_name: payload.contentName } : {}),
        ...(payload.quantity ? { quantity: payload.quantity } : {}),
      });
  }

  if (loaded.snapchat && window.snaptr) {
    window.snaptr("track", SNAP_EVENTS[name], {
      ...(value != null ? { price: value, currency } : {}),
      ...(payload.contentIds?.length ? { item_ids: payload.contentIds } : {}),
      ...(payload.orderId ? { transaction_id: payload.orderId } : {}),
    });
  }
}
