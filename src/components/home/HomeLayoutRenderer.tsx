import { useMemo } from "react";
import { useHomeLayout } from "@/hooks/useHomeLayout";
import { useBranch } from "@/contexts/BranchContext";
import { useLanguage } from "@/contexts/LanguageContext";
import {
  useBranchBestsellers,
  useBranchOfferProducts,
  useLabelProducts,
  useNewArrivals,
  useOrderAgainProducts,
  useUnderPriceProducts,
} from "@/hooks/useHomeProducts";
import { pickTodayOffers, pickWeekendOffers } from "@/lib/home-sections";
import type { HomeSectionConfig } from "@/lib/home-layout";
import HomeSections from "@/components/home/HomeSections";
import HomeProductRail from "@/components/home/HomeProductRail";
import HomeBannerSection from "@/components/home/HomeBannerSection";
import { useSessionUserId } from "@/hooks/useSessionUserId";

const DEFAULT_MAX = 12;

type RailProps = { section: HomeSectionConfig };

const railBase = (s: HomeSectionConfig) => ({
  title: s.title,
  titleEn: s.titleEn,
  subtitle: s.subtitle,
  subtitleEn: s.subtitleEn,
  sectionId: s.id,
});

const TodayOffersRail = ({ section }: RailProps) => {
  const { data, isLoading } = useBranchOfferProducts();
  const products = useMemo(
    () => pickTodayOffers(data || [], section.maxItems || DEFAULT_MAX),
    [data, section.maxItems],
  );
  return <HomeProductRail {...railBase(section)} products={products} loading={isLoading} seeAllHref="/categories" />;
};

const WeekendOffersRail = ({ section }: RailProps) => {
  const { data: offers, isLoading } = useBranchOfferProducts();
  const { data: labelled } = useLabelProducts(section.labelMatch);
  const products = useMemo(
    () => pickWeekendOffers(labelled || [], offers || [], section.maxItems || DEFAULT_MAX),
    [labelled, offers, section.maxItems],
  );
  return <HomeProductRail {...railBase(section)} products={products} loading={isLoading && !products.length} seeAllHref="/categories" />;
};

const BestsellersRail = ({ section }: RailProps) => {
  const { data, isLoading } = useBranchBestsellers(section.maxItems || DEFAULT_MAX);
  return (
    <HomeProductRail
      {...railBase(section)}
      products={data?.products || []}
      loading={isLoading}
      seeAllHref="/categories"
    />
  );
};

const OrderAgainRail = ({ section }: RailProps) => {
  const userId = useSessionUserId();
  const { data, isLoading } = useOrderAgainProducts(section.maxItems || DEFAULT_MAX, !!userId);
  if (!userId) return null;
  return <HomeProductRail {...railBase(section)} products={data || []} loading={isLoading} seeAllHref="/orders" />;
};

const LabelRail = ({ section }: RailProps) => {
  const { data, isLoading } = useLabelProducts(section.labelMatch);
  const products = useMemo(() => (data || []).slice(0, section.maxItems || DEFAULT_MAX), [data, section.maxItems]);
  return <HomeProductRail {...railBase(section)} products={products} loading={isLoading} seeAllHref="/categories" />;
};

const NewArrivalsRail = ({ section }: RailProps) => {
  const { data, isLoading } = useNewArrivals(section.maxItems || DEFAULT_MAX);
  return <HomeProductRail {...railBase(section)} products={data || []} loading={isLoading} seeAllHref="/categories" />;
};

const UnderPriceRail = ({ section }: RailProps) => {
  const { data, isLoading } = useUnderPriceProducts(section.priceMax, section.maxItems || DEFAULT_MAX);
  return <HomeProductRail {...railBase(section)} products={data || []} loading={isLoading} seeAllHref="/categories" />;
};

/** Renders the sections configured in Admin → الصفحة الرئيسية (store_settings.home_layout), in order. */
const HomeLayoutRenderer = () => {
  const { data: layout } = useHomeLayout();
  const { selectedBranch } = useBranch();
  useLanguage();

  const sections = useMemo(
    () =>
      (layout?.sections || [])
        .filter((s) => s.enabled !== false)
        .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)),
    [layout],
  );

  // Until the layout loads (or if it fails) keep the categories — they are the store's backbone.
  if (!layout) return <HomeSections />;

  const hasBranch = !!selectedBranch?.id;

  return (
    <div className="space-y-8">
      {sections.map((section) => {
        switch (section.id) {
          case "hero":
            return <HomeBannerSection key={section.id} sectionId={section.id} slides={section.slides || []} tall />;
          case "promo_banner":
          case "secondary_banner":
            return <HomeBannerSection key={section.id} sectionId={section.id} slides={section.slides || []} />;
          case "categories":
            return <HomeSections key={section.id} />;
          // Product sections need a selected branch (stock / prices are per branch).
          case "today_offers":
            return hasBranch ? <TodayOffersRail key={section.id} section={section} /> : null;
          case "weekend_offers":
            return hasBranch ? <WeekendOffersRail key={section.id} section={section} /> : null;
          case "bestsellers":
            return hasBranch ? <BestsellersRail key={section.id} section={section} /> : null;
          case "order_again":
            return hasBranch ? <OrderAgainRail key={section.id} section={section} /> : null;
          case "buy_more_save":
          case "seasonal":
            return hasBranch ? <LabelRail key={section.id} section={section} /> : null;
          case "new_arrivals":
            return hasBranch ? <NewArrivalsRail key={section.id} section={section} /> : null;
          case "under_10":
            return hasBranch ? <UnderPriceRail key={section.id} section={section} /> : null;
          default:
            return null; // quick_order / for_you / brands / assistant: not rendered yet
        }
      })}
    </div>
  );
};

export default HomeLayoutRenderer;
