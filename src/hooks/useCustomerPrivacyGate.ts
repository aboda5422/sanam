import { useCallback, useEffect, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { supabase } from "@/integrations/supabase/client";
import { PRIVACY_POLICY_VERSION } from "@/lib/privacy-policy";
import { acceptCustomerPrivacyUpdate } from "@/lib/privacy";

export type CustomerPrivacyGate = {
  needs_acceptance: boolean;
  has_active_order: boolean;
  title: string | null;
  body_text: string | null;
  published_at: string | null;
  policy_version: string;
};

const emptyGate: CustomerPrivacyGate = {
  needs_acceptance: false,
  has_active_order: false,
  title: null,
  body_text: null,
  published_at: null,
  policy_version: PRIVACY_POLICY_VERSION,
};

export function useCustomerPrivacyGate(enabled: boolean) {
  const [gate, setGate] = useState<CustomerPrivacyGate>(emptyGate);
  const [loading, setLoading] = useState(true);
  const [accepting, setAccepting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (): Promise<CustomerPrivacyGate> => {
    if (!enabled) {
      setGate(emptyGate);
      setLoading(false);
      return emptyGate;
    }
    setLoading(true);
    setError(null);
    try {
      const { data, error: rpcError } = await (supabase as any).rpc("get_customer_privacy_gate");
      if (rpcError) throw rpcError;
      const row = (data || emptyGate) as CustomerPrivacyGate;
      const next: CustomerPrivacyGate = {
        needs_acceptance: !!row.needs_acceptance,
        has_active_order: !!row.has_active_order,
        title: row.title ?? null,
        body_text: row.body_text ?? null,
        published_at: row.published_at ?? null,
        policy_version: String(row.policy_version || PRIVACY_POLICY_VERSION),
      };
      setGate(next);
      return next;
    } catch (e: any) {
      setError(e?.message || "تعذر تحميل سياسة الخصوصية");
      setGate(emptyGate);
      return emptyGate;
    } finally {
      setLoading(false);
    }
  }, [enabled]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const accept = useCallback(async () => {
    setAccepting(true);
    setError(null);
    try {
      const appVersion = Capacitor.isNativePlatform() ? `${Capacitor.getPlatform()}` : "web";
      const data = await acceptCustomerPrivacyUpdate({
        scrolledToEnd: true,
        userAgent: typeof navigator !== "undefined" ? navigator.userAgent : null,
        appVersion,
      });
      if (!(data as any)?.ok) throw new Error("تعذر تسجيل الموافقة");
      await refresh();
      return data;
    } catch (e: any) {
      setError(e?.message || "تعذر تسجيل الموافقة");
      throw e;
    } finally {
      setAccepting(false);
    }
  }, [refresh]);

  return {
    gate,
    loading,
    accepting,
    error,
    refresh,
    accept,
    blocked: !!gate.needs_acceptance && !gate.has_active_order,
  };
}
