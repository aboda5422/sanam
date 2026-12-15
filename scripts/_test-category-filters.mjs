// Focused live-DB test for the storefront category filters (feature 5).
//   node scripts/_test-category-filters.mjs
// Verifies category_filter_facets against the real catalog and replays every
// filter the UI can build as a direct query on catalog_branch_products.
// Read-only apart from one rolled-back transaction that seeds a brand/offer row.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const line = fs
  .readFileSync(path.join(root, ".env"), "utf8")
  .split(/\r?\n/)
  .find((l) => l.startsWith("SUPABASE_DB_PASSWORD="));
const password = line.slice("SUPABASE_DB_PASSWORD=".length).trim().replace(/^['"]|['"]$/g, "");

const client = new pg.Client({
  host: "db.ykxovwuecndbapocalqn.supabase.co",
  port: 5432,
  user: "postgres",
  password,
  database: "postgres",
  ssl: { rejectUnauthorized: false },
});

function assert(cond, msg) {
  if (!cond) throw new Error("ASSERT: " + msg);
}
const ok = (msg) => results.push("PASS " + msg);

await client.connect();
const results = [];

try {
  // ---- pick the busiest branch + category so the facets have something to say
  const pick = await client.query(`
    select pb.branch_id, p.category_id, count(*)::int as n
      from product_branch pb
      join products p on p.id = coalesce(pb.legacy_product_id, pb.product_id)
     where pb.is_active and pb.stock_quantity > 0 and p.category_id is not null
     group by 1, 2
     order by n desc
     limit 1
  `);
  const { branch_id: branchId, category_id: categoryId, n: expectedRows } = pick.rows[0];
  assert(expectedRows > 20, "busiest category should have products");
  ok(`picked branch/category with ${expectedRows} in-stock rows`);

  // ---- 1. facets RPC shape
  const facetsRes = await client.query(
    `select public.category_filter_facets($1::uuid, $2::uuid, true) as f`,
    [branchId, categoryId],
  );
  const facets = facetsRes.rows[0].f;
  for (const key of [
    "brands",
    "units",
    "min_price",
    "max_price",
    "offers_count",
    "in_stock_count",
    "total",
  ]) {
    assert(key in facets, `facets should expose ${key}`);
  }
  assert(Array.isArray(facets.brands) && Array.isArray(facets.units), "brands/units are arrays");
  ok("category_filter_facets returns the full shape");

  // ---- 2. facet totals agree with the view
  const viewCount = await client.query(
    `select count(*)::int as n, min(price)::numeric as mn, max(price)::numeric as mx
       from catalog_branch_products
      where is_active and branch_id = $1 and category_id = $2 and stock_quantity > 0`,
    [branchId, categoryId],
  );
  const v = viewCount.rows[0];
  assert(Number(facets.total) === v.n, `facet total ${facets.total} == view ${v.n}`);
  assert(Number(facets.in_stock_count) === v.n, "in_stock_count matches");
  assert(Number(facets.min_price) === Number(v.mn), "min_price matches");
  assert(Number(facets.max_price) === Number(v.mx), "max_price matches");
  ok(`facet totals match the view (${v.n} rows, ${v.mn}–${v.mx} SAR)`);

  // ---- 3. unit facet counts are real
  if (facets.units.length) {
    const unit = facets.units[0];
    const unitCount = await client.query(
      `select count(*)::int as n from catalog_branch_products
        where is_active and branch_id = $1 and category_id = $2 and stock_quantity > 0 and unit = $3`,
      [branchId, categoryId, unit.name],
    );
    assert(
      unitCount.rows[0].n === Number(unit.count),
      `unit "${unit.name}" count ${unit.count} == ${unitCount.rows[0].n}`,
    );
    ok(`unit facet "${unit.name}" counts ${unit.count} products`);
  }

  // ---- 4. price range filter narrows the set the way the UI expects
  const mid = Math.round((Number(v.mn) + Number(v.mx)) / 2);
  const ranged = await client.query(
    `select count(*)::int as n from catalog_branch_products
      where is_active and branch_id = $1 and category_id = $2 and stock_quantity > 0
        and price >= $3 and price <= $4`,
    [branchId, categoryId, v.mn, mid],
  );
  assert(ranged.rows[0].n > 0, "price range should keep some rows");
  assert(ranged.rows[0].n <= v.n, "price range should not add rows");
  ok(`price <= ${mid} keeps ${ranged.rows[0].n}/${v.n} products`);

  // ---- 5. in-stock opt-out widens the set (or at least never shrinks it)
  const withOos = await client.query(
    `select count(*)::int as n from catalog_branch_products
      where is_active and branch_id = $1 and category_id = $2`,
    [branchId, categoryId],
  );
  assert(withOos.rows[0].n >= v.n, "dropping the stock filter cannot lose rows");
  ok(`including out-of-stock shows ${withOos.rows[0].n} vs ${v.n}`);

  const facetsAll = await client.query(
    `select public.category_filter_facets($1::uuid, $2::uuid, false) as f`,
    [branchId, categoryId],
  );
  assert(
    Number(facetsAll.rows[0].f.total) === withOos.rows[0].n,
    "p_in_stock_only=false facet total matches",
  );
  ok("facets honour p_in_stock_only = false");

  // ---- 6. id stays the storefront id (cart/product page compatibility)
  const idCheck = await client.query(
    `select count(*)::int as n from catalog_branch_products c
       join products p on p.id = c.id
      where c.is_active and c.branch_id = $1 and c.category_id = $2 and c.stock_quantity > 0`,
    [branchId, categoryId],
  );
  assert(idCheck.rows[0].n === v.n, "every view id resolves to a products row");
  ok("view ids map 1:1 onto products.id");

  // ---- 7. brand + offer filters, proven on seeded data inside a rollback
  await client.query("begin");
  try {
    const target = await client.query(
      `select id, price from catalog_branch_products
        where is_active and branch_id = $1 and category_id = $2 and stock_quantity > 0
        order by price desc limit 1`,
      [branchId, categoryId],
    );
    const productId = target.rows[0].id;
    const price = Number(target.rows[0].price);
    await client.query(`set session_replication_role = replica`);
    await client.query(`update products set brand = $2 where id = $1`, [productId, "اختبار-علامة"]);
    await client.query(
      `update product_branch set original_price = $2
        where coalesce(legacy_product_id, product_id) = $1 and branch_id = $3`,
      [productId, price + 5, branchId],
    );
    await client.query(`set session_replication_role = origin`);

    const brandFacets = await client.query(
      `select public.category_filter_facets($1::uuid, $2::uuid, true) as f`,
      [branchId, categoryId],
    );
    const seeded = brandFacets.rows[0].f;
    const brandNames = seeded.brands.map((b) => b.name);
    assert(brandNames.includes("اختبار-علامة"), "seeded brand appears in the facets");
    assert(Number(seeded.offers_count) >= 1, "seeded discount counts as an offer");
    ok("brand + offer facets pick up newly merchandised rows");

    const brandFiltered = await client.query(
      `select id, has_offer from catalog_branch_products
        where is_active and branch_id = $1 and category_id = $2 and stock_quantity > 0
          and brand = any($3::text[])`,
      [branchId, categoryId, ["اختبار-علامة"]],
    );
    assert(brandFiltered.rows.length === 1, "brand filter returns exactly the seeded product");
    assert(brandFiltered.rows[0].id === productId, "brand filter returns the right product");
    assert(brandFiltered.rows[0].has_offer === true, "seeded row is flagged as on offer");
    ok("brand filter and has_offer behave like the UI query");

    const offerFiltered = await client.query(
      `select count(*)::int as n from catalog_branch_products
        where is_active and branch_id = $1 and category_id = $2 and stock_quantity > 0
          and has_offer = true`,
      [branchId, categoryId],
    );
    assert(offerFiltered.rows[0].n === Number(seeded.offers_count), "offers_count matches the filter");
    ok(`offers-only filter returns ${offerFiltered.rows[0].n} products`);
  } finally {
    await client.query("rollback");
  }

  const afterRollback = await client.query(
    `select count(*)::int as n from catalog_branch_products
      where is_active and branch_id = $1 and category_id = $2 and brand = 'اختبار-علامة'`,
    [branchId, categoryId],
  );
  assert(afterRollback.rows[0].n === 0, "seeded brand was rolled back");
  ok("test data cleaned up (rolled back)");

  // ---- 8. anon can read the facets (storefront runs unauthenticated)
  await client.query(`select set_config('role', 'anon', true)`);
  const anonFacets = await client.query(
    `select public.category_filter_facets($1::uuid, $2::uuid, true) as f`,
    [branchId, categoryId],
  );
  assert(Number(anonFacets.rows[0].f.total) === v.n, "anon sees the same facet total");
  ok("anon role can call category_filter_facets");
  await client.query(`select set_config('role', 'postgres', true)`);

  // ---- 9. the supporting index exists so filtered pages stay fast
  const idx = await client.query(
    `select indexname from pg_indexes
      where schemaname = 'public' and indexname = 'idx_product_branch_branch_category_price'`,
  );
  assert(idx.rows.length === 1, "price/category index should exist");
  ok("idx_product_branch_branch_category_price is in place");

  console.log(results.join("\n"));
  console.log(`\nALL OK — ${results.length} checks passed`);
} catch (err) {
  console.log(results.join("\n"));
  console.error("\nFAILED: " + err.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
