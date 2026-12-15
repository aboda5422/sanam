import { Link } from "react-router-dom";
import { ChevronLeft } from "lucide-react";
import ProductCard from "@/components/product/ProductCard";
import { Skeleton } from "@/components/ui/skeleton";
import type { Product } from "@/types/product";
import { useLanguage } from "@/contexts/LanguageContext";

type HomeProductRailProps = {
  title: string;
  titleEn: string;
  subtitle?: string;
  subtitleEn?: string;
  products: Product[];
  loading?: boolean;
  seeAllHref?: string;
  sectionId?: string;
};

/** Horizontal product rail used by every home_layout product section. Hidden when empty. */
const HomeProductRail = ({
  title,
  titleEn,
  subtitle,
  subtitleEn,
  products,
  loading,
  seeAllHref,
  sectionId,
}: HomeProductRailProps) => {
  const { lang, t } = useLanguage();

  if (!loading && !products.length) return null;

  return (
    <section data-home-section={sectionId} className="relative">
      <div className="flex items-end justify-between gap-3 mb-3">
        <div className="min-w-0 text-start">
          <h2 className="font-heading font-bold text-xl sm:text-2xl text-foreground tracking-tight">
            {lang === "ar" ? title : titleEn || title}
          </h2>
          {(subtitle || subtitleEn) && (
            <p className="text-xs sm:text-sm text-muted-foreground mt-1 line-clamp-1">
              {lang === "ar" ? subtitle : subtitleEn || subtitle}
            </p>
          )}
        </div>
        {seeAllHref ? (
          <Link
            to={seeAllHref}
            className="shrink-0 inline-flex items-center gap-0.5 text-xs sm:text-sm font-semibold text-primary hover:underline"
          >
            {t("عرض الكل", "See all")}
            <ChevronLeft className="h-4 w-4 rtl:rotate-0 ltr:rotate-180" />
          </Link>
        ) : null}
      </div>
      <div
        data-no-swipe
        className="flex gap-2.5 overflow-x-auto pb-1 -mx-1 px-1 snap-x snap-mandatory"
        style={{ scrollbarWidth: "none" }}
      >
        {loading
          ? Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="shrink-0 w-[148px] sm:w-[160px] h-[230px] rounded-2xl" />
            ))
          : products.map((product) => (
              <div key={product.id} className="shrink-0 w-[148px] sm:w-[160px] snap-start">
                <ProductCard product={product} />
              </div>
            ))}
      </div>
    </section>
  );
};

export default HomeProductRail;
