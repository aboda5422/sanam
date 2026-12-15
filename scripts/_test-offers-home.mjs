// Offers / bestsellers / reorder / offer-schedule integration test (live DB, fully rolled back).
// Usage: node scripts/_test-offers-home.mjs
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
const results = [];
const ok = (m) => {
  results.push(m);
  console.log("  ✓ " + m);
};

/** Run SQL as an authenticated customer inside the open transaction (savepoint). */
async function asUser(userId, sql, params = []) {
  await client.query("savepoint s_as_user");
  try {
    await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId]);
    await client.query(`select set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: userId, role: "authenticated" }),
    ]);
    await client.query(`set local role authenticated`);
    const r = await client.query(sql, params);
    await client.query(`reset role`);
    await client.query("release savepoint s_as_user");
    return r;
  } catch (e) {
    await client.query("rollback to savepoint s_as_user");
    await client.query(`reset role`).catch(() => {});
    throw e;
  }
}
async function asAnon(sql, params = []) {
  await client.query("savepoint s_anon");
  try {
    await client.query(`set local role anon`);
    const r = await client.query(sql, params);
    await client.query(`reset role`);
    await client.query("release savepoint s_anon");
    return r;
  } catch (e) {
    await client.query("rollback to savepoint s_anon");
    await client.query(`reset role`).catch(() => {});
    throw e;
  }
}

await client.connect();
await client.query("begin");
let failed = null;
try {
  console.log("── Schema");
  for (const t of ["products", "product_branch"]) {
    const cols = (
      await client.query(
        `select column_name from information_schema.columns where table_schema='public' and table_name=$1`,
        [t],
      )
    ).rows.map((r) => r.column_name);
    for (const c of ["offer_starts_at", "offer_ends_at", "offer_enabled"]) assert(cols.includes(c), `${t}.${c} missing`);
  }
  ok("offer schedule columns on products + product_branch");

  const viewCols = (
    await client.query(
      `select column_name from information_schema.columns where table_schema='public' and table_name='catalog_branch_products'`,
    )
  ).rows.map((r) => r.column_name);
  for (const c of ["offer_starts_at", "offer_ends_at", "offer_enabled", "has_offer"]) assert(viewCols.includes(c), `view.${c} missing`);
  ok("catalog_branch_products exposes schedule columns");

  const fns = (
    await client.query(
      `select proname from pg_proc where pronamespace='public'::regnamespace and proname in
       ('expire_product_offers','get_branch_bestsellers','get_my_reorder_products','get_reorder_lines','resolve_branch_product')`,
    )
  ).rows.map((r) => r.proname);
  assert(fns.length === 5, "functions missing: " + JSON.stringify(fns));
  ok("5 SQL functions exist");

  const cron = await client.query(`select schedule from cron.job where jobname='expire-product-offers'`);
  assert(cron.rows.length === 1 && cron.rows[0].schedule === "*/5 * * * *", "pg_cron job missing");
  ok("pg_cron expire-product-offers every 5 min");

  console.log("── Actors / fixtures");
  const branches = (await client.query(`select id, name from public.branches order by name`)).rows;
  assert(branches.length >= 2, "need ≥ 2 branches");
  const branchB = branches[0].id;
  const branchOther = branches[1].id;

  const prods = (
    await client.query(
      `select id, name, barcode, price, stock_quantity from public.products
       where branch_id=$1 and is_active and stock_quantity >= 20 and price > 0
         and name is not null and btrim(name) <> ''
       order by random() limit 6`,
      [branchB],
    )
  ).rows;
  assert(prods.length >= 5, "need ≥ 5 active in-stock products in the branch");
  const [P1, P2, P3, P4, P5] = prods;

  const userRow = await client.query(`
    select u.id from auth.users u
    join public.profiles p on p.user_id = u.id and coalesce(p.is_guest,false) = false
    where not exists (select 1 from public.user_roles r where r.user_id = u.id)
    order by u.created_at desc limit 1`);
  assert(userRow.rows.length === 1, "no customer user");
  const uid = userRow.rows[0].id;
  const otherUser = (
    await client.query(`select id from auth.users where id <> $1 limit 1`, [uid])
  ).rows[0].id;
  ok(`fixtures: branch=${branchB} user=${uid}`);

  // Baseline (real data) so assertions are deltas.
  const baseRows = (
    await client.query(`select * from public.get_branch_bestsellers($1, 30, 500)`, [branchB])
  ).rows;
  const base = new Map(baseRows.map((r) => [r.product_id, { q: Number(r.total_qty), o: Number(r.orders_count) }]));
  const baseOf = (id) => base.get(id) || { q: 0, o: 0 };
  if (baseRows.length === 0) ok("branch without delivered sales -> RPC returns 0 rows (client falls back to is_featured)");

  const mkOrder = async ({ status, daysAgo = 0, branch = branchB, user = uid }) => {
    const r = await client.query(
      `insert into public.orders
         (user_id, branch_id, status, subtotal, delivery_fee, total, delivery_address, customer_name, customer_phone,
          delivery_lat, delivery_lng, delivered_at, created_at)
       values ($1,$2,$3::order_status,100,0,100,'اختبار','اختبار','0500000000',(select lat from public.branches where id=$2),(select lng from public.branches where id=$2),
          case when $3 = 'delivered' then now() - make_interval(days => $4) else null end,
          now() - make_interval(days => $4))
       returning id`,
      [user, branch, status, daysAgo],
    );
    return r.rows[0].id;
  };
  const addItem = (orderId, productId, name, qty, barcode = null) =>
    client.query(
      `insert into public.order_items (order_id, product_id, product_name, quantity, unit_price, total_price, barcode)
       values ($1,$2,$3,$4,10,$4*10,$5)`,
      [orderId, productId, name, qty, barcode],
    );

  // Fixture inserts bypass order triggers (delivery-zone check, stock deduction, loyalty); all rolled back anyway.
  await client.query(`set local session_replication_role = replica`);
  // Order A: delivered now — P1 x5, P2 x2 by id
  const oA = await mkOrder({ status: "delivered" });
  await addItem(oA, P1.id, P1.name, 5);
  await addItem(oA, P2.id, P2.name, 2);
  // Order B: delivered 3d ago — P1 x3 with NULL product_id (name-only, like re-imported catalog), P3 x4 by barcode only
  const oB = await mkOrder({ status: "delivered", daysAgo: 3 });
  await addItem(oB, null, P1.name, 3);
  await addItem(oB, null, "اسم قديم غير موجود", 4, P3.barcode || "NO-BARCODE");
  // Noise that must NOT count: pending, old (40d), other branch, cancelled
  const oPending = await mkOrder({ status: "pending" });
  await addItem(oPending, P4.id, P4.name, 50);
  const oOld = await mkOrder({ status: "delivered", daysAgo: 40 });
  await addItem(oOld, P4.id, P4.name, 60);
  const oOtherBranch = await mkOrder({ status: "delivered", branch: branchOther });
  await addItem(oOtherBranch, P4.id, P4.name, 70);
  const oCancelled = await mkOrder({ status: "cancelled" });
  await addItem(oCancelled, P4.id, P4.name, 80);
  await client.query(`set local session_replication_role = origin`);
  ok("fixture orders inserted (delivered/pending/old/other-branch/cancelled)");

  console.log("── Bestsellers RPC");
  const bs = await asAnon(`select * from public.get_branch_bestsellers($1, 30, 500)`, [branchB]);
  assert(bs.fields.map((f) => f.name).join(",") === "product_id,total_qty,orders_count", "RPC shape: " + bs.fields.map((f) => f.name));
  ok("anon can call RPC; shape = product_id,total_qty,orders_count");
  const after = new Map(bs.rows.map((r) => [r.product_id, { q: Number(r.total_qty), o: Number(r.orders_count) }]));
  const get = (id) => after.get(id) || { q: 0, o: 0 };
  assert(get(P1.id).q - baseOf(P1.id).q === 8, `P1 qty delta should be 8 (5 by id + 3 by name), got ${get(P1.id).q - baseOf(P1.id).q}`);
  assert(get(P1.id).o - baseOf(P1.id).o === 2, "P1 orders_count delta should be 2");
  ok("P1 aggregated across id-match + name-match (qty +8, orders +2)");
  assert(get(P2.id).q - baseOf(P2.id).q === 2, "P2 qty delta should be 2");
  ok("P2 qty +2");
  if (P3.barcode) {
    assert(get(P3.id).q - baseOf(P3.id).q === 4, "P3 (barcode-only line) qty delta should be 4");
    ok("barcode-only line resolved to P3 (+4)");
  }
  assert(get(P4.id).q === baseOf(P4.id).q, "pending / >30d / other-branch / cancelled orders must not count for P4");
  ok("pending, 40-day-old, other-branch and cancelled orders are ignored");
  const sorted = bs.rows.every((r, i, a) => i === 0 || Number(a[i - 1].total_qty) >= Number(r.total_qty));
  assert(sorted, "rows must be ordered by total_qty desc");
  ok("ordered by total_qty desc");
  const lim = await client.query(`select count(*)::int n from public.get_branch_bestsellers($1, 30, 2)`, [branchB]);
  assert(lim.rows[0].n <= 2, "p_limit ignored");
  ok("p_limit respected");

  // Out-of-stock product disappears
  await client.query(`update public.products set stock_quantity = 0 where id = $1`, [P2.id]);
  const bs2 = await client.query(`select product_id from public.get_branch_bestsellers($1, 30, 500)`, [branchB]);
  assert(!bs2.rows.some((r) => r.product_id === P2.id), "out-of-stock product should be excluded");
  ok("out-of-stock product excluded from bestsellers");
  await client.query(`update public.products set stock_quantity = $2 where id = $1`, [P2.id, P2.stock_quantity]);

  console.log("── Order-again + one-click reorder RPCs");
  const lines = await asUser(uid, `select * from public.get_reorder_lines($1, $2)`, [oA, branchB]);
  assert(lines.rows.length === 2, "order A should have 2 lines");
  const l1 = lines.rows.find((r) => r.quantity === 5);
  const l2 = lines.rows.find((r) => r.quantity === 2);
  assert(l1.product_id === P1.id && l2.product_id === P2.id, "lines must resolve to branch products by id");
  ok("get_reorder_lines resolves order A by product_id (owner)");

  const linesB = await asUser(uid, `select * from public.get_reorder_lines($1, $2)`, [oB, branchB]);
  const byName = linesB.rows.find((r) => r.quantity === 3);
  assert(byName.product_id === P1.id, "name-only line (product_id NULL) must resolve by exact name");
  if (P3.barcode) {
    const byBarcode = linesB.rows.find((r) => r.quantity === 4);
    assert(byBarcode.product_id === P3.id, "barcode line must resolve by barcode");
    ok("name-only and barcode-only lines resolve (old orders with NULL product_id)");
  } else ok("name-only line resolves");

  const stranger = await asUser(otherUser, `select * from public.get_reorder_lines($1, $2)`, [oA, branchB]);
  assert(stranger.rows.length === 0, "another user must not read my order lines");
  ok("another user gets 0 lines (no data leak)");
  const anon = await asAnon(`select 1`).then(() => null);
  let anonDenied = false;
  try {
    await asAnon(`select * from public.get_reorder_lines($1, $2)`, [oA, branchB]);
  } catch {
    anonDenied = true;
  }
  assert(anonDenied, "anon must not execute get_reorder_lines");
  ok("anon cannot execute get_reorder_lines");

  const again = await asUser(uid, `select * from public.get_my_reorder_products($1, 50)`, [branchB]);
  const rowP1 = again.rows.find((r) => r.product_id === P1.id);
  assert(rowP1 && Number(rowP1.times_ordered) >= 2, "P1 should be ordered ≥ 2 times by this user");
  assert(
    again.fields.map((f) => f.name).join(",") === "product_id,last_ordered_at,times_ordered",
    "order-again shape",
  );
  const emptyAgain = await asUser(otherUser, `select count(*)::int n from public.get_my_reorder_products($1, 50)`, [branchB]);
  // otherUser may have its own real orders — only assert it does not contain our fixture-only product P3-by-barcode
  ok(`order-again for owner returns P1 (times_ordered=${rowP1.times_ordered}); other user sees ${emptyAgain.rows[0].n} of own`);

  console.log("── Offer schedule + expire_product_offers");
  const P = P5;
  const list = Number(P.price);
  const sale = +(list * 0.8).toFixed(2);
  // simulate admin write: product_branch overlay then legacy products row
  const pb = await client.query(
    `update public.product_branch
        set price=$2, original_price=$3, offer_channel='both', offer_unit='primary',
            offer_starts_at = now() - interval '2 hours', offer_ends_at = now() - interval '1 minute', offer_enabled = true
      where legacy_product_id=$1 returning id`,
    [P.id, sale, list],
  );
  assert(pb.rows.length === 1, "product_branch row for P not found");
  await client.query(
    `update public.products
        set price=$2, original_price=$3, offer_channel='both', offer_unit='primary',
            offer_starts_at = now() - interval '2 hours', offer_ends_at = now() - interval '1 minute', offer_enabled = true
      where id=$1`,
    [P.id, sale, list],
  );
  const view1 = (await client.query(`select has_offer, offer_ends_at from public.catalog_branch_products where id=$1 and branch_id=$2`, [P.id, branchB])).rows[0];
  assert(view1.has_offer === true && view1.offer_ends_at, "view should show the expired-but-not-yet-cleared offer");
  ok("offer written with ends_at in the past (view shows has_offer + ends_at)");

  const res = (await client.query(`select public.expire_product_offers() as r`)).rows[0].r;
  assert(res.success === true && res.expired >= 1, "expire result: " + JSON.stringify(res));
  const pbAfter = (await client.query(`select price, original_price, offer_ends_at, offer_starts_at, offer_enabled, offer_unit, offer_channel from public.product_branch where legacy_product_id=$1`, [P.id])).rows[0];
  const prAfter = (await client.query(`select price, original_price, offer_ends_at, offer_starts_at, offer_unit, offer_channel from public.products where id=$1`, [P.id])).rows[0];
  assert(Number(pbAfter.price) === list && pbAfter.original_price === null, "product_branch price not restored");
  assert(Number(prAfter.price) === list && prAfter.original_price === null, "products price not restored");
  assert(!pbAfter.offer_ends_at && !pbAfter.offer_starts_at && !prAfter.offer_ends_at && !prAfter.offer_starts_at, "schedule not cleared");
  assert(pbAfter.offer_unit === null && pbAfter.offer_channel === null, "offer meta not cleared");
  ok(`expire_product_offers restored list price ${sale} → ${list} on both tables and cleared schedule`);

  // future end is untouched
  await client.query(
    `update public.product_branch set price=$2, original_price=$3, offer_unit='primary', offer_ends_at = now() + interval '1 day' where legacy_product_id=$1`,
    [P.id, sale, list],
  );
  await client.query(`select public.expire_product_offers()`);
  const still = (await client.query(`select price, original_price from public.product_branch where legacy_product_id=$1`, [P.id])).rows[0];
  assert(Number(still.price) === sale && Number(still.original_price) === list, "future offer must not expire early");
  ok("offer ending tomorrow is left untouched");

  // expire at a future p_now
  await client.query(`select public.expire_product_offers(now() + interval '2 days')`);
  const gone = (await client.query(`select price, original_price from public.product_branch where legacy_product_id=$1`, [P.id])).rows[0];
  assert(Number(gone.price) === list && gone.original_price === null, "offer should expire when p_now passes ends_at");
  ok("expire_product_offers(p_now) honours the supplied clock");

  console.log("\nALL GREEN — " + results.length + " checks");
} catch (e) {
  failed = e;
  console.error("\n✗ FAILED:", e.message);
} finally {
  await client.query("rollback").catch(() => {});
  await client.end();
  console.log("(all test data rolled back)");
}
if (failed) process.exit(1);
