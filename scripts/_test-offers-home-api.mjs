// PostgREST smoke test with the PUBLIC anon key — same selects / RPC calls the storefront makes.
// Usage: node scripts/_test-offers-home-api.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const env = Object.fromEntries(
  fs
    .readFileSync(path.join(root, ".env"), "utf8")
    .split(/\r?\n/)
    .filter((l) => l.includes("=") && !l.startsWith("#"))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim().replace(/^['"]|['"]$/g, "")]),
);
const sb = createClient(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_PUBLISHABLE_KEY);

const hooks = fs.readFileSync(path.join(root, "src/hooks/useProducts.ts"), "utf8");
const grab = (re) => hooks.match(re)?.[1];
const sched = grab(/OFFER_SCHEDULE_COLUMNS =\s*"([^"]+)"/);
const listCols = grab(/PRODUCT_LIST_SELECT = `([^`]+)`/).replace("${OFFER_SCHEDULE_COLUMNS}", sched);

let n = 0;
const ok = (m) => console.log("  ✓ " + m, (n++, ""));
function assert(c, m) {
  if (!c) throw new Error("ASSERT: " + m);
}

const { data: branches, error: bErr } = await sb.from("branches").select("id,name").eq("is_active", true);
assert(!bErr && branches.length >= 1, "branches: " + bErr?.message);
const branchId = branches[0].id;

// 1) storefront list select (incl. schedule + alt columns)
const { data: list, error: lErr } = await sb
  .from("products")
  .select(listCols)
  .eq("is_active", true)
  .eq("branch_id", branchId)
  .gt("stock_quantity", 0)
  .limit(3);
assert(!lErr, "PRODUCT_LIST_SELECT rejected: " + lErr?.message);
assert(list.length > 0 && "offer_ends_at" in list[0] && "alt_price" in list[0], "columns missing in payload");
ok("PRODUCT_LIST_SELECT accepted by PostgREST (schedule + alt-unit columns present)");

// 2) offers query used by today/weekend rails
const { error: oErr } = await sb
  .from("products")
  .select(listCols)
  .eq("is_active", true)
  .eq("branch_id", branchId)
  .gt("stock_quantity", 0)
  .not("original_price", "is", null)
  .order("sort_order")
  .limit(300);
assert(!oErr, "offers query: " + oErr?.message);
ok("offers query (original_price not null) OK");

// 3) label query + new arrivals + under price
const q3 = await sb.from("products").select(listCols).eq("branch_id", branchId).not("extra_label", "is", null).order("sort_order").limit(300);
assert(!q3.error, "label query: " + q3.error?.message);
const q4 = await sb.from("products").select(listCols).eq("branch_id", branchId).gt("stock_quantity", 0).order("created_at", { ascending: false }).limit(12);
assert(!q4.error && q4.data.length > 0, "new arrivals: " + q4.error?.message);
const q5 = await sb.from("products").select(listCols).eq("branch_id", branchId).gt("stock_quantity", 0).gt("price", 0).lte("price", 10).order("sort_order").limit(12);
assert(!q5.error, "under price: " + q5.error?.message);
ok(`label / new-arrivals (${q4.data.length}) / under-10 (${q5.data.length}) queries OK`);

// 4) bestsellers RPC for every branch, as anon
for (const b of branches) {
  const { data, error } = await sb.rpc("get_branch_bestsellers", { p_branch_id: b.id, p_days: 30, p_limit: 12 });
  assert(!error, `bestsellers rpc ${b.name}: ${error?.message}`);
  assert(Array.isArray(data), "rpc must return array");
  if (data[0]) assert(["product_id", "total_qty", "orders_count"].every((k) => k in data[0]), "rpc row shape");
  ok(`get_branch_bestsellers(${b.name}) → ${data.length} rows (anon)`);
}

// 5) private RPCs blocked for anon
const r1 = await sb.rpc("get_reorder_lines", { p_order_id: "00000000-0000-0000-0000-000000000000", p_branch_id: branchId });
assert(r1.error, "anon get_reorder_lines must be denied");
const r2 = await sb.rpc("get_my_reorder_products", { p_branch_id: branchId, p_limit: 5 });
assert(r2.error, "anon get_my_reorder_products must be denied");
const r3 = await sb.rpc("expire_product_offers");
assert(r3.error, "anon expire_product_offers must be denied");
ok("anon denied: get_reorder_lines / get_my_reorder_products / expire_product_offers");

// 6) catalog view used by cart remap exposes schedule
const v = await sb.from("catalog_branch_products").select("id, offer_starts_at, offer_ends_at, offer_enabled").eq("branch_id", branchId).limit(1);
assert(!v.error, "view select: " + v.error?.message);
ok("catalog_branch_products schedule columns selectable");

console.log(`\nALL GREEN — ${n} API checks`);
