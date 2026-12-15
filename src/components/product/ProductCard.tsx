import { useMemo } from "react";
import { Plus, Minus, Clock, Gift } from "lucide-react";
import { useCart } from "@/contexts/CartContext";
import { useLanguage } from "@/contexts/LanguageContext";
import type { Product } from "@/types/product";
import { toLegacyProduct } from "@/types/product";
import { SmartImage } from "@/components/ui/SmartImage";
import { Link } from "react-router-dom";
import { productDisplayName } from "@/lib/product-display";
import { normalizeStorefrontProduct, offerEndsLabel } from "@/lib/offer-schedule";
import { hasDualUnit, unitListPrice, unitSellPrice } from "@/lib/product-units";
import { useQuantityOffers } from "@/hooks/useQuantityOffers";
import { badgeOfferFor, offerBadgeLabel } from "@/lib/quantity-offers";

interface ProductCardProps {
  product: Product;
  /** First-screen cards can opt into eager load; default is lazy. */
  priority?: boolean;
}

const ProductCard = ({ product: rawProduct, priority = false }: ProductCardProps) => {
  const { items, addItem, updateQuantity } = useCart();
  const { t, lang } = useLanguage();
  // Respect offer schedule (not started / ended / disabled) and offer channel before showing or charging.
  const product = useMemo(() => normalizeStorefrontProduct(rawProduct), [rawProduct]);
  const endsLabel = offerEndsLabel(rawProduct, lang === "en" ? "en" : "ar");
  const dual = hasDualUnit(product) && product.alt_price != null;
  const altSell = dual ? unitSellPrice(product as any, "alt", "app") : 0;
  const altList = dual ? unitListPrice(product as any, "alt", "app") : undefined;
  const unitLabel = (product.unit || "").trim();
  const cartItem = items.find((i) => i.product.id === product.id);
  const legacyProduct = toLegacyProduct(product);
  const { offers, branchId } = useQuantityOffers();
  const quantityOffer = badgeOfferFor(offers, {
    productId: product.id,
    categoryId: product.category_id,
    branchId,
  });
  const discount =
    product.original_price && product.original_price > product.price
      ? Math.round(((product.original_price - product.price) / product.original_price) * 100)
      : 0;
  const displayName = productDisplayName(product, lang);
  const sar = t("ر.س", "SAR");
  const isPlaceholder =
    !product.image ||
    product.image.includes("placeholder.") ||
    product.image.endsWith("/logo-mark.png") ||
    product.image.endsWith("/logo-mark.webp");

  return (
    <div
      className="bg-card rounded-xl overflow-hidden group relative"
      style={{ contentVisibility: "auto", containIntrinsicSize: "0 280px" }}
    >
      <div className="relative">
        <Link to={`/product/${product.id}`} className="block">
          <div
            className={`relative aspect-square overflow-hidden bg-white ${
              isPlaceholder ? "p-8 sm:p-10" : "p-3"
            }`}
          >
            <SmartImage
              src={product.image || "/placeholder.webp"}
              preset="card"
              alt={displayName}
              width={isPlaceholder ? 160 : 200}
              height={isPlaceholder ? 160 : 200}
              className={`w-full h-full object-contain ${
                isPlaceholder ? "" : "group-hover:scale-105 transition-transform duration-300"
              }`}
              loading={priority ? "eager" : "lazy"}
              decoding="async"
              fetchPriority={priority ? "high" : "low"}
            />
            {discount > 0 && (
              <span className="absolute top-2 end-2 bg-destructive text-white text-[10px] font-bold px-1.5 py-0.5 rounded">
                {discount}%-
              </span>
            )}
            {product.is_featured && (
              <span className="absolute top-2 start-2 bg-primary text-white text-[10px] font-bold px-1.5 py-0.5 rounded max-w-[7rem] truncate">
                {product.extra_label || t("الأكثر مبيعاً", "Bestseller")}
              </span>
            )}
          </div>
        </Link>

        {/* Anchored to image corner so it never covers the price */}
        <div className="absolute bottom-2 start-2 z-10">
          {cartItem ? (
            <div className="flex items-center gap-0.5 bg-primary rounded-full shadow-md">
              <button
                type="button"
                className="w-7 h-7 flex items-center justify-center text-primary-foreground rounded-full hover:bg-primary-dark transition-colors"
                onClick={() => updateQuantity(product.id, cartItem.quantity - 1)}
              >
                <Minus className="h-3 w-3" />
              </button>
              <span className="text-primary-foreground text-xs font-bold w-4 text-center">{cartItem.quantity}</span>
              <button
                type="button"
                className="w-7 h-7 flex items-center justify-center text-primary-foreground rounded-full hover:bg-primary-dark transition-colors"
                onClick={() => updateQuantity(product.id, cartItem.quantity + 1)}
              >
                <Plus className="h-3 w-3" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="w-7 h-7 flex items-center justify-center bg-white border border-border text-foreground rounded-full shadow-sm hover:bg-muted transition-colors"
              onClick={() => addItem(legacyProduct)}
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="px-2 pb-3 pt-1">
        <div className="flex items-baseline gap-1 mb-0.5 flex-wrap">
          <span className={`font-heading font-bold text-base ${discount > 0 ? "text-destructive" : "text-foreground"}`}>
            {product.price.toFixed(2)}
          </span>
          <span className="text-xs text-muted-foreground">{sar}</span>
          {unitLabel && (dual || product.size_label) ? (
            <span className="text-[10px] text-muted-foreground">/ {unitLabel}</span>
          ) : null}
        </div>
        {discount > 0 && product.original_price ? (
          <span className="text-xs text-muted-foreground line-through block">
            {product.original_price.toFixed(2)} {sar}
          </span>
        ) : null}
        {dual && (
          <p className="text-[11px] text-muted-foreground">
            {(product.alt_unit || "").trim()}:{" "}
            <span className={altList != null ? "font-semibold text-destructive" : undefined}>
              {altSell.toFixed(2)} {sar}
            </span>
            {altList != null ? (
              <span dir="ltr" className="line-through ms-1">
                {altList.toFixed(2)} {sar}
              </span>
            ) : null}
          </p>
        )}
        {discount > 0 && endsLabel ? (
          <p className="text-[10px] text-destructive font-semibold flex items-center gap-0.5 mt-0.5">
            <Clock className="h-3 w-3" />
            {endsLabel}
          </p>
        ) : null}
        {quantityOffer && (
          <span className="mt-1 inline-flex items-center gap-1 rounded-md bg-primary/10 px-1.5 py-0.5 text-[10px] font-bold text-primary">
            <Gift className="h-3 w-3" />
            {offerBadgeLabel(quantityOffer, lang === "en" ? "en" : "ar")}
          </span>
        )}
        <Link to={`/product/${product.id}`}>
          <h3 className="text-sm text-foreground mt-1 line-clamp-2 leading-relaxed hover:text-primary transition-colors">
            {displayName}
          </h3>
        </Link>
        {(product.brand || product.size_label || (dual && product.units_per_pack)) && (
          <p className="text-[11px] text-muted-foreground mt-0.5 line-clamp-1">
            {[
              product.brand,
              product.size_label,
              dual && product.units_per_pack
                ? `${unitLabel || t("كرتون", "Pack")} = ${product.units_per_pack} ${(product.alt_unit || "").trim()}`
                : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        )}
        {product.extra_label && (
          <p className="text-[10px] text-primary mt-0.5 line-clamp-1">{product.extra_label}</p>
        )}
      </div>
    </div>
  );
};

export default ProductCard;
