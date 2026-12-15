// Focused live-DB test for the quantity offer engine (feature 3: buy X get Y).
//   node scripts/_test-quantity-offers.mjs
// Creates a throwaway rule, checks the preview math, then places one real order through
// create_order_with_stock inside a rolled-back transaction to prove server-side enforcement.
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
const near = (a, b, eps = 0.011) => Math.abs(Number(a) - Number(b)) < eps;

await client.connect();
const results = [];

const asUser = async (userId, sql, params = []) => {
  await client.query("begin");
  try {
    await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId]);
    await client.query(`select set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: userId, role: "authenticated" }),
    ]);
    await client.query(`select set_config('role', 'authenticated', true)`);
    const r = await client.query(sql, params);
    await client.query("commit");
    return r;
  } catch (e) {
    await client.query("rollback");
    throw e;
  }
};

let offerId = null;
let catOfferId = null;

try {
  // ── a real branch + product we can sell at least 7 units of ───────────────
  const seed = (
    await client.query(
      `select o.branch_id, o.delivery_lat, o.delivery_lng, o.user_id
         from public.orders o
        where o.delivery_lat is not null and o.delivery_lng is not null
          and o.branch_id is not null
        order by o.created_at desc
        limit 1`,
    )
  ).rows[0];
  assert(seed, "no geocoded order to copy delivery coordinates from");

  const prod = (
    await client.query(
      `select pb.legacy_product_id as product_id, pb.product_id as canonical_id,
              pb.price, coalesce(pb.category_id, p.category_id) as category_id, p.name
         from public.product_branch pb
         join public.products p on p.id = pb.product_id
        where pb.branch_id = $1 and pb.is_active and pb.stock_quantity >= 10
          and coalesce(pb.price,0) > 0
          and coalesce(p.units_per_pack,1) = 1
          and pb.legacy_product_id is not null
          and coalesce(pb.category_id, p.category_id) is not null
        order by pb.stock_quantity desc
        limit 1`,
      [seed.branch_id],
    )
  ).rows[0];
  assert(prod, "no stocked product in that branch");
  const price = Number(prod.price);
  results.push([`fixtures resolved (${prod.name} @ ${price} ر.س)`, true]);

  const adminId = (
    await client.query(
      `select user_id from public.user_roles where role='site_admin'::public.app_role limit 1`,
    )
  ).rows[0]?.user_id;
  const customerId = (
    await client.query(
      `select p.user_id from public.profiles p
        where coalesce(p.is_guest,false) = false
          and not exists (select 1 from public.user_roles r where r.user_id = p.user_id and r.role <> 'customer'::public.app_role)
        limit 1`,
    )
  ).rows[0]?.user_id;
  assert(adminId && customerId, "actors missing");

  // ── 1) panel creates a buy-2-get-1 rule, customers cannot ────────────────
  offerId = (
    await asUser(
      adminId,
      `insert into public.quantity_offers (title, buy_quantity, get_quantity, reward_percent, scope_kind, product_id, branch_ids, is_active, created_by)
       values ('اختبار: اشترِ 2 واحصل على 1', 2, 1, 100, 'product', $1, array[$2::uuid], true, $3)
       returning id`,
      [prod.product_id, seed.branch_id, adminId],
    )
  ).rows[0].id;
  results.push(["panel creates a quantity offer", true]);

  let blocked = false;
  try {
    await asUser(
      customerId,
      `insert into public.quantity_offers (title, buy_quantity, get_quantity, scope_kind, product_id)
       values ('hack', 1, 1, 'product', $1)`,
      [prod.product_id],
    );
  } catch (e) {
    blocked = /row-level security|permission denied/i.test(String(e.message));
  }
  assert(blocked, "customer managed to create an offer");
  results.push(["customers cannot create offers", true]);

  // ── 2) preview math ──────────────────────────────────────────────────────
  const preview = async (qty) => {
    const items = JSON.stringify([{ product_id: prod.product_id, quantity: qty }]);
    const r = await asUser(customerId, `select public.quantity_offer_preview($1, $2::jsonb) v`, [
      seed.branch_id,
      items,
    ]);
    return r.rows[0].v;
  };

  assert(Number((await preview(2)).discount) === 0, "2 units should not trigger buy-2-get-1");
  const three = await preview(3);
  assert(near(three.discount, price), `3 units should discount one unit, got ${three.discount}`);
  assert(Number(three.lines[0].free_quantity) === 1, "free_quantity should be 1");
  assert(three.lines[0].offer_id === offerId, "line should reference the rule");
  const seven = await preview(7);
  assert(near(seven.discount, price * 2), `7 units → 2 free, got ${seven.discount}`);
  results.push(["buy 2 get 1 math (2/3/7 units)", true]);

  // ── 3) per-order reward cap ──────────────────────────────────────────────
  await client.query(`update public.quantity_offers set max_rewards_per_order = 1 where id=$1`, [offerId]);
  assert(near((await preview(7)).discount, price), "reward cap ignored");
  await client.query(`update public.quantity_offers set max_rewards_per_order = null where id=$1`, [offerId]);
  results.push(["max rewards per order respected", true]);

  // ── 4) percentage reward instead of free ─────────────────────────────────
  await client.query(`update public.quantity_offers set reward_percent = 50 where id=$1`, [offerId]);
  assert(near((await preview(3)).discount, price * 0.5), "50% reward math wrong");
  await client.query(`update public.quantity_offers set reward_percent = 100 where id=$1`, [offerId]);
  results.push(["percent reward math", true]);

  // ── 5) branch + schedule scoping ─────────────────────────────────────────
  const otherBranch = (
    await client.query(`select id from public.branches where id <> $1 limit 1`, [seed.branch_id])
  ).rows[0]?.id;
  if (otherBranch) {
    await client.query(`update public.quantity_offers set branch_ids = array[$2::uuid] where id=$1`, [
      offerId,
      otherBranch,
    ]);
    assert(Number((await preview(3)).discount) === 0, "offer leaked into another branch");
    await client.query(`update public.quantity_offers set branch_ids = array[$2::uuid] where id=$1`, [
      offerId,
      seed.branch_id,
    ]);
    results.push(["branch scope respected", true]);
  }

  await client.query(
    `update public.quantity_offers set ends_at = now() - interval '1 hour' where id=$1`,
    [offerId],
  );
  assert(Number((await preview(3)).discount) === 0, "expired offer still applied");
  await client.query(
    `update public.quantity_offers set starts_at = now() + interval '1 day', ends_at = null where id=$1`,
    [offerId],
  );
  assert(Number((await preview(3)).discount) === 0, "future offer already applied");
  await client.query(`update public.quantity_offers set starts_at = null, is_active = false where id=$1`, [
    offerId,
  ]);
  assert(Number((await preview(3)).discount) === 0, "inactive offer still applied");
  results.push(["schedule + is_active respected", true]);

  // ── 6) category scope ────────────────────────────────────────────────────
  catOfferId = (
    await asUser(
      adminId,
      `insert into public.quantity_offers (title, buy_quantity, get_quantity, scope_kind, category_id, is_active, created_by)
       values ('اختبار قسم: اشترِ 3 واحصل على 1', 3, 1, 'category', $1, true, $2)
       returning id`,
      [prod.category_id, adminId],
    )
  ).rows[0].id;
  assert(Number((await preview(3)).discount) === 0, "buy-3-get-1 fired too early");
  const four = await preview(4);
  assert(near(four.discount, price), `category offer should discount one unit, got ${four.discount}`);
  assert(four.lines[0].offer_id === catOfferId, "category rule not selected");
  results.push(["category scope + buy 3 get 1", true]);

  // ── 7) server enforcement in create_order_with_stock (rolled back) ────────
  await client.query(`update public.quantity_offers set is_active = true, max_rewards_per_order = null where id=$1`, [
    offerId,
  ]);

  await client.query("begin");
  try {
    await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [customerId]);
    await client.query(`select set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: customerId, role: "authenticated" }),
    ]);
    await client.query(`select set_config('role', 'authenticated', true)`);

    const subtotal = Number((price * 3).toFixed(2));
    const order = {
      user_id: customerId,
      branch_id: seed.branch_id,
      customer_name: "اختبار عروض الكمية",
      customer_phone: "0500000000",
      delivery_address: "عنوان اختبار",
      delivery_lat: seed.delivery_lat,
      delivery_lng: seed.delivery_lng,
      subtotal,
      discount_percent: 0,
      discount_amount: 0,
      delivery_fee: 10,
      // the client lies: it ignores the offer and asks to pay full price
      total: Number((subtotal + 10).toFixed(2)),
      payment_method: "cash",
    };
    const items = [
      {
        product_id: prod.product_id,
        quantity: 3,
        product_name: prod.name,
        unit_price: price,
        total_price: subtotal,
      },
    ];

    const res = (
      await client.query(`select public.create_order_with_stock($1::jsonb, $2::jsonb) v`, [
        JSON.stringify(order),
        JSON.stringify(items),
      ])
    ).rows[0].v;
    assert(res.success === true, `order failed: ${JSON.stringify(res)}`);

    const expectedTotal = Number((subtotal - price + 10).toFixed(2));
    assert(
      near(res.pricing.offer_discount, price),
      `server offer discount wrong: ${res.pricing.offer_discount}`,
    );
    assert(near(res.order.total, expectedTotal), `server total wrong: ${res.order.total} != ${expectedTotal}`);
    assert(near(res.order.offer_discount_amount, price), "offer_discount_amount not stored on the order");
    results.push(["server recomputes the total and ignores the client's", true]);

    const itemRow = (
      await client.query(
        `select offer_free_quantity, offer_discount, quantity_offer_id
           from public.order_items where order_id = $1`,
        [res.order.id],
      )
    ).rows[0];
    assert(Number(itemRow.offer_free_quantity) === 1, "free quantity not stored on the line");
    assert(near(itemRow.offer_discount, price), "line discount not stored");
    assert(itemRow.quantity_offer_id === offerId, "line rule reference missing");
    results.push(["order line records the free units + rule", true]);
  } finally {
    await client.query("rollback");
  }

  // ── 8) no rule → no discount, legacy behaviour untouched ─────────────────
  await client.query(`update public.quantity_offers set is_active = false where id = any($1::uuid[])`, [
    [offerId, catOfferId],
  ]);
  assert(Number((await preview(9)).discount) === 0, "discount applied without any active rule");
  results.push(["no active rule → no discount", true]);
} finally {
  if (offerId) await client.query(`delete from public.quantity_offers where id=$1`, [offerId]);
  if (catOfferId) await client.query(`delete from public.quantity_offers where id=$1`, [catOfferId]);
  await client.end();
  console.log("\n--- results ---");
  for (const [name, ok] of results) console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  console.log(`${results.length} checks`);
}
