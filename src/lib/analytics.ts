import { MARKETING_CHOICE_EVENT } from "@/lib/privacy";
import {
  initMarketingPixels,
  loadPixelSettings,
  marketingConsentGranted,
  trackPixelEvent,
  type PixelEventName,
  type PixelEventPayload,
} from "@/lib/tracking-pixels";

declare global {
  interface Window {
    dataLayer: unknown[];
    gtag?: (...args: unknown[]) => void;
  }
}

/** Fallback GA4 id; the panel value in store_settings.tracking_pixels wins. */
export const GA_MEASUREMENT_ID =
  (import.meta.env.VITE_GA_MEASUREMENT_ID as string | undefined) || "G-422LMMDEL2";

let initialized = false;

/**
 * Load gtag.js and configure GA4 (idempotent).
 * PDPL: analytics is marketing measurement here, so it needs an explicit opt-in.
 */
export function initGoogleAnalytics(measurementId?: string): void {
  if (initialized || typeof window === "undefined") return;
  if (!marketingConsentGranted()) return;

  const id = (measurementId || GA_MEASUREMENT_ID || "").trim();
  if (!id.startsWith("G-")) return;

  window.dataLayer = window.dataLayer || [];
  window.gtag = function gtag(...args: unknown[]) {
    window.dataLayer.push(args);
  };

  window.gtag("js", new Date());
  // SPA: we send page_view manually on route changes
  window.gtag("config", id, { send_page_view: false });

  if (!document.getElementById("ga-gtag")) {
    const script = document.createElement("script");
    script.id = "ga-gtag";
    script.async = true;
    script.src = `https://www.googletagmanager.com/gtag/js?id=${id}`;
    document.head.appendChild(script);
  }

  initialized = true;
}

export function analyticsInitialized(): boolean {
  return initialized;
}

/** GA4 + marketing pixels, once consent is granted. */
async function startMeasurement(): Promise<void> {
  if (!marketingConsentGranted()) return;
  const settings = await loadPixelSettings();
  if (settings.is_enabled) {
    initGoogleAnalytics(settings.ga_measurement_id || GA_MEASUREMENT_ID);
  }
  await initMarketingPixels();
}

/**
 * Schedule measurement after first paint so it never competes with LCP,
 * and (re)try when the visitor changes their marketing choice.
 */
export function scheduleGoogleAnalytics(): void {
  if (typeof window === "undefined") return;

  const run = () => {
    void startMeasurement();
  };

  window.addEventListener(MARKETING_CHOICE_EVENT, run);

  const ric = (window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  }).requestIdleCallback;
  if (typeof ric === "function") {
    ric(run, { timeout: 4500 });
    return;
  }
  const start = () => setTimeout(run, 1800);
  if (document.readyState === "complete") start();
  else window.addEventListener("load", start, { once: true });
}

export function trackPageView(path: string, title?: string): void {
  if (!marketingConsentGranted()) return;
  trackPixelEvent("page_view", { path });
  if (!window.gtag) return;
  window.gtag("event", "page_view", {
    page_path: path,
    page_title: title || document.title,
    page_location: window.location.href,
  });
}

export function trackEvent(
  name: string,
  params?: Record<string, string | number | boolean | undefined>
): void {
  if (!marketingConsentGranted() || !window.gtag) return;
  window.gtag("event", name, params);
}

/** Ecommerce event mirrored to GA4 and every configured pixel. */
export function trackCommerceEvent(name: PixelEventName, payload: PixelEventPayload = {}): void {
  if (!marketingConsentGranted()) return;
  trackPixelEvent(name, payload);
  if (!window.gtag) return;
  window.gtag("event", name, {
    currency: payload.currency || "SAR",
    ...(payload.value != null ? { value: payload.value } : {}),
    ...(payload.orderId ? { transaction_id: payload.orderId } : {}),
    ...(payload.contentIds?.length ? { items: payload.contentIds.map((id) => ({ item_id: id })) } : {}),
  });
}
