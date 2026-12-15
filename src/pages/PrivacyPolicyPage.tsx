import Header from "@/components/layout/Header";
import Footer from "@/components/layout/Footer";
import { useLanguage } from "@/contexts/LanguageContext";
import { BRAND } from "@/lib/brand";
import {
  PRIVACY_POLICY_VERSION,
  PRIVACY_SECTIONS,
  PRIVACY_UPDATED_AR,
  PRIVACY_UPDATED_EN,
} from "@/lib/privacy-policy";
import { Link } from "react-router-dom";
import { Shield } from "lucide-react";

const PrivacyPolicyPage = () => {
  const { lang, t } = useLanguage();
  const english = lang === "en";
  const updatedLabel = english ? PRIVACY_UPDATED_EN : PRIVACY_UPDATED_AR;

  return (
    <div className="min-h-screen bg-background" dir={english ? "ltr" : "rtl"}>
      <Header />
      <main className="container max-w-3xl py-8 pb-24 space-y-4">
        <div className="flex items-center gap-3 mb-2">
          <Shield className="h-6 w-6 text-primary" />
          <div>
            <h1 className="text-2xl font-bold">{t("سياسة الخصوصية", "Privacy policy")}</h1>
            <p className="text-sm text-muted-foreground">
              {t("حماية بياناتك الشخصية", "Protection of your personal data")}
            </p>
          </div>
        </div>

        <section className="bg-card rounded-xl border p-5 space-y-2">
          <h2 className="font-semibold text-base">
            {t("ملخص قبل جمع البيانات", "Summary before data is collected")}
          </h2>
          <p className="text-sm leading-7 text-muted-foreground">
            {t(
              "توضح هذه السياسة بياناتك، والغرض منها، وطريقة جمعها وحفظها ومعالجتها وإتلافها، وحقوقك وفق نظام حماية البيانات الشخصية. إنشاء الحساب يلزم له الاسم والبريد وكلمة المرور وموافقة هذه السياسة. الموقع والإشعارات اختيارية. الرسائل التسويقية لا تبدأ إلا بموافقة منفصلة.",
              "This policy explains your data, its purpose, how it is collected, stored, processed, and destroyed, and your rights under the Personal Data Protection Law. Creating an account requires a name, email, password, and acceptance of this policy. Location and notifications are optional. Marketing messages start only with separate consent.",
            )}
          </p>
          <p className="text-xs text-muted-foreground">
            {t("آخر تحديث", "Last updated")}: {updatedLabel}
            {" · "}
            {t(`الإصدار ${PRIVACY_POLICY_VERSION}`, `Version ${PRIVACY_POLICY_VERSION}`)}
          </p>
        </section>

        {PRIVACY_SECTIONS.map((section) => {
          const copy = english ? section.en : section.ar;
          return (
            <section key={section.id} className="bg-card rounded-xl border p-5 space-y-3">
              <h2 className="font-semibold text-base">{copy.title}</h2>
              {copy.body.map((paragraph) => (
                <p key={paragraph.slice(0, 48)} className="text-sm leading-7 text-muted-foreground">
                  {paragraph}
                </p>
              ))}
            </section>
          );
        })}

        <section className="bg-card rounded-xl border p-5 space-y-3">
          <h2 className="font-semibold text-base">{t("بيانات التواصل", "Contact details")}</h2>
          <p className="text-sm">
            <strong>{english ? BRAND.legalNameEn : BRAND.legalNameAr}</strong>
          </p>
          <p className="text-sm text-muted-foreground">
            {t("تشغّل", "Operates")} {english ? BRAND.fullNameEn : BRAND.fullNameAr}
          </p>
          <p className="text-sm text-muted-foreground">
            {t("السجل التجاري", "Commercial registration")}:{" "}
            <span dir="ltr" className="font-medium text-foreground">
              {BRAND.crNumber}
            </span>
          </p>
          <p className="text-sm text-muted-foreground">
            {t("الموقع", "Website")}:{" "}
            <a href={BRAND.siteUrl} className="text-primary hover:underline" dir="ltr">
              {BRAND.siteUrl}
            </a>
          </p>
          <p className="text-sm text-muted-foreground">
            {t("المتجر", "Store")}:{" "}
            <a href={BRAND.storeUrl} className="text-primary hover:underline" dir="ltr">
              {BRAND.storeUrl}
            </a>
          </p>
          <p className="text-sm text-muted-foreground">
            {t("الجوال / واتساب", "Phone / WhatsApp")}:{" "}
            <a
              href={`https://wa.me/${BRAND.whatsapp}`}
              className="text-primary hover:underline"
              dir="ltr"
            >
              {BRAND.phoneDisplay}
            </a>
          </p>
          <p className="text-sm text-muted-foreground">
            {t("الفروع", "Branches")}: {english ? BRAND.locationsEn : BRAND.locationsAr}
          </p>
        </section>

        <div className="flex flex-wrap gap-3 text-sm">
          <Link to="/terms" className="text-primary hover:underline">
            {t("شروط الاستخدام", "Terms of use")}
          </Link>
          <Link to="/complaints" className="text-primary hover:underline">
            {t("الشكاوى والطلبات", "Complaints & requests")}
          </Link>
        </div>
      </main>
      <Footer />
    </div>
  );
};

export default PrivacyPolicyPage;
