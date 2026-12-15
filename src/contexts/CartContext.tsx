import React, { createContext, useContext, useState, useCallback, useEffect, useRef } from "react";
import type { Product } from "@/data/store-data";
import { supabase } from "@/integrations/supabase/client";
import { getSessionId } from "@/hooks/usePageTracking";
import { useBranch } from "@/contexts/BranchContext";
import { remapCartItemsToBranch, refreshCartPricesForBranch, summarizeCartRemapNotices } from "@/lib/remap-cart";
import { STORAGE_KEYS } from "@/lib/brand";
import { trackCommerceEvent } from "@/lib/analytics";
import { toast } from "sonner";

function clampQtyToStock(product: Product, quantity: number): number {
  const stock = product.stockQuantity;
  if (typeof stock !== "number" || !Number.isFinite(stock)) return Math.max(0, quantity);
  return Math.max(0, Math.min(quantity, Math.floor(stock)));
}

export interface CartItem {
  product: Product;
  quantity: number;
}

interface StoredCart {
  branchId: string | null;
  items: CartItem[];
}

interface CartContextType {
  items: CartItem[];
  addItem: (product: Product, quantity?: number) => void;
  removeItem: (productId: string) => void;
  updateQuantity: (productId: string, quantity: number) => void;
  clearCart: () => void;
  markCheckoutReached: () => void;
  markConverted: () => void;
  totalItems: number;
  uniqueItems: number;
  totalPrice: number;
}

const CartContext = createContext<CartContextType | undefined>(undefined);

function isValidCartItem(value: unknown): value is CartItem {
  if (!value || typeof value !== "object") return false;
  const item = value as CartItem;
  const p = item.product;
  return (
    typeof item.quantity === "number" &&
    item.quantity > 0 &&
    !!p &&
    typeof p === "object" &&
    typeof p.id === "string" &&
    typeof p.name === "string" &&
    typeof p.price === "number"
  );
}

function loadStoredCart(): StoredCart | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.cart);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredCart;
    if (!parsed || !Array.isArray(parsed.items)) return null;
    return {
      branchId: typeof parsed.branchId === "string" ? parsed.branchId : null,
      items: parsed.items.filter(isValidCartItem),
    };
  } catch {
    return null;
  }
}

function saveStoredCart(branchId: string | null, items: CartItem[]) {
  try {
    if (items.length === 0) {
      localStorage.removeItem(STORAGE_KEYS.cart);
      return;
    }
    const payload: StoredCart = { branchId, items };
    localStorage.setItem(STORAGE_KEYS.cart, JSON.stringify(payload));
  } catch {
    // quota / private mode — ignore
  }
}

