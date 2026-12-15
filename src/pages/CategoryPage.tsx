import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import { useParams, Link, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Loader2 } from "lucide-react";
import Header from "@/components/layout/Header";
import Footer from "@/components/layout/Footer";
import ProductCard from "@/components/product/ProductCard";
import SeoHead from "@/components/seo/SeoHead";
import { useCategoryFacets, useCategoryProductsInfinite } from "@/hooks/useProducts";
import CategoryFilters from "@/components/product/CategoryFilters";
import { useQuantityOffers } from "@/hooks/useQuantityOffers";
import { isOfferLive } from "@/lib/quantity-offers";
import {
  DEFAULT_FILTERS,
  EMPTY_FACETS,
  activeFilterCount,
  applyFiltersToParams,
  filtersFromSearchParams,
  type CategoryFilters as CategoryFilterState,
} from "@/lib/product-filters";
import { useCategories, useCategorySections } from "@/hooks/useCategories";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { categories as staticCategories } from "@/data/store-data";
import { useLanguage } from "@/contexts/LanguageContext";
import { cn } from "@/lib/utils";
import { supabase } from "@/integrations/supabase/client";
import {
  breadcrumbJsonLd,
  categoryTitle,
  collectionPageJsonLd,
  truncateMeta,
} from "@/lib/seo";

/** Sanam-only categories in Supabase but not always in the static Ninja list */
const EXTRA_BY_SECTION: Record<string, string[]> = {
  daily: ["cheese-pickles-weighed"],
  pantry: ["roastery-weighed"],
  home: ["plastics-section", "charcoal-gas", "cooking-tools", "summer-resort-goods"],
};

