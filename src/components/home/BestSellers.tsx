import { useBranchBestsellers } from "@/hooks/useHomeProducts";
import HomeProductRail from "@/components/home/HomeProductRail";

/** Standalone best sellers rail (real delivered-order quantities, fallback to featured). */
const BestSellers = ({ limit = 12 }: { limit?: number }) => {
  const { data, isLoading } = useBranchBestsellers(limit);
  return (
    <HomeProductRail
      title="الأكثر مبيعاً"
      titleEn="Best sellers"
      products={data?.products || []}
      loading={isLoading}
      seeAllHref="/categories"
      sectionId="bestsellers"
    />
  );
};

export default BestSellers;
