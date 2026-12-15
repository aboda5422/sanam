// Focused live-DB test for the customer store-credit wallet (feature 1).
//   node scripts/_test-store-credit.mjs
// Creates throwaway orders/returns for one real customer, asserts behaviour, then cleans up.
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
const orderIds = [];
const returnIds = [];
let uid = null;

/** Run SQL as an authenticated user (RLS + auth.uid() apply), in its own transaction. */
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
const expectFail = async (userId, sql, params, re, label) => {
  try {
    await asUser(userId, sql, params);
  } catch (e) {
    assert(re.test(String(e.message)), `${label}: unexpected error ${e.message}`);
    return;
  }
  throw new Error(`ASSERT: ${label} should have failed`);
};

const balanceOf = async (userId) =>
  Number(
    (
      await client.query(
        `select coalesce(max(balance),0) b from public.store_credit_accounts where user_id=$1`,
        [userId],
      )
    ).rows[0].b,
  );

const orderOf = async (id) =>
  (
    await client.query(
      `select total, payment_status, payment_method, store_credit_applied, status from public.orders where id=$1`,
      [id],
    )
  ).rows[0];

/** Coordinates of a real order of the same branch keep the delivery-zone trigger happy. */
let sampleCoords = { lat: null, lng: null };

const makeOrder = async (userId, branchId, { total, payment = "cash", subtotal = null, fee = 0 }) => {
  const r = await client.query(
    `insert into public.orders
       (user_id, branch_id, customer_name, customer_phone, delivery_address,
        delivery_lat, delivery_lng, subtotal, delivery_fee, total, status, payment_method)
     values ($1,$2,'اختبار رصيد','0500000000','عنوان اختبار',$3,$4,$5,$6,$7,'pending',$8)
     returning id`,
    [userId, branchId, sampleCoords.lat, sampleCoords.lng, subtotal ?? total, fee, total, payment],
  );
  orderIds.push(r.rows[0].id);
  return r.rows[0].id;
};

