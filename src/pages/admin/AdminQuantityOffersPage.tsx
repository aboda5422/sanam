import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import AdminLayout from "@/components/admin/AdminLayout";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Gift, Loader2, Plus, Search, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  offerBadgeLabel,
  parseQuantityOffer,
  type QuantityOffer,
  type QuantityOfferScope,
} from "@/lib/quantity-offers";

type ProductHit = { id: string; name: string; price: number; category_id: string | null };

const OFFER_SELECT =
  "id, title, description, buy_quantity, get_quantity, reward_percent, scope_kind, product_id, category_id, branch_ids, starts_at, ends_at, is_active, max_rewards_per_order, priority, created_at";

const emptyForm = {
  title: "",
  description: "",
  buy_quantity: 2,
  get_quantity: 1,
  reward_percent: 100,
  scope_kind: "product" as QuantityOfferScope,
  product_id: "",
  category_id: "",
  branch_ids: [] as string[],
  starts_at: "",
  ends_at: "",
  max_rewards_per_order: "",
  priority: 0,
};

const toLocalInput = (iso: string | null) => (iso ? new Date(iso).toISOString().slice(0, 16) : "");

const AdminQuantityOffersPage = () => {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({ ...emptyForm });
  const [productSearch, setProductSearch] = useState("");
  const [productHits, setProductHits] = useState<ProductHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [selectedProduct, setSelectedProduct] = useState<ProductHit | null>(null);

  const offersQuery = useQuery({
    queryKey: ["admin-quantity-offers"],
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("quantity_offers")
        .select(OFFER_SELECT)
        .order("created_at", { ascending: false });
      if (error) throw error;
      return ((data || []) as Record<string, unknown>[]).map(parseQuantityOffer);
    },
  });

  const categoriesQuery = useQuery({
    queryKey: ["admin-offer-categories"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("categories")
        .select("id, name")
        .eq("is_active", true)
        .order("sort_order");
      if (error) throw error;
      return (data || []) as { id: string; name: string }[];
    },
  });

  const branchesQuery = useQuery({
    queryKey: ["admin-offer-branches"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("branches")
        .select("id, name")
        .eq("is_active", true)
        .order("name");
      if (error) throw error;
      return (data || []) as { id: string; name: string }[];
    },
  });

  const categoryNames = useMemo(
    () => Object.fromEntries((categoriesQuery.data || []).map((c) => [c.id, c.name])),
    [categoriesQuery.data],
  );
  const branchNames = useMemo(
    () => Object.fromEntries((branchesQuery.data || []).map((b) => [b.id, b.name])),
    [branchesQuery.data],
  );

  const searchProducts = async () => {
    const term = productSearch.trim();
    if (term.length < 2) return;
    setSearching(true);
    try {
      const { data, error } = await supabase
        .from("products")
        .select("id, name, price, category_id")
        .ilike("name", `%${term}%`)
        .eq("is_active", true)
        .limit(15);
      if (error) throw error;
      setProductHits((data || []) as ProductHit[]);
    } catch (e) {
      toast.error((e as Error).message || "تعذر البحث");
    } finally {
      setSearching(false);
    }
  };

  const createOffer = useMutation({
    mutationFn: async () => {
      const title = form.title.trim();
      if (!title) throw new Error("اسم العرض مطلوب");
      if (form.scope_kind === "product" && !form.product_id) throw new Error("اختر المنتج المستهدف");
      if (form.scope_kind === "category" && !form.category_id) throw new Error("اختر القسم المستهدف");
      if (form.buy_quantity < 1 || form.get_quantity < 1) throw new Error("الكميات يجب أن تكون 1 أو أكثر");
      if (form.reward_percent <= 0 || form.reward_percent > 100) throw new Error("نسبة الخصم بين 1 و 100");

      const { data: auth } = await supabase.auth.getUser();
      const payload = {
        title,
        description: form.description.trim() || null,
        buy_quantity: form.buy_quantity,
        get_quantity: form.get_quantity,
        reward_percent: form.reward_percent,
        scope_kind: form.scope_kind,
        product_id: form.scope_kind === "product" ? form.product_id : null,
        category_id: form.scope_kind === "category" ? form.category_id : null,
        branch_ids: form.branch_ids.length ? form.branch_ids : null,
        starts_at: form.starts_at ? new Date(form.starts_at).toISOString() : null,
        ends_at: form.ends_at ? new Date(form.ends_at).toISOString() : null,
        max_rewards_per_order: form.max_rewards_per_order
          ? Number(form.max_rewards_per_order)
          : null,
        priority: Number(form.priority) || 0,
        created_by: auth?.user?.id ?? null,
      };
      const { error } = await (supabase as any).from("quantity_offers").insert(payload);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("تم إنشاء العرض");
      setForm({ ...emptyForm });
      setSelectedProduct(null);
      setProductHits([]);
      setProductSearch("");
      queryClient.invalidateQueries({ queryKey: ["admin-quantity-offers"] });
      queryClient.invalidateQueries({ queryKey: ["quantity-offers"] });
    },
    onError: (e: Error) => toast.error(e.message || "تعذر إنشاء العرض"),
  });

  const toggleOffer = useMutation({
    mutationFn: async ({ id, is_active }: { id: string; is_active: boolean }) => {
      const { error } = await (supabase as any)
        .from("quantity_offers")
        .update({ is_active })
        .eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin-quantity-offers"] });
      queryClient.invalidateQueries({ queryKey: ["quantity-offers"] });
    },
    onError: (e: Error) => toast.error(e.message || "تعذر التحديث"),
  });

  const deleteOffer = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await (supabase as any).from("quantity_offers").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("تم حذف العرض");
      queryClient.invalidateQueries({ queryKey: ["admin-quantity-offers"] });
      queryClient.invalidateQueries({ queryKey: ["quantity-offers"] });
    },
    onError: (e: Error) => toast.error(e.message || "تعذر الحذف"),
  });

  const scopeLabel = (offer: QuantityOffer) => {
    if (offer.scope_kind === "all") return "كل المنتجات";
    if (offer.scope_kind === "category") return `قسم: ${categoryNames[offer.category_id || ""] || "—"}`;
    return "منتج محدد";
  };

  return (
    <AdminLayout title="عروض الكمية">
      <div className="space-y-6">
        <div className="rounded-xl border bg-card p-4 sm:p-6 space-y-4">
          <div className="flex items-center gap-2">
            <Gift className="h-5 w-5 text-primary" />
            <h2 className="font-heading font-bold">عرض جديد</h2>
          </div>
          <p className="text-xs text-muted-foreground leading-relaxed">
            يُطبَّق العرض تلقائياً في السلة وعند إنشاء الطلب — يُعاد احتساب الخصم في الخادم من
            أسعار الفرع، فلا يمكن للعميل تعديله من المتصفح.
          </p>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5 sm:col-span-2">
              <Label>اسم العرض</Label>
              <Input
                value={form.title}
                onChange={(e) => setForm({ ...form, title: e.target.value })}
                placeholder="اشترِ 2 واحصل على 1 مجاناً"
              />
            </div>
            <div className="space-y-1.5">
              <Label>اشترِ (كمية)</Label>
              <Input
                type="number"
                min={1}
                dir="ltr"
                value={form.buy_quantity}
                onChange={(e) => setForm({ ...form, buy_quantity: Number(e.target.value) || 1 })}
              />
            </div>
            <div className="space-y-1.5">
              <Label>واحصل على (كمية)</Label>
              <Input
                type="number"
                min={1}
                dir="ltr"
                value={form.get_quantity}
                onChange={(e) => setForm({ ...form, get_quantity: Number(e.target.value) || 1 })}
              />
            </div>
            <div className="space-y-1.5">
              <Label>نسبة الخصم على الكمية المجانية</Label>
              <Input
                type="number"
                min={1}
                max={100}
                dir="ltr"
                value={form.reward_percent}
                onChange={(e) => setForm({ ...form, reward_percent: Number(e.target.value) || 100 })}
              />
              <p className="text-[11px] text-muted-foreground">100% = مجاناً تماماً</p>
            </div>
            <div className="space-y-1.5">
              <Label>أقصى كمية مجانية بالطلب</Label>
              <Input
                type="number"
                min={1}
                dir="ltr"
                placeholder="بدون حد"
                value={form.max_rewards_per_order}
                onChange={(e) => setForm({ ...form, max_rewards_per_order: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <Label>النطاق</Label>
              <Select
                value={form.scope_kind}
                onValueChange={(v) => setForm({ ...form, scope_kind: v as QuantityOfferScope })}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="product">منتج محدد</SelectItem>
                  <SelectItem value="category">قسم كامل</SelectItem>
                  <SelectItem value="all">كل المنتجات</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>الأولوية</Label>
              <Input
                type="number"
                dir="ltr"
                value={form.priority}
                onChange={(e) => setForm({ ...form, priority: Number(e.target.value) || 0 })}
              />
            </div>

            {form.scope_kind === "category" && (
              <div className="space-y-1.5 sm:col-span-2">
                <Label>القسم</Label>
                <Select
                  value={form.category_id}
                  onValueChange={(v) => setForm({ ...form, category_id: v })}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="اختر القسم" />
                  </SelectTrigger>
                  <SelectContent>
                    {(categoriesQuery.data || []).map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {c.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            {form.scope_kind === "product" && (
              <div className="space-y-1.5 sm:col-span-2">
                <Label>المنتج</Label>
                <div className="flex gap-2">
                  <Input
                    value={productSearch}
                    onChange={(e) => setProductSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void searchProducts();
                      }
                    }}
                    placeholder="ابحث باسم المنتج"
                  />
                  <Button type="button" variant="secondary" onClick={() => void searchProducts()} disabled={searching}>
                    {searching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
                  </Button>
                </div>
                {selectedProduct && (
                  <p className="text-xs text-primary font-semibold">
                    المنتج المختار: {selectedProduct.name} — {selectedProduct.price} ر.س
                  </p>
                )}
                {productHits.length > 0 && (
                  <div className="max-h-48 overflow-y-auto rounded-lg border divide-y">
                    {productHits.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className="w-full px-3 py-2 text-start text-sm hover:bg-muted"
                        onClick={() => {
                          setSelectedProduct(p);
                          setForm({ ...form, product_id: p.id });
                          setProductHits([]);
                        }}
                      >
                        {p.name} <span className="text-muted-foreground">— {p.price} ر.س</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="space-y-1.5">
              <Label>يبدأ في</Label>
              <Input
                type="datetime-local"
                dir="ltr"
                value={form.starts_at}
                onChange={(e) => setForm({ ...form, starts_at: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <Label>ينتهي في</Label>
              <Input
                type="datetime-local"
                dir="ltr"
                value={form.ends_at}
                onChange={(e) => setForm({ ...form, ends_at: e.target.value })}
              />
            </div>

            <div className="space-y-1.5 sm:col-span-2">
              <Label>الفروع (بدون اختيار = كل الفروع)</Label>
              <div className="flex flex-wrap gap-2">
                {(branchesQuery.data || []).map((b) => {
                  const on = form.branch_ids.includes(b.id);
                  return (
                    <Button
                      key={b.id}
                      type="button"
                      size="sm"
                      variant={on ? "default" : "outline"}
                      onClick={() =>
                        setForm({
                          ...form,
                          branch_ids: on
                            ? form.branch_ids.filter((x) => x !== b.id)
                            : [...form.branch_ids, b.id],
                        })
                      }
                    >
                      {b.name}
                    </Button>
                  );
                })}
              </div>
            </div>
          </div>

          <Button onClick={() => createOffer.mutate()} disabled={createOffer.isPending}>
            {createOffer.isPending ? (
              <Loader2 className="h-4 w-4 animate-spin ml-2" />
            ) : (
              <Plus className="h-4 w-4 ml-2" />
            )}
            إنشاء العرض
          </Button>
        </div>

        <Separator />

        <div className="space-y-3">
          <h2 className="font-heading font-bold">العروض الحالية</h2>
          {offersQuery.isLoading ? (
            <Skeleton className="h-24 w-full" />
          ) : (offersQuery.data || []).length === 0 ? (
            <p className="text-sm text-muted-foreground">لا توجد عروض كمية بعد.</p>
          ) : (
            <div className="space-y-2">
              {(offersQuery.data || []).map((offer) => (
                <div key={offer.id} className="rounded-xl border bg-card p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="font-semibold">{offer.title}</p>
                        <Badge variant="secondary">{offerBadgeLabel(offer)}</Badge>
                        <Badge variant="outline">{scopeLabel(offer)}</Badge>
                        {!offer.is_active && <Badge variant="destructive">موقوف</Badge>}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {offer.branch_ids?.length
                          ? `الفروع: ${offer.branch_ids.map((b) => branchNames[b] || b).join("، ")}`
                          : "كل الفروع"}
                        {offer.max_rewards_per_order
                          ? ` · حد أقصى ${offer.max_rewards_per_order} مجاناً للطلب`
                          : ""}
                      </p>
                      {(offer.starts_at || offer.ends_at) && (
                        <p className="text-xs text-muted-foreground" dir="ltr">
                          {toLocalInput(offer.starts_at) || "—"} → {toLocalInput(offer.ends_at) || "—"}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-3">
                      <Switch
                        checked={offer.is_active}
                        onCheckedChange={(v) => toggleOffer.mutate({ id: offer.id, is_active: v })}
                      />
                      <Button
                        size="icon"
                        variant="ghost"
                        className="text-destructive"
                        onClick={() => deleteOffer.mutate(offer.id)}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </AdminLayout>
  );
};

export default AdminQuantityOffersPage;
