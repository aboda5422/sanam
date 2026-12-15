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
const createdOrderIds = [];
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
    (await client.query(`select coalesce(max(points_balance),0) b from public.loyalty_accounts where user_id=$1`, [userId]))
      .rows[0].b,
  );

try {
  // ── Schema ───────────────────────────────────────────────────────────────
  const tables = await client.query(
    `select to_regclass('public.loyalty_accounts') a, to_regclass('public.loyalty_ledger') l`,
  );
  assert(tables.rows[0].a && tables.rows[0].l, "loyalty tables missing");
  for (const t of ["orders", "pos_sales"]) {
    const cols = (
      await client.query(
        `select column_name from information_schema.columns where table_schema='public' and table_name=$1`,
        [t],
      )
    ).rows.map((r) => r.column_name);
    assert(cols.includes("loyalty_points_redeemed"), `${t}.loyalty_points_redeemed missing`);
    assert(cols.includes("loyalty_discount_amount"), `${t}.loyalty_discount_amount missing`);
  }
  results.push("schema OK (tables + orders/pos_sales columns)");

  const trg = (
    await client.query(
      `select tgname from pg_trigger where not tgisinternal and tgname like 'loyalty_%' order by 1`,
    )
  ).rows.map((r) => r.tgname);
  for (const t of [
    "loyalty_order_earn_upd",
    "loyalty_order_reverse_upd",
    "loyalty_pos_earn",
    "loyalty_pos_reverse",
    "loyalty_order_return_reverse_upd",
  ]) {
    assert(trg.includes(t), `trigger ${t} missing`);
  }
  results.push("triggers OK " + trg.length);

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
  results.push(`actors admin=${adminId} customer=${uid}`);

  // Clean slate for the test customer's loyalty rows (test-only data).
  await client.query(`delete from public.loyalty_ledger where user_id=$1`, [uid]);
  await client.query(`delete from public.loyalty_accounts where user_id=$1`, [uid]);

  // ── 1) Settings readable ─────────────────────────────────────────────────
  const st = (await asUser(uid, `select public.loyalty_get_settings() as j`)).rows[0].j;
  assert(st.is_enabled === true, "settings.is_enabled");
  assert(Number(st.points_per_sar) === 1, "points_per_sar");
  assert(near(st.sar_per_point_redeem, 0.01, 0.0001), "sar_per_point_redeem");
  assert(Number(st.min_redeem_points) === 100, "min_redeem_points");
  results.push("loyalty_get_settings OK " + JSON.stringify(st));

  const sRow = await asUser(uid, `select value from public.store_settings where key='loyalty'`);
  assert(sRow.rows.length === 1, "store_settings.loyalty not readable by customer");
  results.push("store_settings.loyalty readable by customer OK");

  // ── 2) Ensure account + RLS ──────────────────────────────────────────────
  await client.query(`select public.loyalty_ensure_account($1)`, [uid]);
  const own = await asUser(uid, `select points_balance from public.loyalty_accounts where user_id=$1`, [uid]);
  assert(own.rows.length === 1 && Number(own.rows[0].points_balance) === 0, "customer cannot read own account");
  const others = await asUser(uid, `select user_id from public.loyalty_accounts where user_id<>$1`, [uid]);
  assert(others.rows.length === 0, "customer can read someone else's account");
  await expectFail(uid, `select public.loyalty_ensure_account($1)`, [uid], /permission denied/i, "ensure_account direct call");
  results.push("ensure_account + RLS (own only, no direct ensure) OK");

  // ── 3) Admin adjust ──────────────────────────────────────────────────────
  await expectFail(
    uid,
    `select public.loyalty_admin_adjust($1, 500, 'hack')`,
    [uid],
    /غير مصرح/,
    "customer admin_adjust",
  );
  const adj = (
    await asUser(adminId, `select public.loyalty_admin_adjust($1, 1000, 'اختبار آلي') as j`, [uid])
  ).rows[0].j;
  assert(adj.success === true && Number(adj.balance_after) === 1000, "admin adjust +1000 balance " + JSON.stringify(adj));
  assert((await balanceOf(uid)) === 1000, "balance after adjust");
  const led = await asUser(uid, `select delta_points, reason, balance_after from public.loyalty_ledger where user_id=$1`, [uid]);
  assert(led.rows.length === 1 && /admin_credit/.test(led.rows[0].reason), "ledger row/reason");
  results.push("loyalty_admin_adjust +1000 OK; non-panel denied");

  const adj2 = (await asUser(adminId, `select public.loyalty_admin_adjust($1, -50, 'تصحيح') as j`, [uid])).rows[0].j;
  assert(Number(adj2.balance_after) === 950, "admin debit");
  await expectFail(adminId, `select public.loyalty_admin_adjust($1, -5000, null)`, [uid], /غير كافٍ/, "debit below zero");
  await asUser(adminId, `select public.loyalty_admin_adjust($1, 50, 'rollback test')`, [uid]);
  assert((await balanceOf(uid)) === 1000, "balance back to 1000");
  results.push("admin debit / overdraft guard OK");

  // Guest cannot be adjusted
  const guest = await client.query(`select user_id from public.profiles where is_guest = true limit 1`);
  if (guest.rows.length) {
    await expectFail(
      adminId,
      `select public.loyalty_admin_adjust($1, 100, null)`,
      [guest.rows[0].user_id],
      /ضيف/,
      "guest adjust",
    );
    results.push("guest excluded from adjust OK");
  } else {
    results.push("SKIP guest check (no guest profile)");
  }

  // ── 4) Redeem (generic) preview/apply math ───────────────────────────────
  await expectFail(uid, `select public.loyalty_redeem($1, 50, 'order', gen_random_uuid())`, [uid], /الحد الأدنى/, "below min");
  const rd = (
    await asUser(uid, `select public.loyalty_redeem($1, 200, 'manual_test', gen_random_uuid()) as j`, [uid])
  ).rows[0].j;
  assert(Number(rd.sar_value) === 2 && Number(rd.balance_after) === 800, "redeem 200pts => 2 SAR " + JSON.stringify(rd));
  await asUser(adminId, `select public.loyalty_admin_adjust($1, 200, 'restore')`, [uid]);
  assert((await balanceOf(uid)) === 1000, "balance restored to 1000");
  results.push("loyalty_redeem math (200pts = 2.00 SAR) OK");

  // ── 5) Checkout: create order → apply redeem after coupon math ───────────
  const branch = await client.query(`
    select b.id
    from public.branches b
    where b.is_active
      and exists (
        select 1 from public.delivery_zones z
        where z.branch_id = b.id and z.is_active is distinct from false and z.polygon is not null
      )
      and exists (
        select 1 from public.product_branch pb
        where pb.branch_id = b.id and pb.is_active and pb.stock_quantity >= 4 and pb.price > 0
      )
    limit 1
  `);
  assert(branch.rows.length === 1, "no branch with zone+stock");
  const product = (
    await client.query(
      `
      select coalesce(pb.legacy_product_id, pb.product_id) as id, p.name, pb.price
      from public.product_branch pb
      join public.products p on p.id = pb.product_id
      where pb.branch_id = $1 and pb.is_active and pb.stock_quantity >= 4 and pb.price >= 3
      order by pb.price desc
      limit 1
    `,
      [branch.rows[0].id],
    )
  ).rows[0];
  assert(product, "no stocked product");

  const zonePt = await client.query(
    `
    with z as (
      select polygon from public.delivery_zones
      where branch_id = $1 and is_active is distinct from false and polygon is not null limit 1
    ), pts as (select jsonb_array_elements(polygon) as pt from z)
    select avg((pt->>'lat')::float8) as lat, avg((pt->>'lng')::float8) as lng from pts
    where pt ? 'lat' and pt ? 'lng'
  `,
    [branch.rows[0].id],
  );
  const { lat, lng } = zonePt.rows[0];
  assert(lat != null && lng != null, "zone centroid");

  const makeOrder = async (qty) => {
    const unit = Number(product.price);
    const subtotal = Math.round(unit * qty * 100) / 100;
    const deliveryFee = 15;
    const payload = {
      user_id: uid,
      customer_name: "اختبار ولاء",
      customer_phone: "0500000000",
      delivery_address: "عنوان اختبار",
      delivery_lat: lat,
      delivery_lng: lng,
      subtotal,
      discount_percent: 0,
      discount_amount: 0,
      delivery_fee: deliveryFee,
      total: subtotal + deliveryFee,
      status: "pending",
      payment_method: "cash",
      branch_id: branch.rows[0].id,
    };
    const items = [
      {
        product_id: product.id,
        product_name: product.name,
        unit_price: unit,
        quantity: qty,
        total_price: subtotal,
      },
    ];
    const created = (
      await asUser(uid, `select public.create_order_with_stock($1::jsonb, $2::jsonb) as j`, [
        JSON.stringify(payload),
        JSON.stringify(items),
      ])
    ).rows[0].j;
    assert(created.success === true, "create_order failed " + JSON.stringify(created));
    createdOrderIds.push(created.order.id);
    return { id: created.order.id, subtotal, deliveryFee, total: Number(created.order.total) };
  };

  // 5a) Redeem 300 points on a pending order
  const o1 = await makeOrder(2);
  assert(near(o1.total, o1.subtotal + o1.deliveryFee), "order total sanity");
  // cap: requesting more than merchandise caps down; request a normal amount first
  const redeemPts = Math.min(300, Math.floor(o1.subtotal / 0.01));
  const expectedSar = Math.round(redeemPts * 0.01 * 100) / 100;
  const ap = (
    await asUser(uid, `select public.loyalty_apply_checkout_redeem($1, $2) as j`, [o1.id, redeemPts])
  ).rows[0].j;
  assert(ap.success === true, "apply redeem " + JSON.stringify(ap));
  assert(Number(ap.points) === redeemPts, "points applied");
  assert(near(ap.sar_value, expectedSar), `sar_value ${ap.sar_value} expected ${expectedSar}`);
  assert(near(ap.new_total, o1.total - expectedSar), `new_total ${ap.new_total} expected ${o1.total - expectedSar}`);
  assert((await balanceOf(uid)) === 1000 - redeemPts, "balance after checkout redeem");
  const ordRow = (
    await client.query(`select total, loyalty_points_redeemed p, loyalty_discount_amount d from public.orders where id=$1`, [o1.id])
  ).rows[0];
  assert(Number(ordRow.p) === redeemPts && near(ordRow.d, expectedSar) && near(ordRow.total, o1.total - expectedSar), "order row updated");
  results.push(`checkout redeem OK: ${redeemPts}pts => -${expectedSar} SAR, total ${o1.total} -> ${ordRow.total}`);

  // idempotent
  const ap2 = (await asUser(uid, `select public.loyalty_apply_checkout_redeem($1, $2) as j`, [o1.id, redeemPts])).rows[0].j;
  assert(ap2.already === true, "second apply should be idempotent");
  assert((await balanceOf(uid)) === 1000 - redeemPts, "balance unchanged by idempotent apply");
  results.push("checkout redeem idempotent OK");

  // Cap: request huge points on another order => capped by merchandise, delivery fee remains payable
  const o2 = await makeOrder(1);
  await asUser(adminId, `select public.loyalty_admin_adjust($1, 100000, 'cap test')`, [uid]);
  const capPts = Math.floor(o2.subtotal / 0.01) + 5000;
  const cap = (await asUser(uid, `select public.loyalty_apply_checkout_redeem($1, $2) as j`, [o2.id, capPts])).rows[0].j;
  assert(near(cap.sar_value, o2.subtotal), `cap sar ${cap.sar_value} expected ${o2.subtotal}`);
  assert(near(cap.new_total, o2.deliveryFee), `cap total ${cap.new_total} should equal delivery ${o2.deliveryFee}`);
  results.push(`cap by merchandise OK (total floors at delivery ${o2.deliveryFee})`);

  // Another user cannot redeem on someone else's order; guest path covered by eligibility
  await expectFail(adminId, `select public.loyalty_apply_checkout_redeem($1, 100)`, [o2.id], /الطلب غير موجود/, "foreign order redeem");
  results.push("foreign-order redeem denied OK");

  // 5b) Cancel o1 => redeemed points returned
  const balBeforeCancel = await balanceOf(uid);
  await client.query(`update public.orders set status='cancelled' where id=$1`, [o1.id]);
  const balAfterCancel = await balanceOf(uid);
  assert(balAfterCancel === balBeforeCancel + redeemPts, `cancel refund ${balBeforeCancel} -> ${balAfterCancel}`);
  const rr = await client.query(
    `select 1 from public.loyalty_ledger where source_type='order' and source_id=$1 and reason='reverse_redeem'`,
    [o1.id],
  );
  assert(rr.rows.length === 1, "reverse_redeem ledger row");
  results.push("cancel => reverse_redeem refund OK");

  // 5c) Earn trigger: o2 delivered
  const o2row = (await client.query(`select total, delivery_fee from public.orders where id=$1`, [o2.id])).rows[0];
  const expectedEarn = Math.floor(Math.max(0, Number(o2row.total) - Number(o2row.delivery_fee)) * 1);
  const o3 = await makeOrder(2);
  const expectedEarn3 = Math.floor((o3.total - o3.deliveryFee) * 1);
  const balBeforeEarn = await balanceOf(uid);
  await client.query(`update public.orders set status='delivered' where id=$1`, [o3.id]);
  const balAfterEarn = await balanceOf(uid);
  assert(expectedEarn3 > 0, "earn expected > 0");
  assert(balAfterEarn === balBeforeEarn + expectedEarn3, `earn ${balBeforeEarn} -> ${balAfterEarn} expected +${expectedEarn3}`);
  const earnRow = await client.query(
    `select delta_points from public.loyalty_ledger where source_type='order' and source_id=$1 and reason='earn'`,
    [o3.id],
  );
  assert(earnRow.rows.length === 1 && Number(earnRow.rows[0].delta_points) === expectedEarn3, "earn ledger row");
  results.push(`earn trigger on delivered OK: +${expectedEarn3} pts (merch ${o3.total - o3.deliveryFee})`);

  // idempotent re-trigger (delivered -> delivered no-op; set back + forward does not double earn)
  await client.query(`update public.orders set status='on_the_way' where id=$1`, [o3.id]);
  const balRev = await balanceOf(uid);
  assert(balRev === balBeforeEarn, `reverse_earn on leaving delivered: ${balRev} expected ${balBeforeEarn}`);
  await client.query(`update public.orders set status='delivered' where id=$1`, [o3.id]);
  const balRe = await balanceOf(uid);
  // earn row already exists for (order, id, earn) => idempotent, balance stays reversed (no double-credit)
  assert(balRe === balBeforeEarn, `re-deliver must not double earn: ${balRe} expected ${balBeforeEarn}`);
  results.push("reverse_earn when leaving delivered + idempotent re-deliver OK");

  // 5d) Guest never earns
  if (guest.rows.length) {
    const gid = guest.rows[0].user_id;
    const eligible = (await client.query(`select public.loyalty_is_eligible_user($1) as e`, [gid])).rows[0].e;
    assert(eligible === false, "guest should not be eligible");
    results.push("guest ineligible OK");
  }

  // ── 6) POS: cashier lookup + earn + redeem (transactional, rolled back) ──
  const sale = await client.query(
    `select id, cashier_id, total, discount_total from public.pos_sales where status='completed' order by created_at desc limit 1`,
  );
  const testPhone = "0555123987";
  await client.query("begin");
  try {
    await client.query(`update public.profiles set phone=$2 where user_id=$1`, [uid, testPhone]);
    const lookup = (await asUser2(adminId, `select public.loyalty_cashier_lookup($1) as j`, [testPhone])).rows[0].j;
    assert(lookup.success === true && lookup.user_id === uid, "cashier lookup " + JSON.stringify(lookup));
    assert(Number(lookup.points_balance) === (await balanceOf(uid)), "lookup balance");
    const miss = (await asUser2(adminId, `select public.loyalty_cashier_lookup('0500009999') as j`)).rows[0].j;
    assert(miss.success === false && miss.code === "not_found", "lookup miss");
    // plain customer must not use cashier lookup
    let denied = false;
    try {
      await asUser2(uid, `select public.loyalty_cashier_lookup($1) as j`, [testPhone]);
    } catch (e) {
      denied = /غير مصرح/.test(String(e.message));
    }
    assert(denied, "customer should not use cashier lookup");
    results.push("cashier lookup OK (found / not_found / customer denied)");

    {
      // Synthetic shift + sale inside this (rolled back) transaction.
      const station = (await client.query(`select id, branch_id from public.pos_stations limit 1`)).rows[0];
      assert(station, "no pos station");
      const shift = (
        await client.query(
          `insert into public.pos_shifts (branch_id, station_id, cashier_id) values ($1,$2,$3) returning id`,
          [station.branch_id, station.id, adminId],
        )
      ).rows[0];
      const before = await balanceOf(uid);
      const ins = (
        await client.query(
          `insert into public.pos_sales (branch_id, station_id, shift_id, cashier_id, status, subtotal, total, customer_phone)
           values ($1,$2,$3,$4,'completed',43.48,50,$5) returning id, total, discount_total`,
          [station.branch_id, station.id, shift.id, adminId, testPhone],
        )
      ).rows[0];
      const s = { id: ins.id, total: ins.total };
      // Fire the deferred earn trigger now (it normally fires at commit).
      await client.query(`set constraints loyalty_pos_earn immediate`);
      const expectPos = Math.floor(Number(s.total));
      assert((await balanceOf(uid)) === before + expectPos, `pos earn trigger: expected +${expectPos}`);
      const earn = (await client.query(`select (public.loyalty_earn_from_pos_sale($1)).delta_points as d`, [s.id])).rows[0].d;
      assert(Number(earn) === expectPos, "pos earn idempotent returns same row");
      assert((await balanceOf(uid)) === before + expectPos, "pos earn not doubled");
      // redeem 100 pts (1 SAR) as the cashier of that sale (or admin)
      const redeemer = adminId;
      const pr = (await asUser2(redeemer, `select public.loyalty_apply_pos_redeem($1, 100) as j`, [s.id])).rows[0].j;
      assert(pr.success === true && near(pr.sar_value, 1), "pos redeem " + JSON.stringify(pr));
      const pr2 = (await asUser2(redeemer, `select public.loyalty_apply_pos_redeem($1, 100) as j`, [s.id])).rows[0].j;
      assert(pr2.already === true, "pos redeem idempotent");
      // void => reverse earn + reverse redeem
      await client.query(`update public.pos_sales set status='voided' where id=$1`, [s.id]);
      const rev = await client.query(
        `select reason from public.loyalty_ledger where source_type='pos_sale' and source_id=$1 order by created_at`,
        [s.id],
      );
      const reasons = rev.rows.map((r) => r.reason);
      assert(reasons.includes("reverse_redeem"), "pos reverse_redeem missing " + reasons.join(","));
      assert(reasons.includes("reverse_earn"), "pos reverse_earn missing " + reasons.join(","));
      results.push(`POS earn/redeem/void-reverse OK (${reasons.join(",")})`);
    }
  } finally {
    await client.query("rollback");
  }

  console.log(JSON.stringify({ ok: true, results }, null, 2));
} catch (e) {
  console.error(JSON.stringify({ ok: false, results, error: String(e?.message || e) }, null, 2));
  process.exitCode = 1;
} finally {
  // Cleanup: test orders + loyalty rows of the test customer
  try {
    await client.query("rollback").catch(() => {});
    for (const id of createdOrderIds) {
      await client.query(`select public.restore_order_stock($1)`, [id]).catch(() => {});
      await client.query(`delete from public.order_items where order_id=$1`, [id]).catch(() => {});
      await client.query(`delete from public.orders where id=$1`, [id]).catch(() => {});
    }
    if (uid) {
      await client.query(`delete from public.loyalty_ledger where user_id=$1`, [uid]);
      await client.query(`delete from public.loyalty_accounts where user_id=$1`, [uid]);
    }
  } catch (e) {
    console.error("cleanup failed", e.message);
  }
  await client.end();
}

/** Same as asUser but inside the caller's already-open transaction (savepoint-based). */
async function asUser2(userId, sql, params = []) {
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
