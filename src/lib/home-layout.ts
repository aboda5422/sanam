/** Homepage marketing layout — controllable via store_settings.home_layout */

export const HOME_LAYOUT_KEY = "home_layout";

export type HomeSectionId =
  | "weekend_offers"
  | "categories"
  | "today_offers"
  | "bestsellers"
  | "quick_order"
  | "buy_more_save"
  | "under_10"
  | "seasonal"
  | "new_arrivals"
  | "for_you"
  | "order_again"
  | "brands"
  | "assistant";

export type HomeSectionConfig = {
  id: HomeSectionId;
  enabled: boolean;
  sortOrder: number;
  title: string;
  titleEn: string;
  subtitle?: string;
  subtitleEn?: string;
  maxItems?: number;
  /** Under-X price ceiling (SAR) */
  priceMax?: number;
  /** Match products.extra_label / name for seasonal / buy-more rails */
  labelMatch?: string;
};

export type HomeLayoutConfig = {
  sections: HomeSectionConfig[];
};

/** Banner sections were removed from the homepage. Stale saved entries are dropped on merge. */
const REMOVED_SECTION_IDS = new Set(["hero", "promo_banner", "secondary_banner"]);

export const DEFAULT_HOME_SECTIONS: HomeSectionConfig[] = [
  {
    id: "weekend_offers",
    enabled: true,
    sortOrder: 2,
    title: "عروض نهاية الأسبوع",
    titleEn: "Weekend offers",
    subtitle: "عروض محدودة بزمن — اغتنمها قبل انتهاء العطلة",
    subtitleEn: "Time-limited weekend deals",
    maxItems: 12,
    labelMatch: "نهاية|أسبوعي|weekend",
  },
  {
    id: "categories",
    enabled: true,
    sortOrder: 3,
    title: "التصنيفات الرئيسية",
    titleEn: "Main categories",
    subtitle: "اختصارات مباشرة لأهم الأقسام",
    subtitleEn: "Shortcuts to top departments",
    maxItems: 12,
  },
  {
    id: "today_offers",
    enabled: true,
    sortOrder: 4,
    title: "عروض اليوم",
    titleEn: "Today's offers",
    subtitle: "حملات يومية متجددة",
    subtitleEn: "Fresh daily campaigns",
    maxItems: 12,
  },
  {
    id: "bestsellers",
    enabled: true,
    sortOrder: 5,
    title: "الأكثر مبيعاً",
    titleEn: "Best sellers",
    subtitle: "الأعلى طلباً لدعم ثقة الشراء",
    subtitleEn: "Top picks customers love",
    maxItems: 12,
  },
  {
    id: "quick_order",
    enabled: true,
    sortOrder: 6,
    title: "اطلبها بسرعة",
    titleEn: "Order quickly",
    subtitle: "أساسيات يومية بإضافة فورية",
    subtitleEn: "Everyday essentials — one tap",
    maxItems: 12,
  },
  {
    id: "buy_more_save",
    enabled: true,
    sortOrder: 7,
    title: "اشترِ أكثر ووفّر",
    titleEn: "Buy more & save",
    subtitle: "عروض كميات وباقات ترفع متوسط السلة",
    subtitleEn: "Quantity deals that grow your basket",
    maxItems: 12,
    labelMatch: "وفر|اشتر|كمية|باقة|وفر",
  },
  {
    id: "under_10",
    enabled: true,
    sortOrder: 9,
    title: "تحت 10 ريال",
    titleEn: "Under 10 SAR",
    subtitle: "إضافات ذكية بميزانية خفيفة",
    subtitleEn: "Smart add-ons under 10 SAR",
    maxItems: 12,
    priceMax: 10,
  },
  {
    id: "seasonal",
    enabled: true,
    sortOrder: 10,
    title: "قسم موسمي",
    titleEn: "Seasonal picks",
    subtitle: "حملات المناسبات — قابلة للتغيير من الإدارة",
    subtitleEn: "Seasonal campaigns — editable anytime",
    maxItems: 12,
    labelMatch: "موسم|رمضان|العيد|صيفي|شتوي|مناسب",
  },
  {
    id: "new_arrivals",
    enabled: true,
    sortOrder: 11,
    title: "وصل حديثاً",
    titleEn: "New arrivals",
    subtitle: "أحدث المنتجات في المتجر",
    subtitleEn: "Just landed in store",
    maxItems: 12,
  },
  {
    id: "for_you",
    enabled: true,
    sortOrder: 12,
    title: "مختارة لك",
    titleEn: "Picked for you",
    subtitle: "اقتراحات تناسب ذوقك وسلوكك",
    subtitleEn: "Suggestions based on your taste",
    maxItems: 12,
  },
  {
    id: "order_again",
    enabled: true,
    sortOrder: 13,
    title: "اطلبها مرة ثانية",
    titleEn: "Order again",
    subtitle: "أعد شراء ما طلبته سابقاً بسهولة",
    subtitleEn: "Reorder what you loved",
    maxItems: 12,
  },
  {
    id: "brands",
    enabled: true,
    sortOrder: 14,
    title: "ماركات مختارة",
    titleEn: "Featured brands",
    subtitle: "علامات تجارية متوفرة داخل سنام",
    subtitleEn: "Brands available at Sanam",
    maxItems: 10,
  },
  {
    id: "assistant",
    enabled: true,
    sortOrder: 16,
    title: "مساعد سنام",
    titleEn: "Sanam assistant",
  },
];

export function mergeHomeLayout(raw: unknown): HomeLayoutConfig {
  const defaults = DEFAULT_HOME_SECTIONS;
  const cloneDefaults = () => defaults.map((s) => ({ ...s }));

  if (!raw || typeof raw !== "object") {
    return { sections: cloneDefaults() };
  }

  const incoming = ((raw as HomeLayoutConfig).sections || []).filter(
    (s) => !REMOVED_SECTION_IDS.has(s.id),
  );
  if (!Array.isArray(incoming) || incoming.length === 0) {
    return { sections: cloneDefaults() };
  }

  const byId = new Map(incoming.map((s) => [s.id, s]));
  const merged: HomeSectionConfig[] = defaults.map((def) => {
    const override = byId.get(def.id);
    if (!override) return { ...def };
    return {
      ...def,
      ...override,
      id: def.id,
      title: override.title || def.title,
      titleEn: override.titleEn || def.titleEn,
    };
  });

  // Preserve any unknown future ids from admin
  for (const s of incoming) {
    if (!merged.some((m) => m.id === s.id)) merged.push(s);
  }

  return {
    sections: [...merged].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)),
  };
}

export function discountPercent(price: number, original: number | null | undefined): number {
  if (!original || original <= price) return 0;
  return Math.round(((original - price) / original) * 100);
}

export function labelMatches(text: string | null | undefined, pattern?: string): boolean {
  if (!pattern || !text) return false;
  try {
    return new RegExp(pattern, "i").test(text);
  } catch {
    return text.toLowerCase().includes(pattern.toLowerCase());
  }
}
