// Focused live-DB test for out-of-stock alternatives (feature 4).
//   node scripts/_test-substitutions.mjs
// Places a real order via create_order_with_stock, runs the preparer → customer
// substitution flow, and rolls everything back so stock/orders stay untouched.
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

const actAs = async (userId) => {
  await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId]);
  await client.query(`select set_config('request.jwt.claims', $1, true)`, [
    JSON.stringify({ sub: userId, role: "authenticated" }),
  ]);
  await client.query(`select set_config('role', 'authenticated', true)`);
};
const asPostgres = () => client.query(`select set_config('role', 'postgres', true)`);
/** Expected failures run in a savepoint so the surrounding transaction survives. */
let savepointSeq = 0;
const expectFail = async (fn, re, label) => {
  const sp = `sp_${++savepointSeq}`;
  await client.query(`savepoint ${sp}`);
  try {
    await fn();
  } catch (e) {
    await client.query(`rollback to savepoint ${sp}`);
    assert(re.test(String(e.message)), `${label}: unexpected error ${e.message}`);
    return;
  }
  await client.query(`release savepoint ${sp}`);
  throw new Error(`ASSERT: ${label} should have failed`);
};

try {
  const seed = (
    await client.query(
      `select o.branch_id, o.delivery_lat, o.delivery_lng
         from public.orders o
        where o.delivery_lat is not null and o.delivery_lng is not null and o.branch_id is not null
        order by o.created_at desc limit 1`,
    )
  ).rows[0];
  assert(seed, "no geocoded order to copy coordinates from");

  // two stocked products in the same category so alternatives exist
  const pair = (
    await client.query(
      `with stocked as (
         select pb.legacy_product_id as pid, pb.product_id as canonical, pb.price,
                coalesce(pb.category_id, p.category_id) as category_id, p.name
           from public.product_branch pb
           join public.products p on p.id = pb.product_id
          where pb.branch_id = $1 and pb.is_active and p.is_active
            and pb.stock_quantity >= 12 and coalesce(pb.price,0) > 0
            and coalesce(p.units_per_pack,1) = 1
            and pb.legacy_product_id is not null
            and coalesce(pb.category_id, p.category_id) is not null
       )
       select a.pid as a_pid, a.price as a_price, a.name as a_name, a.category_id,
              b.pid as b_pid, b.price as b_price, b.name as b_name
         from stocked a
         join stocked b on b.category_id = a.category_id and b.pid <> a.pid
                        and b.price <= a.price * 1.3
        limit 1`,
      [seed.branch_id],
    )
  ).rows[0];
  assert(pair, "no two stocked products in the same category");
  results.push([`fixtures: ${pair.a_name} → ${pair.b_name}`, true]);

  const customerId = (
    await client.query(
      `select p.user_id from public.profiles p
        where coalesce(p.is_guest,false) = false
          and not exists (select 1 from public.user_roles r where r.user_id = p.user_id and r.role <> 'customer'::public.app_role)
        limit 1`,
    )
  ).rows[0]?.user_id;
  const preparerId = (
    await client.query(
      `select user_id from public.user_roles where role = 'order_preparer'::public.app_role limit 1`,
    )
  ).rows[0]?.user_id;
  assert(customerId, "no customer found");
  assert(preparerId, "no order_preparer user found");

  // ── alternatives RPC (no order needed) ───────────────────────────────────
  await client.query("begin");
  try {
    await actAs(customerId);
    const alts = await client.query(
      `select * from public.product_alternatives($1, $2, 6, 1)`,
      [pair.a_pid, seed.branch_id],
    );
    assert(alts.rows.length > 0, "no alternatives returned for a stocked product");
    assert(!alts.rows.some((r) => r.product_id === pair.a_pid), "alternatives include the product itself");
    assert(
      alts.rows.every((r) => Number(r.price) <= Number(pair.a_price) * 1.3 + 0.001),
      "alternatives include a much pricier product",
    );
    assert(alts.rows.every((r) => Number(r.stock_quantity) > 0), "alternatives include out-of-stock items");
    results.push([`checkout alternatives (${alts.rows.length} suggestions, same category/brand)`, true]);
  } finally {
    await client.query("rollback");
  }

  // ── full substitution flow on a real order (rolled back) ─────────────────
  await client.query("begin");
  try {
    await actAs(customerId);
    const qty = 2;
    const subtotal = Number((Number(pair.a_price) * qty).toFixed(2));
    const res = (
      await client.query(`select public.create_order_with_stock($1::jsonb, $2::jsonb) v`, [
        JSON.stringify({
          user_id: customerId,
          branch_id: seed.branch_id,
          customer_name: "اختبار البدائل",
          customer_phone: "0500000000",
          delivery_address: "عنوان اختبار",
          delivery_lat: seed.delivery_lat,
          delivery_lng: seed.delivery_lng,
          subtotal,
          discount_percent: 0,
          discount_amount: 0,
          delivery_fee: 10,
          total: Number((subtotal + 10).toFixed(2)),
          payment_method: "cash",
        }),
        JSON.stringify([
          {
            product_id: pair.a_pid,
            quantity: qty,
            product_name: pair.a_name,
            unit_price: Number(pair.a_price),
            total_price: subtotal,
          },
        ]),
      ])
    ).rows[0].v;
    assert(res.success, `order failed: ${JSON.stringify(res)}`);
    const orderId = res.order.id;
    const itemId = (
      await client.query(`select id from public.order_items where order_id=$1`, [orderId])
    ).rows[0].id;

    // default state
    const fresh = (
      await client.query(`select substitution_status from public.order_items where id=$1`, [itemId])
    ).rows[0];
    assert(fresh.substitution_status === "none", "new line should not be flagged");
    results.push(["new order lines start with substitution_status = none", true]);

    // customers cannot flag their own line as unavailable
    await expectFail(
      () => client.query(`select public.preparer_report_unavailable($1, null)`, [itemId]),
      /مسؤوليتك|غير مصرح/,
      "customer flagging a line unavailable",
    );

    // claim as the preparer, then flag the line
    await asPostgres();
    await client.query(
      `update public.orders set status='preparing'::public.order_status, preparer_id=$2 where id=$1`,
      [orderId, preparerId],
    );
    await actAs(preparerId);
    const flagged = (
      await client.query(`select public.preparer_report_unavailable($1, $2) v`, [
        itemId,
        "الرف فارغ",
      ])
    ).rows[0].v;
    assert(flagged.status === "pending_customer", "line not flagged");
    results.push(["preparer flags a line as unavailable", true]);

    // the preparer cannot tick a line that is waiting on the customer
    await expectFail(
      () => client.query(`select public.preparer_mark_item($1, null)`, [itemId]),
      /بانتظار اختيار العميل/,
      "preparing a line awaiting substitution",
    );
    results.push(["pending line blocks preparation until the customer answers", true]);

    // the customer is notified through the order chat
    await asPostgres();
    const chat = (
      await client.query(
        `select count(*) c from public.order_messages where order_id=$1 and message_type='stock_issue'`,
        [orderId],
      )
    ).rows[0].c;
    assert(Number(chat) === 1, "no chat notification for the customer");
    results.push(["customer notified in the order chat", true]);

    // alternatives for that line, then pick one
    await actAs(customerId);
    const lineAlts = await client.query(`select * from public.order_item_alternatives($1, 6)`, [itemId]);
    assert(lineAlts.rows.length > 0, "no alternatives for the pending line");
    assert(
      lineAlts.rows.every((r) => Number(r.stock_quantity) >= qty),
      "alternatives do not cover the ordered quantity",
    );

    await asPostgres();
    const stockBefore = (
      await client.query(
        `select (select stock_quantity from public.product_branch where branch_id=$1 and (legacy_product_id=$2 or product_id=$2) limit 1) a,
                (select stock_quantity from public.product_branch where branch_id=$1 and (legacy_product_id=$3 or product_id=$3) limit 1) b`,
        [seed.branch_id, pair.a_pid, pair.b_pid],
      )
    ).rows[0];

    await actAs(customerId);
    const swapped = (
      await client.query(`select public.customer_choose_substitute($1, $2) v`, [itemId, pair.b_pid])
    ).rows[0].v;
    assert(swapped.success, "substitution failed");
    assert(near(swapped.unit_price, pair.a_price), "customer was charged a different price");
    results.push(["substitute keeps the original line price", true]);

    await asPostgres();
    const after = (
      await client.query(
        `select oi.product_id, oi.product_name, oi.original_product_id, oi.original_product_name,
                oi.unit_price, oi.total_price, oi.substitution_status, oi.prepared_qty,
                o.total, o.subtotal
           from public.order_items oi join public.orders o on o.id = oi.order_id
          where oi.id=$1`,
        [itemId],
      )
    ).rows[0];
    assert(after.substitution_status === "substituted", "status not updated");
    assert(after.product_id === pair.b_pid, "line still points at the original product");
    assert(after.original_product_id === pair.a_pid, "original product not recorded");
    assert(near(after.total, subtotal + 10), "order total changed after the swap");
    assert(Number(after.prepared_qty) === 0, "prepared quantity not reset for the new product");
    results.push(["swap recorded with an audit trail and an unchanged total", true]);

    const stockAfter = (
      await client.query(
        `select (select stock_quantity from public.product_branch where branch_id=$1 and (legacy_product_id=$2 or product_id=$2) limit 1) a,
                (select stock_quantity from public.product_branch where branch_id=$1 and (legacy_product_id=$3 or product_id=$3) limit 1) b`,
        [seed.branch_id, pair.a_pid, pair.b_pid],
      )
    ).rows[0];
    assert(Number(stockAfter.a) === Number(stockBefore.a) + qty, "original stock not returned");
    assert(Number(stockAfter.b) === Number(stockBefore.b) - qty, "substitute stock not taken");
    results.push(["stock moves from the original product to the substitute", true]);

    // second decision on a settled line is rejected
    await actAs(customerId);
    await expectFail(
      () => client.query(`select public.customer_choose_substitute($1, $2)`, [itemId, pair.b_pid]),
      /لا يوجد طلب بديل/,
      "choosing a substitute twice",
    );
    results.push(["a settled line cannot be substituted again", true]);

    // the preparer can now tick the substituted line
    await actAs(preparerId);
    const marked = (await client.query(`select public.preparer_mark_item($1, $2) v`, [itemId, qty])).rows[0].v;
    assert(Number(marked.prepared_qty) === qty, "substituted line could not be prepared");
    results.push(["substituted line can be prepared normally", true]);
  } finally {
    await client.query("rollback");
  }

  // ── cancelling the line instead of swapping ──────────────────────────────
  await client.query("begin");
  try {
    await actAs(customerId);
    const qty = 2;
    const subtotal = Number((Number(pair.a_price) * qty).toFixed(2));
    const res = (
      await client.query(`select public.create_order_with_stock($1::jsonb, $2::jsonb) v`, [
        JSON.stringify({
          user_id: customerId,
          branch_id: seed.branch_id,
          customer_name: "اختبار إلغاء صنف",
          customer_phone: "0500000000",
          delivery_address: "عنوان اختبار",
          delivery_lat: seed.delivery_lat,
          delivery_lng: seed.delivery_lng,
          subtotal,
          discount_percent: 0,
          discount_amount: 0,
          delivery_fee: 10,
          total: Number((subtotal + 10).toFixed(2)),
          payment_method: "cash",
        }),
        JSON.stringify([
          {
            product_id: pair.a_pid,
            quantity: qty,
            product_name: pair.a_name,
            unit_price: Number(pair.a_price),
            total_price: subtotal,
          },
          {
            product_id: pair.b_pid,
            quantity: 1,
            product_name: pair.b_name,
            unit_price: Number(pair.b_price),
            total_price: Number(pair.b_price),
          },
        ]),
      ])
    ).rows[0].v;
    assert(res.success, `order failed: ${JSON.stringify(res)}`);
    const orderId = res.order.id;
    const orderTotal = Number(res.order.total);
    const itemId = (
      await client.query(`select id from public.order_items where order_id=$1 and product_id=$2`, [
        orderId,
        pair.a_pid,
      ])
    ).rows[0].id;

    await asPostgres();
    await client.query(
      `update public.orders set status='preparing'::public.order_status, preparer_id=$2 where id=$1`,
      [orderId, preparerId],
    );
    const stockBefore = Number(
      (
        await client.query(
          `select stock_quantity s from public.product_branch where branch_id=$1 and (legacy_product_id=$2 or product_id=$2) limit 1`,
          [seed.branch_id, pair.a_pid],
        )
      ).rows[0].s,
    );

    await actAs(preparerId);
    await client.query(`select public.preparer_report_unavailable($1, null)`, [itemId]);

    await actAs(customerId);
    const cancelled = (
      await client.query(`select public.customer_cancel_unavailable_item($1) v`, [itemId])
    ).rows[0].v;
    assert(cancelled.success, "cancel failed");
    assert(near(cancelled.removed_amount, subtotal), "wrong amount removed");
    assert(Number(cancelled.refund_due) === 0, "cash order should not owe a refund");

    await asPostgres();
    const order = (
      await client.query(`select total, subtotal, refund_due_amount from public.orders where id=$1`, [orderId])
    ).rows[0];
    assert(near(order.total, orderTotal - subtotal), `total not reduced: ${order.total}`);
    const stockAfter = Number(
      (
        await client.query(
          `select stock_quantity s from public.product_branch where branch_id=$1 and (legacy_product_id=$2 or product_id=$2) limit 1`,
          [seed.branch_id, pair.a_pid],
        )
      ).rows[0].s,
    );
    assert(stockAfter === stockBefore + qty, "cancelled line did not return its stock");
    results.push(["cancelled line leaves the bill and returns its stock", true]);

    // the remaining line still completes the order
    await actAs(preparerId);
    const otherId = (
      await client.query(`select id from public.order_items where order_id=$1 and product_id=$2`, [
        orderId,
        pair.b_pid,
      ])
    ).rows[0].id;
    const done = (await client.query(`select public.preparer_mark_item($1, 1) v`, [otherId])).rows[0].v;
    assert(done.all_done === true, "cancelled line still blocks completion");
    assert(done.order_status === "ready", "order did not move to ready");
    results.push(["cancelled line no longer blocks order completion", true]);

    // paid orders record the refund the store owes
    await asPostgres();
    const paidItem = (
      await client.query(
        `insert into public.order_items (order_id, product_id, product_name, quantity, unit_price, total_price, stock_units)
         values ($1, $2, $3, 1, $4, $4, 1) returning id`,
        [orderId, pair.b_pid, pair.b_name, Number(pair.b_price)],
      )
    ).rows[0].id;
    await client.query(
      `update public.orders set payment_status='paid'::public.payment_status, status='preparing'::public.order_status where id=$1`,
      [orderId],
    );
    await actAs(preparerId);
    await client.query(`select public.preparer_report_unavailable($1, null)`, [paidItem]);
    await actAs(customerId);
    const paidCancel = (
      await client.query(`select public.customer_cancel_unavailable_item($1) v`, [paidItem])
    ).rows[0].v;
    assert(near(paidCancel.refund_due, pair.b_price), "paid order did not record a refund due");
    await asPostgres();
    const refundRow = (
      await client.query(`select refund_due_amount from public.orders where id=$1`, [orderId])
    ).rows[0];
    assert(near(refundRow.refund_due_amount, pair.b_price), "refund_due_amount not stored");
    results.push(["paid order records the refund it owes for a dropped line", true]);
  } finally {
    await client.query("rollback");
  }
} finally {
  await client.end();
  console.log("\n--- results ---");
  for (const [name, ok] of results) console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  console.log(`${results.length} checks`);
}
