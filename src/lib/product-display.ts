/** Localized product/category title — English uses name_en / nameEn when present (Tomo pattern). */
export function productDisplayName(
  product:
    | { name?: string | null; name_en?: string | null; nameEn?: string | null }
    | null
    | undefined,
  lang: "ar" | "en" = "ar",
): string {
  const ar = (product?.name || "").trim();
  const en = (product?.name_en || product?.nameEn || "").trim();
  if (lang === "en") return en || ar;
  return ar || en;
}

/** Category title with EN fallback. */
export function categoryDisplayName(
  category:
    | { name?: string | null; name_en?: string | null; nameEn?: string | null }
    | null
    | undefined,
  lang: "ar" | "en" = "ar",
): string {
  return productDisplayName(category, lang);
}

/**
 * Prefer language-specific category/product image when available.
 * Convention: `image_en` column or path containing `/en/` — falls back to default image.
 */
export function localizedMediaUrl(
  row: { image?: string | null; image_en?: string | null } | null | undefined,
  lang: "ar" | "en" = "ar",
): string | null {
  if (!row) return null;
  if (lang === "en") {
    const en = (row.image_en || "").trim();
    if (en) return en;
  }
  return (row.image || "").trim() || null;
}
