import { useState } from "react";
import { Filter, SlidersHorizontal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import {
  Sheet,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import {
  DEFAULT_FILTERS,
  SORT_OPTIONS,
  activeFilterCount,
  filtersSummary,
  normalizePriceRange,
  toggleValue,
  type CategoryFacets,
  type CategoryFilters,
  type ProductSort,
} from "@/lib/product-filters";

type Props = {
  filters: CategoryFilters;
  facets: CategoryFacets;
  onChange: (next: CategoryFilters) => void;
  resultCount: number;
  lang: "ar" | "en";
};

/** RTL-first filter bar: a sheet on mobile, chips + sort inline on every size. */
const CategoryFilters = ({ filters, facets, onChange, resultCount, lang }: Props) => {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<CategoryFilters>(filters);
  const count = activeFilterCount(filters);
  const ar = lang === "ar";

  const openSheet = (next: boolean) => {
    if (next) setDraft(filters);
    setOpen(next);
  };

  const apply = () => {
    onChange({ ...draft, ...normalizePriceRange(draft.minPrice, draft.maxPrice) });
    setOpen(false);
  };

  const clearAll = () => {
    setDraft(DEFAULT_FILTERS);
    onChange(DEFAULT_FILTERS);
    setOpen(false);
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Sheet open={open} onOpenChange={openSheet}>
          <SheetTrigger asChild>
            <Button variant="outline" size="sm" className="gap-1.5">
              <SlidersHorizontal className="h-4 w-4" />
              {ar ? "تصفية" : "Filters"}
              {count > 0 && (
                <Badge className="h-5 min-w-5 justify-center px-1 text-[10px]">{count}</Badge>
              )}
            </Button>
          </SheetTrigger>
          <SheetContent side={ar ? "right" : "left"} className="w-[88vw] sm:w-96 overflow-y-auto" dir={ar ? "rtl" : "ltr"}>
            <SheetHeader className="text-start">
              <SheetTitle className="flex items-center gap-2">
                <Filter className="h-4 w-4" />
                {ar ? "تصفية المنتجات" : "Filter products"}
              </SheetTitle>
            </SheetHeader>

            <div className="space-y-5 py-4">
              <div className="space-y-2">
                <Label className="text-sm">{ar ? "نطاق السعر (ر.س)" : "Price range (SAR)"}</Label>
                <div className="flex items-center gap-2">
                  <Input
                    type="number"
                    min={0}
                    dir="ltr"
                    placeholder={String(facets.min_price || 0)}
                    value={draft.minPrice ?? ""}
                    onChange={(e) =>
                      setDraft({ ...draft, minPrice: e.target.value ? Number(e.target.value) : null })
                    }
                  />
                  <span className="text-muted-foreground">—</span>
                  <Input
                    type="number"
                    min={0}
                    dir="ltr"
                    placeholder={String(facets.max_price || 0)}
                    value={draft.maxPrice ?? ""}
                    onChange={(e) =>
                      setDraft({ ...draft, maxPrice: e.target.value ? Number(e.target.value) : null })
                    }
                  />
                </div>
                {facets.max_price > 0 && (
                  <p className="text-[11px] text-muted-foreground">
                    {ar
                      ? `الأسعار في هذا القسم بين ${facets.min_price} و ${facets.max_price} ر.س`
                      : `Prices here range from ${facets.min_price} to ${facets.max_price} SAR`}
                  </p>
                )}
              </div>

              {facets.brands.length > 0 && (
                <>
                  <Separator />
                  <div className="space-y-2">
                    <Label className="text-sm">{ar ? "العلامة التجارية" : "Brand"}</Label>
                    <div className="flex flex-wrap gap-1.5">
                      {facets.brands.map((b) => {
                        const on = draft.brands.includes(b.name);
                        return (
                          <button
                            key={b.name}
                            type="button"
                            onClick={() => setDraft({ ...draft, brands: toggleValue(draft.brands, b.name) })}
                            className={cn(
                              "rounded-full border px-3 py-1 text-xs transition-colors",
                              on
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-border text-muted-foreground hover:bg-muted",
                            )}
                          >
                            {b.name}
                            <span className="opacity-70"> ({b.count})</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}

              {facets.units.length > 1 && (
                <>
                  <Separator />
                  <div className="space-y-2">
                    <Label className="text-sm">{ar ? "وحدة البيع" : "Unit"}</Label>
                    <div className="flex flex-wrap gap-1.5">
                      {facets.units.map((u) => {
                        const on = draft.units.includes(u.name);
                        return (
                          <button
                            key={u.name}
                            type="button"
                            onClick={() => setDraft({ ...draft, units: toggleValue(draft.units, u.name) })}
                            className={cn(
                              "rounded-full border px-3 py-1 text-xs transition-colors",
                              on
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-border text-muted-foreground hover:bg-muted",
                            )}
                          >
                            {u.name}
                            <span className="opacity-70"> ({u.count})</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}

              <Separator />
              <div className="flex items-center justify-between gap-4">
                <div>
                  <p className="text-sm font-medium">{ar ? "المتوفر فقط" : "In stock only"}</p>
                  <p className="text-[11px] text-muted-foreground">
                    {ar ? "إخفاء المنتجات غير المتوفرة بالفرع" : "Hide items out of stock"}
                  </p>
                </div>
                <Switch
                  checked={draft.inStockOnly}
                  onCheckedChange={(v) => setDraft({ ...draft, inStockOnly: v })}
                />
              </div>

              <div className="flex items-center justify-between gap-4">
                <div>
                  <p className="text-sm font-medium">{ar ? "العروض فقط" : "Offers only"}</p>
                  <p className="text-[11px] text-muted-foreground">
                    {ar ? "المنتجات المخفّضة وعروض الكمية" : "Discounts and quantity offers"}
                  </p>
                </div>
                <Switch
                  checked={draft.onOfferOnly}
                  onCheckedChange={(v) => setDraft({ ...draft, onOfferOnly: v })}
                />
              </div>
            </div>

            <SheetFooter className="flex-row gap-2">
              <Button className="flex-1" onClick={apply}>
                {ar ? "تطبيق" : "Apply"}
              </Button>
              <Button variant="outline" className="flex-1" onClick={clearAll}>
                {ar ? "مسح الكل" : "Clear all"}
              </Button>
            </SheetFooter>
          </SheetContent>
        </Sheet>

        <Select
          value={filters.sort}
          onValueChange={(v) => onChange({ ...filters, sort: v as ProductSort })}
        >
          <SelectTrigger className="h-9 w-auto min-w-[9.5rem] text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SORT_OPTIONS.map((o) => (
              <SelectItem key={o.value} value={o.value} className="text-xs">
                {ar ? o.ar : o.en}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {facets.offers_count > 0 && (
          <Button
            variant={filters.onOfferOnly ? "default" : "outline"}
            size="sm"
            className="text-xs"
            onClick={() => onChange({ ...filters, onOfferOnly: !filters.onOfferOnly })}
          >
            {ar ? `العروض (${facets.offers_count})` : `Offers (${facets.offers_count})`}
          </Button>
        )}

        <span className="text-xs text-muted-foreground ms-auto">
          {ar ? `${resultCount} منتج` : `${resultCount} products`}
        </span>
      </div>

      {count > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {filtersSummary(filters).map((part) => (
            <Badge key={part} variant="secondary" className="text-[11px] font-normal">
              {part}
            </Badge>
          ))}
          <Button
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-2 text-[11px] text-muted-foreground"
            onClick={clearAll}
          >
            <X className="h-3 w-3" />
            {ar ? "مسح" : "Clear"}
          </Button>
        </div>
      )}
    </div>
  );
};

export default CategoryFilters;
