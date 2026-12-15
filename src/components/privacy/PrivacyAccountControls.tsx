import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Download, Shield } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useLanguage } from "@/contexts/LanguageContext";
import {
  exportMyPersonalData,
  getMyPrivacyState,
  readMarketingChoice,
  setMyMarketingConsent,
  writeMarketingChoice,
} from "@/lib/privacy";

export default function PrivacyAccountControls() {
  const { t } = useLanguage();
  const [granted, setGranted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    setGranted(readMarketingChoice() === "granted");
    void getMyPrivacyState()
      .then((state) => {
        if (!state.available || !state.marketingDecided) return;
        const next = state.marketingOptIn === true;
        writeMarketingChoice(next);
        setGranted(next);
      })
      .catch(() => undefined);
  }, []);

  async function onToggle(next: boolean) {
    setSaving(true);
    const previous = granted;
    setGranted(next);
    writeMarketingChoice(next);
    try {
      await setMyMarketingConsent(next);
      toast.success(
        next
          ? t("تم السماح بالرسائل التسويقية", "Marketing messages are allowed")
          : t("تم إيقاف الرسائل التسويقية", "Marketing messages are off"),
      );
    } catch (error) {
      setGranted(previous);
      writeMarketingChoice(previous);
      toast.error(error instanceof Error ? error.message : t("تعذّر حفظ الاختيار", "Could not save the choice"));
    } finally {
      setSaving(false);
    }
  }

  async function onExport() {
    setExporting(true);
    try {
      const data = await exportMyPersonalData();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const file = new File([blob], "sanam-my-data.json", { type: "application/json" });
      const shareData = { files: [file], title: t("نسخة بياناتي", "My data copy") };
      if (navigator.canShare?.(shareData)) {
        await navigator.share(shareData);
      } else {
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "sanam-my-data.json";
        link.click();
        URL.revokeObjectURL(url);
      }
      toast.success(t("تم تجهيز نسخة بياناتك", "Your data copy is ready"));
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : t("تعذّر تجهيز نسخة البيانات", "Could not prepare the data copy"),
      );
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="space-y-3 rounded-xl border p-4">
      <div className="flex items-center gap-2">
        <Shield className="h-4 w-4 text-primary" />
        <h3 className="font-bold text-sm">{t("الخصوصية وحقوقك", "Privacy & your rights")}</h3>
      </div>
      <div className="flex items-start justify-between gap-3 rounded-lg border border-border/70 p-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold">{t("الرسائل التسويقية", "Marketing messages")}</p>
          <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
            {t(
              "اختياري. عند السماح قد نرسل عروضاً أو تحديثات. يمكنك السحب في أي وقت. لا يؤثر على الطلبات.",
              "Optional. If allowed, we may send offers or updates. You can withdraw at any time. It does not affect orders.",
            )}
          </p>
        </div>
        <Switch
          checked={granted}
          disabled={saving}
          onCheckedChange={(value) => void onToggle(value === true)}
          aria-label={t("الرسائل التسويقية", "Marketing messages")}
        />
      </div>
      <Button
        type="button"
        variant="outline"
        className="w-full justify-center gap-2"
        disabled={exporting}
        onClick={() => void onExport()}
      >
        <Download className="h-4 w-4" />
        {exporting
          ? t("جارٍ تجهيز النسخة…", "Preparing the copy…")
          : t("تنزيل نسخة من بياناتي", "Download a copy of my data")}
      </Button>
      <Link to="/privacy" className="block text-center text-xs text-primary hover:underline">
        {t("قراءة سياسة الخصوصية", "Read the privacy policy")}
      </Link>
    </div>
  );
}