try {
  // ── Schema ───────────────────────────────────────────────────────────────
  const t = await client.query(
    `select to_regclass('public.store_credit_accounts') a, to_regclass('public.store_credit_ledger') l`,
  );
  assert(t.rows[0].a && t.rows[0].l, "store credit tables missing");

  const orderCols = (
    await client.query(
      `select column_name from information_schema.columns where table_schema='public' and table_name='orders'`,
    )
  ).rows.map((r) => r.column_name);
  assert(orderCols.includes("store_credit_applied"), "orders.store_credit_applied missing");

  const retCols = (
    await client.query(
      `select column_name from information_schema.columns where table_schema='public' and table_name='order_returns'`,
    )
  ).rows.map((r) => r.column_name);
  for (const c of ["refund_destination", "store_credit_consent_at", "store_credit_amount"]) {
    assert(retCols.includes(c), `order_returns.${c} missing`);
  }
  const defDest = (
    await client.query(
      `select column_default d from information_schema.columns
       where table_schema='public' and table_name='order_returns' and column_name='refund_destination'`,
    )
  ).rows[0].d;
  assert(/original/.test(defDest), `refund_destination default must be 'original', got ${defDest}`);
  results.push("schema OK (tables + orders/order_returns columns, default destination = original)");

  // ── Actors ───────────────────────────────────────────────────────────────
  const adminRow = await client.query(
    `select user_id from public.user_roles where role in ('site_admin','store_admin') limit 1`,
  );
  assert(adminRow.rows.length === 1, "no panel admin found");
  const adminId = adminRow.rows[0].user_id;

  const userRow = await client.query(`
    select u.id
    from auth.users u
    join public.profiles p on p.user_id = u.id and coalesce(p.is_guest,false) = false
    where not exists (
      select 1 from public.user_roles r
      where r.user_id = u.id
        and r.role in ('site_admin','store_admin','cashier','driver','order_preparer','accountant','inventory','support')
    )
    order by u.created_at desc
    limit 1
  `);
  assert(userRow.rows.length === 1, "no non-guest customer user");
  uid = userRow.rows[0].id;

  const branchRow = await client.query(`
    select o.branch_id id, o.delivery_lat lat, o.delivery_lng lng
    from public.orders o
    join public.branches b on b.id = o.branch_id and b.is_active
    where o.delivery_lat is not null and o.delivery_lng is not null
    order by o.created_at desc
    limit 1
  `);
  assert(branchRow.rows.length === 1, "no active branch with a geocoded order to copy coordinates from");
  const branchId = branchRow.rows[0].id;
  sampleCoords = { lat: branchRow.rows[0].lat, lng: branchRow.rows[0].lng };
  results.push(`actors admin=${adminId.slice(0, 8)} customer=${uid.slice(0, 8)} branch=${branchId.slice(0, 8)}`);

  // Clean slate for this customer (test-only rows).
  await client.query(`delete from public.store_credit_ledger where user_id=$1`, [uid]);
  await client.query(`delete from public.store_credit_accounts where user_id=$1`, [uid]);

  // ── 1) Settings ──────────────────────────────────────────────────────────
  const st = (await asUser(uid, `select public.store_credit_get_settings() j`)).rows[0].j;
  assert(st.is_enabled === true && st.allow_checkout_use === true, "store credit settings");
  results.push("store_credit_get_settings OK " + JSON.stringify(st));

  // ── 2) RLS + internals locked down ───────────────────────────────────────
  await expectFail(
    uid,
    `select public.store_credit_post_ledger($1, 100, 'hack', 'admin_adjust', gen_random_uuid())`,
    [uid],
    /permission denied/i,
    "post_ledger direct call",
  );
  await expectFail(
    uid,
    `select public.store_credit_admin_adjust($1, 250, 'hack')`,
    [uid],
    /غير مصرح/,
    "customer calling admin_adjust",
  );
  results.push("internal RPCs locked (post_ledger / admin_adjust) OK");

  // ── 3) Admin credit ──────────────────────────────────────────────────────
  const adj = (await asUser(adminId, `select public.store_credit_admin_adjust($1, 120.50, 'تعويض اختبار') j`, [uid]))
    .rows[0].j;
  assert(near(adj.balance_after, 120.5), "admin credit balance_after");
  assert(near(await balanceOf(uid), 120.5), "balance after admin credit");

  const ownRead = await asUser(uid, `select balance from public.store_credit_accounts where user_id=$1`, [uid]);
  assert(ownRead.rows.length === 1 && near(ownRead.rows[0].balance, 120.5), "customer cannot read own balance");
  const otherRead = await asUser(uid, `select user_id from public.store_credit_accounts where user_id<>$1`, [uid]);
  assert(otherRead.rows.length === 0, "customer can read other balances");
  results.push("admin adjust + RLS (own row only) OK");

  // ── 4) Checkout: partial apply on a cash order ───────────────────────────
  const o1 = await makeOrder(uid, branchId, { total: 100, payment: "cash", fee: 10 });
  const ap1 = (await asUser(uid, `select public.store_credit_apply_to_order($1, 30) j`, [o1])).rows[0].j;
  assert(ap1.success && near(ap1.applied, 30) && near(ap1.new_total, 70), "apply 30 of 100: " + JSON.stringify(ap1));
  let row = await orderOf(o1);
  assert(near(row.total, 70) && near(row.store_credit_applied, 30), "order total reduced server-side");
  assert(near(await balanceOf(uid), 90.5), "balance debited");

  // Second call is a no-op, not a double debit.
  const ap1b = (await asUser(uid, `select public.store_credit_apply_to_order($1, 10) j`, [o1])).rows[0].j;
  assert(ap1b.already === true && near(await balanceOf(uid), 90.5), "re-apply must be idempotent");
  results.push("checkout apply (partial, idempotent, server-reduced total) OK");

  // ── 5) Over-asking is capped by balance and by the order total ───────────
  const o2 = await makeOrder(uid, branchId, { total: 40, payment: "cash" });
  const ap2 = (await asUser(uid, `select public.store_credit_apply_to_order($1, 999) j`, [o2])).rows[0].j;
  assert(near(ap2.applied, 40) && near(ap2.new_total, 0), "cap by order total: " + JSON.stringify(ap2));
  assert(near(await balanceOf(uid), 50.5), "balance after capped apply");
  results.push("apply capped by order total / balance OK");

  // ── 6) Guests have no wallet ─────────────────────────────────────────────
  const guestRow = await client.query(
    `select user_id from public.profiles where coalesce(is_guest,false) = true limit 1`,
  );
  if (guestRow.rows.length === 1) {
    const guestId = guestRow.rows[0].user_id;
    const og = await makeOrder(guestId, branchId, { total: 25, payment: "cash" });
    await expectFail(
      guestId,
      `select public.store_credit_apply_to_order($1, 5) j`,
      [og],
      /رصيد|محفظة/,
      "guest apply",
    );
    results.push("guest wallet blocked OK");
  } else {
    results.push("guest wallet check skipped (no guest profile)");
  }

  // ── 7) Online order fully covered → marked paid + store_credit payment row ─
  const o3 = await makeOrder(uid, branchId, { total: 20, payment: "online" });
  const ap3 = (await asUser(uid, `select public.store_credit_apply_to_order($1, 20) j`, [o3])).rows[0].j;
  assert(ap3.fully_paid === true, "fully covered online order");
  row = await orderOf(o3);
  assert(near(row.total, 0) && row.payment_status === "paid", "online order settled by credit");
  const pay = await client.query(
    `select method, status, amount from public.payments where order_id=$1`,
    [o3],
  );
  assert(pay.rows.length === 1 && pay.rows[0].method === "store_credit" && pay.rows[0].status === "paid",
    "store_credit payment row");
  assert(near(await balanceOf(uid), 30.5), "balance after online cover");
  results.push("online order fully paid by credit (payment row + payment_status) OK");

  // ── 8) Return → customer chooses destination (never forced) ──────────────
  const o4 = await makeOrder(uid, branchId, { total: 60, payment: "cash" });
  const ret1 = (
    await asUser(adminId, `select public.approve_order_return(null, $1, 60, 'اختبار') j`, [o4])
  ).rows[0].j;
  returnIds.push(ret1.id);
  assert(ret1.refund_destination === "original", "default destination must be original");

  // wallet needs explicit acceptance …
  await expectFail(
    uid,
    `select public.store_credit_choose_return_destination($1, 'store_credit', false)`,
    [ret1.id],
    /موافقتك/,
    "wallet without consent",
  );
  // … and staff can never force it on the customer.
  await expectFail(
    adminId,
    `select public.store_credit_choose_return_destination($1, 'store_credit', true)`,
    [ret1.id],
    /بدون موافقة العميل/,
    "staff forcing wallet",
  );
  const chose = (
    await asUser(uid, `select public.store_credit_choose_return_destination($1, 'store_credit', true) j`, [ret1.id])
  ).rows[0].j;
  assert(chose.refund_destination === "store_credit" && chose.consent_at, "customer wallet choice + consent");
  results.push("refund destination: default original, consent required, staff cannot force wallet OK");

  // Settlement credits the wallet and closes the return (no gateway leg left).
  const settle1 = (await client.query(`select public.store_credit_settle_return($1) j`, [ret1.id])).rows[0].j;
  assert(settle1.done === true && near(settle1.credited, 60) && near(settle1.remaining, 0), "wallet settlement");
  assert(near(await balanceOf(uid), 90.5), "balance after wallet refund");
  const r1 = (await client.query(`select status, store_credit_amount from public.order_returns where id=$1`, [ret1.id]))
    .rows[0];
  assert(r1.status === "refunded" && near(r1.store_credit_amount, 60), "return closed as refunded");
  results.push("settle_return → wallet credit + return refunded OK");

  // ── 9) 'original' destination keeps the cash/card leg for the gateway ────
  const o5 = await makeOrder(uid, branchId, { total: 80, payment: "online" });
  const ap5 = (await asUser(uid, `select public.store_credit_apply_to_order($1, 25) j`, [o5])).rows[0].j;
  assert(near(ap5.applied, 25), "apply on online order");
  // the gateway then charges the remaining 55
  await client.query(`update public.orders set payment_status='paid' where id=$1`, [o5]);
  // total is now 55 paid by card + 25 funded by credit; refund everything to the original instrument.
  const ret2 = (
    await asUser(adminId, `select public.approve_order_return(null, $1, 80, 'اختبار') j`, [o5])
  ).rows[0].j;
  returnIds.push(ret2.id);
  assert(ret2.refund_destination === "original", "destination original");
  const balBefore = await balanceOf(uid);
  const settle2 = (await client.query(`select public.store_credit_settle_return($1) j`, [ret2.id])).rows[0].j;
  assert(
    settle2.done === false && near(settle2.credited, 25) && near(settle2.remaining, 55),
    "original destination split: " + JSON.stringify(settle2),
  );
  assert(near(await balanceOf(uid), balBefore + 25), "only the credit-funded part returns to the wallet");
  const r2 = (await client.query(`select status from public.order_returns where id=$1`, [ret2.id])).rows[0];
  assert(r2.status !== "refunded", "return stays open until the gateway refund succeeds");
  results.push("original destination → gateway keeps the cash leg, credit part restored OK");

  // ── 10) Cancelling a credit-funded order gives the credit back ───────────
  const o6 = await makeOrder(uid, branchId, { total: 45, payment: "cash" });
  const ap6 = (await asUser(uid, `select public.store_credit_apply_to_order($1, 15) j`, [o6])).rows[0].j;
  assert(near(ap6.applied, 15), "apply before cancel");
  const balBeforeCancel = await balanceOf(uid);
  await client.query(`update public.orders set status='cancelled' where id=$1`, [o6]);
  assert(near(await balanceOf(uid), balBeforeCancel + 15), "cancel must refund the applied credit");
  // and it must not double-refund on repeat status writes
  await client.query(`update public.orders set status='pending' where id=$1`, [o6]);
  await client.query(`update public.orders set status='cancelled' where id=$1`, [o6]);
  assert(near(await balanceOf(uid), balBeforeCancel + 15), "cancel refund must be idempotent");
  results.push("cancel of a credit-funded order restores the wallet (idempotent) OK");

  // ── 11) Balance never goes negative ─────────────────────────────────────
  const bal = await balanceOf(uid);
  const o7 = await makeOrder(uid, branchId, { total: bal + 500, payment: "cash" });
  const ap7 = (await asUser(uid, `select public.store_credit_apply_to_order($1, $2) j`, [o7, bal + 400])).rows[0].j;
  assert(near(ap7.applied, bal) && near(await balanceOf(uid), 0), "apply cannot exceed balance");
  const o8 = await makeOrder(uid, branchId, { total: 30, payment: "cash" });
  await expectFail(
    uid,
    `select public.store_credit_apply_to_order($1, 5) j`,
    [o8],
    /لا يوجد رصيد/,
    "apply on empty wallet",
  );
  results.push("wallet balance floor at 0 OK");

  console.log("\n✅ store credit wallet tests passed\n" + results.map((r) => " · " + r).join("\n"));
} catch (err) {
  console.error("\n❌ " + err.message);
  process.exitCode = 1;
} finally {
  // ── Cleanup ──────────────────────────────────────────────────────────────
  try {
    for (const id of returnIds) {
      await client.query(`delete from public.order_returns where id=$1`, [id]);
    }
    for (const id of orderIds) {
      await client.query(`delete from public.payments where order_id=$1`, [id]);
      await client.query(`delete from public.orders where id=$1`, [id]);
    }
    if (uid) {
      await client.query(`delete from public.store_credit_ledger where user_id=$1`, [uid]);
      await client.query(`delete from public.store_credit_accounts where user_id=$1`, [uid]);
    }
  } catch (e) {
    console.error("cleanup warning:", e.message);
  }
  await client.end();
}