export const CartProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const initial = useRef<StoredCart | null | undefined>(undefined);
  if (initial.current === undefined) {
    initial.current = loadStoredCart();
  }

  const [items, setItems] = useState<CartItem[]>(() => initial.current?.items ?? []);
  const syncTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { selectedBranch } = useBranch();
  const branchIdRef = useRef<string | null>(initial.current?.branchId ?? null);
  const itemsRef = useRef<CartItem[]>(items);
  const skipPersistOnce = useRef(true);
  itemsRef.current = items;

  // Persist across navigation / refresh / logout / app reopen (until clearCart on order).
  useEffect(() => {
    if (skipPersistOnce.current) {
      skipPersistOnce.current = false;
      return;
    }
    const branchId = selectedBranch?.id ?? branchIdRef.current;
    saveStoredCart(branchId, items);
  }, [items, selectedBranch?.id]);

  // Transfer cart to the new branch (match by catalog); warn on missing / price / stock changes.
  useEffect(() => {
    const prev = branchIdRef.current;
    const next = selectedBranch?.id || null;
    if (!next) {
      branchIdRef.current = next;
      return;
    }
    if (!prev || prev === next) {
      branchIdRef.current = next;
      return;
    }

    branchIdRef.current = next;
    const snapshot = itemsRef.current;
    if (snapshot.length === 0) {
      saveStoredCart(next, []);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const result = await remapCartItemsToBranch(snapshot, next);
        if (cancelled) return;
        setItems(result.items);
        saveStoredCart(next, result.items);
        const lines = summarizeCartRemapNotices(result.notices);
        if (lines.length) {
          toast.warning("تنبيه بعد تغيير الفرع", {
            description: lines.join(" · "),
            duration: 9000,
          });
        } else if (result.items.length > 0) {
          toast.success("تم نقل سلة مشترياتك إلى الفرع الجديد");
        }
      } catch (e: any) {
        if (cancelled) return;
        console.error("[cart-remap]", e);
        setItems([]);
        saveStoredCart(next, []);
        toast.error("تعذر نقل السلة إلى الفرع الجديد؛ تم تفريغها");
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [selectedBranch?.id]);

  // Keep cart prices/stock in sync with live catalog while staying on the same branch.
  useEffect(() => {
    const branchId = selectedBranch?.id;
    if (!branchId) return;
    if (itemsRef.current.length === 0) return;

    let cancelled = false;
    const run = async () => {
      try {
        const result = await refreshCartPricesForBranch(itemsRef.current, branchId);
        if (cancelled) return;
        const changed =
          result.notices.priceChanged.length > 0 ||
          result.notices.qtyReduced.length > 0 ||
          result.notices.unavailable.length > 0 ||
          result.items.length !== itemsRef.current.length;
        if (!changed) {
          // Still refresh product snapshots (price/stock) even if notices empty but prices equal
          const priceDrift = result.items.some((n, idx) => {
            const old = itemsRef.current[idx];
            return !old || old.product.id !== n.product.id || Math.abs(old.product.price - n.product.price) > 0.009;
          });
          if (!priceDrift && result.items.length === itemsRef.current.length) return;
        }
        setItems(result.items);
        const lines = summarizeCartRemapNotices(result.notices);
        if (lines.length) {
          toast.message("تم تحديث السلة", { description: lines.join(" · "), duration: 7000 });
        }
      } catch (e) {
        console.warn("[cart-price-refresh]", e);
      }
    };

    void run();
    const onFocus = () => void run();
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
    };
  }, [selectedBranch?.id]);

  const addItem = useCallback((product: Product, quantity = 1) => {
    trackCommerceEvent("add_to_cart", {
      value: product.price * Math.max(1, quantity),
      contentIds: [product.id],
      contentName: product.name,
      quantity: Math.max(1, quantity),
    });
    setItems((prev) => {
      const existing = prev.find((i) => i.product.id === product.id);
      if (existing) {
        const nextQty = clampQtyToStock(product.stockQuantity != null ? product : existing.product, existing.quantity + quantity);
        if (nextQty <= 0) return prev.filter((i) => i.product.id !== product.id);
        if (nextQty === existing.quantity) {
          toast.message("تجاوزت الكمية المتوفرة في المخزون");
          return prev;
        }
        return prev.map((i) =>
          i.product.id === product.id
            ? { ...i, product: { ...i.product, ...product, stockQuantity: product.stockQuantity ?? i.product.stockQuantity }, quantity: nextQty }
            : i
        );
      }
      const qty = clampQtyToStock(product, quantity);
      if (qty <= 0) {
        toast.message("المنتج غير متوفر في المخزون حالياً");
        return prev;
      }
      if (qty < quantity) toast.message("تم ضبط الكمية حسب المتوفر في المخزون");
      return [...prev, { product, quantity: qty }];
    });
  }, []);

  const removeItem = useCallback((productId: string) => {
    setItems((prev) => prev.filter((i) => i.product.id !== productId));
  }, []);

  const updateQuantity = useCallback((productId: string, quantity: number) => {
    if (quantity <= 0) {
      setItems((prev) => prev.filter((i) => i.product.id !== productId));
    } else {
      setItems((prev) =>
        prev.map((i) => {
          if (i.product.id !== productId) return i;
          const capped = clampQtyToStock(i.product, quantity);
          if (capped < quantity) toast.message("الكمية المتاحة في المخزون أقل من المطلوب");
          return { ...i, quantity: capped };
        }).filter((i) => i.quantity > 0)
      );
    }
  }, []);

  const clearCart = useCallback(() => {
    setItems([]);
    saveStoredCart(branchIdRef.current, []);
  }, []);

  const totalItems = items.reduce((sum, i) => sum + i.quantity, 0);
  const uniqueItems = items.length;
  const totalPrice = items.reduce((sum, i) => sum + i.product.price * i.quantity, 0);

  // Sync cart to abandoned_carts for analytics (debounced)
  useEffect(() => {
    if (items.length === 0) return;
    if (syncTimer.current) clearTimeout(syncTimer.current);
    syncTimer.current = setTimeout(async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        const sessionId = getSessionId();
        const payload = {
          session_id: sessionId,
          user_id: session?.user?.id || null,
          items: items.map((i) => ({ id: i.product.id, name: i.product.name, qty: i.quantity, price: i.product.price })),
          total: totalPrice,
          items_count: totalItems,
          branch_id: selectedBranch?.id || null,
        };
        await supabase.from("abandoned_carts").upsert(payload, { onConflict: "session_id" });
      } catch {
        // silent
      }
    }, 1500);
    return () => {
      if (syncTimer.current) clearTimeout(syncTimer.current);
    };
  }, [items, totalItems, totalPrice, selectedBranch?.id]);

  const markCheckoutReached = useCallback(async () => {
    try {
      await supabase
        .from("abandoned_carts")
        .update({ reached_checkout: true })
        .eq("session_id", getSessionId());
    } catch {
      // silent
    }
  }, []);

  const markConverted = useCallback(async () => {
    try {
      await supabase
        .from("abandoned_carts")
        .update({ converted: true, reached_checkout: true })
        .eq("session_id", getSessionId());
    } catch {
      // silent
    }
  }, []);

  return (
    <CartContext.Provider value={{ items, addItem, removeItem, updateQuantity, clearCart, markCheckoutReached, markConverted, totalItems, uniqueItems, totalPrice }}>
      {children}
    </CartContext.Provider>
  );
};

export const useCart = () => {
  const context = useContext(CartContext);
  if (!context) throw new Error("useCart must be used within CartProvider");
  return context;
};
