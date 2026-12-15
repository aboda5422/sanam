import { supabase } from "@/integrations/supabase/client";
import { PRIVACY_POLICY_VERSION } from "@/lib/privacy-policy";

export type PrivacyConsentChannel = "customer_signup" | "oauth_signup" | "policy_notice";

export type PrivacyState = {
  available: boolean;
  marketingOptIn: boolean | null;
  marketingDecided: boolean;
  noticeSeen: boolean;
  policyVersion: string;
};

/** Staff portals must not show the customer privacy gate. */
export function isStaffPath(pathname: string): boolean {
  return (
    pathname.startsWith("/admin") ||
    pathname.startsWith("/driver") ||
    pathname.startsWith("/cashier") ||
    pathname.startsWith("/preparer")
  );
}

export async function recordPrivacyConsent(channel: PrivacyConsentChannel) {
  const { error } = await (supabase as any).rpc("record_privacy_consent", { p_channel: channel });
  if (error) throw error;
}

export async function getMyPrivacyState(): Promise<PrivacyState> {
  const { data, error } = await (supabase as any).rpc("get_my_privacy_state");
  if (error || !data) {
    return {
      available: false,
      marketingOptIn: null,
      marketingDecided: false,
      noticeSeen: false,
      policyVersion: PRIVACY_POLICY_VERSION,
    };
  }
  const row = data as Record<string, unknown>;
  return {
    available: row.available === true,
    marketingOptIn: typeof row.marketingOptIn === "boolean" ? row.marketingOptIn : null,
    marketingDecided: row.marketingDecided === true,
    noticeSeen: row.noticeSeen === true,
    policyVersion: String(row.policyVersion || PRIVACY_POLICY_VERSION),
  };
}

export async function acknowledgePrivacyNotice() {
  const { data, error } = await (supabase as any).rpc("acknowledge_privacy_notice");
  if (error) throw error;
  return data as { ok?: boolean; requires_explicit_accept?: boolean };
}

/** Explicit Accept for the current privacy policy version (PDPL re-consent). */
export async function acceptCustomerPrivacyUpdate(params?: {
  scrolledToEnd?: boolean;
  userAgent?: string | null;
  appVersion?: string | null;
}) {
  const { data, error } = await (supabase as any).rpc("accept_customer_privacy_update", {
    p_scrolled_to_end: params?.scrolledToEnd ?? true,
    p_user_agent: params?.userAgent ?? null,
    p_app_version: params?.appVersion ?? null,
  });
  if (error) throw error;
  return data as { ok?: boolean; policy_version?: string };
}

/** After signup checkbox: stamp the current policy version. */
export async function syncSignupPrivacyAcceptance() {
  await acceptCustomerPrivacyUpdate({ scrolledToEnd: true });
}

export async function setMyMarketingConsent(granted: boolean) {
  const { data, error } = await (supabase as any).rpc("set_my_marketing_consent", {
    p_granted: granted,
  });
  if (error) throw error;
  return data as { ok?: boolean; granted?: boolean };
}

export async function exportMyPersonalData() {
  const { data, error } = await (supabase as any).rpc("export_my_personal_data");
  if (error) throw error;
  return data;
}

export const MARKETING_STORAGE_KEY = "sanam:marketing-opt-in";
/** Fired whenever the marketing choice changes so measurement can start/stop in place. */
export const MARKETING_CHOICE_EVENT = "sanam-marketing-choice";

export function readMarketingChoice(): "granted" | "denied" | "unset" {
  try {
    const v = localStorage.getItem(MARKETING_STORAGE_KEY);
    if (v === "1") return "granted";
    if (v === "0") return "denied";
  } catch {
    /* ignore */
  }
  return "unset";
}

export function writeMarketingChoice(granted: boolean) {
  try {
    localStorage.setItem(MARKETING_STORAGE_KEY, granted ? "1" : "0");
  } catch {
    /* ignore */
  }
  try {
    window.dispatchEvent(new Event(MARKETING_CHOICE_EVENT));
  } catch {
    /* ignore */
  }
}