const CategoryPage = () => {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { data: dbCategories } = useCategories();
  const { data: categorySections = [] } = useCategorySections();
  const sectionScrollRef = useRef<HTMLDivElement>(null);
  const subScrollRef = useRef<HTMLDivElement>(null);
  const { lang, t } = useLanguage();

  const staticCat = staticCategories.find((c) => c.id === id);

  const branchCategory = dbCategories?.find(
    (c) =>
      c.slug === id ||
      c.id === id ||
      c.name === staticCat?.name ||
      c.slug === staticCat?.id
  );

  // SEO / deep-link: resolve category by slug before a branch is chosen.
  const { data: publicCategory } = useQuery({
    queryKey: ["category-by-slug-seo", id],
    enabled: !!id && !branchCategory && !staticCat,
    staleTime: 60_000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("categories")
        .select("id, name, name_en, image, slug, section, is_active, sort_order, branch_id")
        .eq("slug", id!)
        .eq("is_active", true)
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  const dbCategory = branchCategory || (publicCategory as typeof branchCategory) || undefined;

  const [searchParams, setSearchParams] = useSearchParams();
  const filters = useMemo(() => filtersFromSearchParams(searchParams), [searchParams]);
  const { offers: quantityOffers, branchId: offersBranchId } = useQuantityOffers();

  // A live quantity rule makes a product count as "on offer" too.
  const offerContext = useMemo(() => {
    const live = quantityOffers.filter((o) => isOfferLive(o));
    const coversCategory = live.some(
      (o) =>
        o.scope_kind === "all" ||
        (o.scope_kind === "category" && !!dbCategory?.id && o.category_id === dbCategory.id),
    );
    return {
      coversCategory,
      productIds: live
        .filter((o) => o.scope_kind === "product" && o.product_id)
        .map((o) => o.product_id as string),
    };
  }, [quantityOffers, dbCategory?.id, offersBranchId]);

  const setFilters = useCallback(
    (next: CategoryFilterState) => {
      setSearchParams((current) => applyFiltersToParams(current, next), { replace: true });
    },
    [setSearchParams],
  );

  const { data: facets } = useCategoryFacets(dbCategory?.id, filters.inStockOnly);

  const {
    data: productPages,
    isLoading,
    isFetchingNextPage,
    hasNextPage,
    fetchNextPage,
  } = useCategoryProductsInfinite(dbCategory?.id, filters, offerContext);

  const products = useMemo(
    () => productPages?.pages.flatMap((p) => p.rows) ?? [],
    [productPages],
  );
  const totalProducts = productPages?.pages[0]?.total ?? products.length;

  const loadMoreRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = loadMoreRef.current;
    if (!el || !hasNextPage) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && hasNextPage && !isFetchingNextPage) {
          void fetchNextPage();
        }
      },
      { rootMargin: "400px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, dbCategory?.id, filters]);

  const categoryName = staticCat
    ? lang === "ar"
      ? staticCat.name
      : staticCat.nameEn
    : dbCategory
      ? lang === "ar"
        ? dbCategory.name
        : dbCategory.name_en || dbCategory.name
      : "";

  const activeSectionId = useMemo(() => {
    if (staticCat?.section) return staticCat.section;
    if (dbCategory?.section) return dbCategory.section;
    if (dbCategory?.slug) {
      const match = staticCategories.find((c) => c.id === dbCategory.slug);
      if (match) return match.section;
    }
    return categorySections[0]?.id ?? "daily";
  }, [staticCat, dbCategory, categorySections]);

  const sectionOptions = useMemo(() => {
    return categorySections.filter((section) => {
      const hasStatic = staticCategories.some((c) => c.section === section.id);
      const extra = EXTRA_BY_SECTION[section.id] || [];
      const hasExtra = extra.some((slug) => dbCategories?.some((c) => c.slug === slug));
      const hasDb = dbCategories?.some((c) => c.section === section.id);
      return hasStatic || hasExtra || hasDb;
    });
  }, [dbCategories, categorySections]);

  const subCategories = useMemo(() => {
    const fromDb = (dbCategories || [])
      .filter((c) => c.section === activeSectionId)
      .map((c) => ({
        slug: c.slug,
        name: c.name,
        nameEn: c.name_en || c.name,
        dbId: c.id,
      }));
    if (fromDb.length) return fromDb;

    const fromStatic = staticCategories
      .filter((c) => c.section === activeSectionId)
      .map((c) => {
        const db = dbCategories?.find((d) => d.slug === c.id || d.name === c.name);
        return {
          slug: c.id,
          name: c.name,
          nameEn: c.nameEn,
          dbId: db?.id,
        };
      });
    return fromStatic;
  }, [activeSectionId, dbCategories]);

  const activeSubSlug = dbCategory?.slug || staticCat?.id || id || "";

  useEffect(() => {
    const el = sectionScrollRef.current?.querySelector<HTMLElement>("[data-active='true']");
    el?.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
  }, [activeSectionId]);

  useEffect(() => {
    const el = subScrollRef.current?.querySelector<HTMLElement>("[data-active='true']");
    el?.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
  }, [activeSubSlug, activeSectionId]);

  const scrollStrip = (ref: RefObject<HTMLDivElement | null>, dir: "left" | "right") => {
    ref.current?.scrollBy({ left: dir === "left" ? -200 : 200, behavior: "smooth" });
  };

  const selectSection = (sectionId: string) => {
    if (sectionId === activeSectionId) return;
    const firstDb = dbCategories?.find((c) => c.section === sectionId);
    const firstStatic = staticCategories.find((c) => c.section === sectionId);
    const targetSlug = firstDb?.slug || firstStatic?.id;
    if (targetSlug) navigate(`/category/${targetSlug}`);
  };

  const categoryPath = `/category/${id || ""}`;
  const categoryDesc = categoryName
    ? truncateMeta(`تسوّق ${categoryName} من سنام سوبر ماركت — منتجات طازجة وتوصيل في مكة والرياض.`)
    : undefined;
  const categorySeoLd = categoryName
    ? [
        collectionPageJsonLd({
          name: categoryName,
          description: categoryDesc,
          path: categoryPath,
        }),
        breadcrumbJsonLd([
          { name: "الرئيسية", path: "/" },
          { name: categoryName, path: categoryPath },
        ]),
      ]
    : undefined;

  if (!staticCat && !dbCategory && dbCategories) {
    return (
      <div className="min-h-screen flex flex-col">
        <SeoHead
          title="القسم غير موجود | سنام سوبر ماركت"
          description="هذا القسم غير متوفر حالياً."
          path={categoryPath}
          noIndex
        />
        <Header />
        <main className="flex-1 container py-12 text-center">
          <h1 className="font-heading text-xl font-bold mb-2">
            {t("القسم غير موجود", "Category not found")}
          </h1>
          <p className="text-muted-foreground text-sm">
            {t("الرجاء اختيار قسم آخر", "Please choose another category")}
          </p>
        </main>
        <Footer />
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col">
      <SeoHead
        title={categoryName ? categoryTitle(categoryName) : undefined}
        description={categoryDesc}
        path={categoryPath}
        image={dbCategory?.image || staticCat?.image}
        jsonLd={categorySeoLd}
      />
      <Header />
      <main className="flex-1">
        <div className="container pt-6 pb-3">
          <div className="flex items-center justify-between gap-3 mb-1">
            <h1 className="font-heading font-bold text-2xl text-start flex-1">{categoryName}</h1>
            <Link
              to="/categories"
              className="shrink-0 text-xs text-muted-foreground hover:text-primary whitespace-nowrap"
            >
              {t("جميع الأقسام", "All Categories")}
            </Link>
          </div>
        </div>

        {/* Main sections strip */}
        <div className="relative border-b bg-background">
          <div className="container relative">
            <button
              type="button"
              onClick={() => scrollStrip(sectionScrollRef, "right")}
              className="absolute right-1 top-1/2 -translate-y-1/2 z-10 hidden h-7 w-7 items-center justify-center rounded-full bg-background/90 shadow backdrop-blur hover:bg-muted md:right-2 md:flex"
              aria-label={t("تمرير يمين", "Scroll right")}
            >
              <ChevronRight className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => scrollStrip(sectionScrollRef, "left")}
              className="absolute left-1 top-1/2 -translate-y-1/2 z-10 hidden h-7 w-7 items-center justify-center rounded-full bg-background/90 shadow backdrop-blur hover:bg-muted md:left-2 md:flex"
              aria-label={t("تمرير يسار", "Scroll left")}
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <div
              ref={sectionScrollRef}
              data-no-swipe
              className="flex gap-2 overflow-x-auto scrollbar-hide py-2.5 px-1 md:px-8"
              style={{ scrollbarWidth: "none" }}
            >
              {sectionOptions.map((section) => {
                const active = section.id === activeSectionId;
                return (
                  <button
                    key={section.id}
                    type="button"
                    data-active={active ? "true" : undefined}
                    onClick={() => selectSection(section.id)}
                    className={cn(
                      "whitespace-nowrap px-3.5 py-1.5 rounded-full text-xs font-semibold transition-colors shrink-0 border",
                      active
                        ? "bg-primary text-primary-foreground border-primary"
                        : "bg-muted/40 text-muted-foreground border-transparent hover:bg-muted hover:text-foreground"
                    )}
                  >
                    {lang === "ar" ? section.title : section.titleEn}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Subcategories strip */}
        {subCategories.length > 0 && (
          <div className="relative border-b mb-4 bg-muted/20">
            <div className="container relative">
              <button
                type="button"
                onClick={() => scrollStrip(subScrollRef, "right")}
                className="absolute right-1 top-1/2 -translate-y-1/2 z-10 hidden h-7 w-7 items-center justify-center rounded-full bg-background/90 shadow backdrop-blur hover:bg-muted md:right-2 md:flex"
                aria-label={t("تمرير يمين", "Scroll right")}
              >
                <ChevronRight className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => scrollStrip(subScrollRef, "left")}
                className="absolute left-1 top-1/2 -translate-y-1/2 z-10 hidden h-7 w-7 items-center justify-center rounded-full bg-background/90 shadow backdrop-blur hover:bg-muted md:left-2 md:flex"
                aria-label={t("تمرير يسار", "Scroll left")}
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <div
                ref={subScrollRef}
                data-no-swipe
                className="flex gap-1.5 overflow-x-auto scrollbar-hide py-2 px-1 md:px-8"
                style={{ scrollbarWidth: "none" }}
              >
                {subCategories.map((cat) => {
                  const active = cat.slug === activeSubSlug;
                  return (
                    <Link
                      key={cat.slug}
                      to={`/category/${cat.slug}`}
                      data-active={active ? "true" : undefined}
                      className={cn(
                        "whitespace-nowrap px-3 py-1.5 rounded-full text-xs font-medium transition-colors shrink-0",
                        active
                          ? "bg-foreground text-background"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground"
                      )}
                    >
                      {lang === "ar" ? cat.name : cat.nameEn}
                    </Link>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        <div className="container pb-8">
          {dbCategory?.id && (
            <div className="pb-3">
              <CategoryFilters
                filters={filters}
                facets={facets ?? EMPTY_FACETS}
                onChange={setFilters}
                resultCount={totalProducts}
                lang={lang === "ar" ? "ar" : "en"}
              />
            </div>
          )}
          {isLoading ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-7 gap-2">
              {Array.from({ length: 14 }).map((_, i) => (
                <Skeleton key={i} className="aspect-square rounded-xl" />
              ))}
            </div>
          ) : products.length > 0 ? (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-7 gap-2">
                {products.map((product, i) => (
                  <ProductCard key={product.id} product={product} priority={i < 8} />
                ))}
              </div>
              <div ref={loadMoreRef} className="flex justify-center py-6">
                {isFetchingNextPage ? (
                  <Loader2 className="h-6 w-6 animate-spin text-primary" />
                ) : hasNextPage ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void fetchNextPage()}
                  >
                    {t("عرض المزيد", "Load more")}
                  </Button>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {t(`عرض ${products.length} منتج`, `Showing ${products.length} products`)}
                  </p>
                )}
              </div>
            </>
          ) : (
            <div className="text-center py-12 space-y-3">
              <p className="text-muted-foreground text-sm">
                {activeFilterCount(filters) > 0
                  ? t("لا توجد منتجات مطابقة للتصفية", "No products match these filters")
                  : t("لا توجد منتجات في هذا القسم حالياً", "No products in this category yet")}
              </p>
              {activeFilterCount(filters) > 0 && (
                <Button variant="outline" size="sm" onClick={() => setFilters(DEFAULT_FILTERS)}>
                  {t("مسح التصفية", "Clear filters")}
                </Button>
              )}
            </div>
          )}
        </div>
      </main>
      <div className="hidden md:block">
        <Footer />
      </div>
    </div>
  );
};

export default CategoryPage;
