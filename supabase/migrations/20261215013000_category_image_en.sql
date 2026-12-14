-- Future EN media for categories (Tomo-style localization path)
ALTER TABLE public.categories
  ADD COLUMN IF NOT EXISTS image_en text;

COMMENT ON COLUMN public.categories.image_en IS
  'Optional English-locale category image; storefront falls back to image when null';
