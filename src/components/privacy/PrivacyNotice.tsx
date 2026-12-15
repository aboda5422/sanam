import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { Loader2, ScrollText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useLanguage } from "@/contexts/LanguageContext";
import { PRIVACY_POLICY_VERSION, PRIVACY_SECTIONS } from "@/lib/privacy-policy";
import {
  getMyPrivacyState,
  isStaffPath,
  readMarketingChoice,
  setMyMarketingConsent,
  writeMarketingChoice,
} from "@/lib/privacy";
import { supabase } from "@/integrations/supabase/client";
import { useCustomerPrivacyGate } from "@/hooks/useCustomerPrivacyGate";

function fallbackPrivacyBody(lang: "ar" | "en"): string {
  const parts = PRIVACY_SECTIONS.map((section, i) => {
    const block = lang === "en" ? section.en : section.ar;
    return `${i + 1}) ${block.title}\n\n${block.body.join("\n\n")}`;
  });
  return parts.join("\n\n");
}

/**
 * PDPL customer gate: explicit «موافق» required after a privacy update.
 * Hidden while the customer has an in-flight order; blocks the storefront otherwise.
 * Marketing opt-in remains a separate optional prompt after Accept.
 */
export default function PrivacyNotice() {
  const { t, lang } = useLanguage();
  const location = useLocation();
  const staff = isStaffPath(location.pathname);
  const [userId, setUserId] = useState<string | null>(null);
  const [sessionReady, setSessionReady] = useState(false);
  const [marketingOpen, setMarketingOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function loadSession() {
      const { data } = await supabase.auth.getSession();
      if (cancelled) return;
      setUserId(data.session?.user?.id ?? null);
      setSessionReady(true);
    }
    void loadSession();
    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      setUserId(session?.user?.id ?? null);
      setSessionReady(true);
    });
    return () => {
      cancelled = true;
      data.subscription.unsubscribe();
    };
  }, []);

  const gateEnabled = sessionReady && !!userId && !staff;
  const { gate, loading, accepting, error, accept, refresh, blocked } = useCustomerPrivacyGate(gateEnabled);

  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrolledToEnd, setScrolledToEnd] = useState(false);

  const bodyText = useMemo(() => {
    if (gate.body_text?.trim()) return gate.body_text;
    return fallbackPrivacyBody(lang === "en" ? "en" : "ar");
  }, [gate.body_text, lang]);

  // Re-check shortly after login/signup so consent written on AuthPage clears the gate.
  useEffect(() => {
    if (!gateEnabled || !gate.needs_acceptance) return;
    const t1 = window.setTimeout(() => void refresh(), 800);
    const t2 = window.setTimeout(() => void refresh(), 2500);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [gateEnabled, userId, gate.needs_acceptance, refresh]);

  useEffect(() => {
    setScrolledToEnd(false);
  }, [bodyText, gate.policy_version]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !blocked) return;
    const id = window.setTimeout(() => {
      if (el.scrollHeight <= el.clientHeight + 8) setScrolledToEnd(true);
    }, 50);
    return () => window.clearTimeout(id);
  }, [bodyText, blocked]);

  useEffect(() => {
    if (!gateEnabled || blocked || loading || gate.needs_acceptance) {
      setMarketingOpen(false);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const state = await getMyPrivacyState();
        if (cancelled) return;
        if (state.available && state.marketingDecided) {
          writeMarketingChoice(state.marketingOptIn === true);
          setMarketingOpen(false);
          return;
        }
        setMarketingOpen(readMarketingChoice() === "unset");
      } catch {
        if (!cancelled) setMarketingOpen(readMarketingChoice() === "unset");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [gateEnabled, blocked, loading, gate.needs_acceptance, gate.policy_version]);

  async function onAccept() {
    await accept();
  }

  async function chooseMarketing(granted: boolean) {
    writeMarketingChoice(granted);
    setMarketingOpen(false);
    void setMyMarketingConsent(granted).catch(() => undefined);
  }

  if (staff || !sessionReady || !userId) return null;
  if (loading) return null;

  // Mid-order: defer entirely until the order finishes (no banner, no block).
  if (gate.needs_acceptance && gate.has_active_order) return null;

  if (blocked) {
    const versionLabel = t(
      `الإصدار ${gate.policy_version || PRIVACY_POLICY_VERSION}`,
      `Version ${gate.policy_version || PRIVACY_POLICY_VERSION}`,
    );
    const published =
      gate.published_at &&
      new Date(gate.published_at).toLocaleDateString(lang === "en" ? "en-GB" : "ar-SA");

    return (
      <div
        className="fixed inset-0 z-[80] bg-background/95 backdrop-blur-sm flex flex-col"
        dir={lang === "en" ? "ltr" : "rtl"}
        role="dialog"
        aria-modal="true"
        aria-labelledby="privacy-gate-title"
      >
        <div className="max-w-lg w-full mx-auto flex flex-col h-full p-4 gap-3">
          <div className="pt-2 space-y-1">
            <div className="flex items-center gap-2">
              <ScrollText className="h-6 w-6 text-primary shrink-0" />
              <h1 id="privacy-gate-title" className="text-lg font-bold">
                {gate.title || t("تحديث سياسة الخصوصية", "Privacy policy update")}
              </h1>
            </div>
            <p className="text-xs text-muted-foreground">
              {versionLabel}
              {published ? ` · ${published}` : ""}
              {" · "}
              {t(
                "مرّر حتى النهاية ثم اضغط موافق للمتابعة",
                "Scroll to the end, then tap Agree to continue",
              )}
            </p>
            <p className="text-xs leading-5 text-muted-foreground">
              {t(
                "حدّثنا سياسة الخصوصية. يجب الموافقة صراحةً قبل متابعة التسوق، وفق نظام حماية البيانات الشخصية.",
                "We updated the privacy policy. Explicit agreement is required before you continue shopping, under the Personal Data Protection Law.",
              )}
            </p>
          </div>

          <div
            ref={scrollRef}
            onScroll={() => {
              const el = scrollRef.current;
              if (!el) return;
              const remaining = el.scrollHeight - el.scrollTop - el.clientHeight;
              if (remaining <= 24) setScrolledToEnd(true);
            }}
            className="flex-1 min-h-0 overflow-y-auto rounded-xl border bg-card p-4 text-sm leading-7 whitespace-pre-wrap"
          >
            {bodyText}
          </div>

          {error ? <p className="text-xs text-destructive">{error}</p> : null}

          <div className="space-y-2 pb-2">
            {!scrolledToEnd ? (
              <p className="text-xs text-center text-amber-700">
                {t(
                  "زر الموافقة يُفعَّل بعد التمرير إلى نهاية النص",
                  "Agree stays disabled until you scroll to the end",
                )}
              </p>
            ) : null}
            <Button
              className="w-full h-12 text-base"
              disabled={!scrolledToEnd || accepting}
              onClick={() => void onAccept()}
            >
              {accepting ? <Loader2 className="h-5 w-5 animate-spin" /> : t("موافق", "Agree")}
            </Button>
            <Button type="button" variant="ghost" className="w-full" disabled={accepting} onClick={() => void refresh()}>
              {t("تحديث النص", "Refresh text")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (!marketingOpen) return null;

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-20 z-[70] flex justify-center px-3">
      <div className="pointer-events-auto w-full max-w-md space-y-3 rounded-2xl border border-border bg-background p-4 shadow-lg">
        <div className="space-y-2">
          <p className="text-sm font-bold">{t("الرسائل التسويقية", "Marketing messages")}</p>
          <p className="text-xs leading-6 text-muted-foreground">
            {t(
              "هل تسمح بإرسال عروض وتحديثات اختيارية عبر البريد أو الإشعارات؟ هذا اختياري ولا يؤثر على الطلبات أو استخدام المتجر.",
              "Allow optional offers and updates by email or notifications? This is optional and does not affect orders or using the store.",
            )}
          </p>
          <div className="flex gap-2">
            <Button type="button" variant="outline" className="flex-1" onClick={() => void chooseMarketing(false)}>
              {t("لا أسمح", "Do not allow")}
            </Button>
            <Button type="button" className="flex-1" onClick={() => void chooseMarketing(true)}>
              {t("أوافق", "Allow")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
