// Live-DB test for POS Store Credit Wallet + Quantity Offers (BOGO).
//   node scripts/_test-pos-wallet-bogo.mjs
// Runs everything inside a single transaction that rolls back at the end, leaving zero test artifacts.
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
const near = (a, b, eps = 0.015) => Math.abs(Number(a) - Number(b)) < eps;

await client.connect();
const results = [];

const setAuth = async (userId) => {
  await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId]);
  await client.query(`select set_config('request.jwt.claims', $1, true)`, [
    JSON.stringify({ sub: userId, role: "authenticated" }),
  ]);
  await client.query(`select set_config('role', 'authenticated', true)`);
};
const resetRole = async () => {
  await client.query(`reset role`);
};

const expectFailInTx = async (spName, fn, re, label) => {
  await client.query(`savepoint ${spName}`);
  try {
    await fn();
  } catch (e) {
    await client.query(`rollback to savepoint ${spName}`);
    await client.query(`release savepoint ${spName}`);
    assert(re.test(String(e.message)), `${label}: unexpected error "${e.message}"`);
    return;
  }
  await client.query(`rollback to savepoint ${spName}`);
  await client.query(`release savepoint ${spName}`);
  throw new Error(`ASSERT: ${label} should have failed`);
};

try {
  await client.query("begin");

  // ── 1) Schema checks ─────────────────────────────────────────────────────
  const cols = (
    await client.query(
      `select column_name from information_schema.columns where table_schema='public' and table_name='pos_sales'`,
    )
  ).rows.map((r) => r.column_name);
  for (const c of ["quantity_offer_discount", "store_credit_applied", "customer_user_id"]) {
    assert(cols.includes(c), `pos_sales.${c} missing`);
  }
  results.push(["pos_sales columns present (quantity_offer_discount, store_credit_applied, customer_user_id)", true]);

  // ── 2) Resolve fixtures (admin/cashier, customer with phone, branch, station, product) ──
  const adminId = (
    await client.query(
      `select user_id from public.user_roles where role='site_admin'::public.app_role limit 1`,
    )
  ).rows[0]?.user_id;
  assert(adminId, "no site_admin user");

  const customer = (
    await client.query(
      `select p.user_id, p.phone, p.full_name
         from public.profiles p
        where coalesce(p.is_guest, false) = false
          and length(regexp_replace(coalesce(p.phone, ''), '[^0-9]', '', 'g')) >= 9
          and not exists (
            select 1 from public.user_roles r
             where r.user_id = p.user_id and r.role <> 'customer'::public.app_role
          )
        order by p.updated_at desc nulls last
        limit 1`,
    )
  ).rows[0];
  assert(customer, "no eligible customer with phone");

  const station = (
    await client.query(
      `select s.id as station_id, s.branch_id
         from public.pos_stations s
         join public.branches b on b.id = s.branch_id
        where b.is_active = true
          and coalesce(s.is_active, true) = true
        limit 1`,
    )
  ).rows[0];
  assert(station, "no active pos_station");

  const prod = (
    await client.query(
      `select pb.legacy_product_id as product_id, pb.product_id as canonical_id,
              pb.price, p.name
         from public.product_branch pb
         join public.products p on p.id = pb.product_id
        where pb.branch_id = $1
          and pb.is_active = true
          and pb.stock_quantity >= 10
          and coalesce(pb.price, 0) >= 5
          and coalesce(p.units_per_pack, 1) = 1
          and pb.legacy_product_id is not null
        order by pb.stock_quantity desc
        limit 1`,
      [station.branch_id],
    )
  ).rows[0];
  assert(prod, "no stocked product >= 5 SAR in station branch");
  const price = Number(prod.price);

  // Ensure POS feature is enabled for this test transaction
  const featRow = (
    await client.query(`select value from public.store_settings where key='pos_features'`)
  ).rows[0]?.value || {};
  const includeTax = featRow.prices_include_tax !== false;
  const taxRate = Number(featRow.tax_rate ?? 15);
  await client.query(
    `insert into public.store_settings (key, value, updated_at)
     values ('pos_features', $1::jsonb, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [JSON.stringify({ ...featRow, enabled: true, tax_rate: taxRate, prices_include_tax: includeTax })],
  );

  // Create an open shift for adminId on a clean throwaway station (avoids open-shift unique constraint)
  const testStationId = (
    await client.query(
      `insert into public.pos_stations (branch_id, name, code, is_active)
       values ($1, 'محطة اختبار مؤقتة', 'TMP-' || substr(gen_random_uuid()::text, 1, 6), true)
       returning id`,
      [station.branch_id],
    )
  ).rows[0].id;
  const shiftId = (
    await client.query(
      `insert into public.pos_shifts (branch_id, station_id, cashier_id, status, opening_cash)
       values ($1, $2, $3, 'open', 0)
       returning id`,
      [station.branch_id, testStationId, adminId],
    )
  ).rows[0].id;

  // ── 3) Wallet lookup role gate + happy path ──────────────────────────────
  await setAuth(customer.user_id);
  await expectFailInTx(
    "sp_cust_lookup",
    () => client.query(`select public.store_credit_cashier_lookup($1)`, [customer.phone]),
    /غير مصرح/,
    "customer blocked from store_credit_cashier_lookup",
  );
  results.push(["customer blocked from store_credit_cashier_lookup", true]);

  await resetRole();
  await setAuth(adminId);
  // Top up customer wallet by 50 SAR
  const adj = (
    await client.query(
      `select public.store_credit_admin_adjust($1, 50, 'اختبار كاشير') as r`,
      [customer.user_id],
    )
  ).rows[0].r;
  const startBal = Number(adj.balance_after);
  assert(startBal >= 50, `expected wallet balance >= 50, got ${startBal}`);

  const lookup = (
    await client.query(`select public.store_credit_cashier_lookup($1) as r`, [customer.phone])
  ).rows[0].r;
  assert(lookup.success === true, "cashier wallet lookup failed");
  assert(lookup.user_id === customer.user_id, "lookup user_id mismatch");
  assert(near(lookup.balance, startBal), `lookup balance ${lookup.balance} != ${startBal}`);
  results.push([`store_credit_cashier_lookup returned balance ${startBal.toFixed(2)} SAR`, true]);

  // ── 4) Quantity offer (BOGO buy 2 get 1 free) enforced in pos_create_sale ─
  await client.query(
    `insert into public.quantity_offers
       (title, buy_quantity, get_quantity, reward_percent, scope_kind, product_id, branch_ids, is_active, created_by)
     values ('اختبار كاشير: اشترِ 2 واحصل على 1', 2, 1, 100, 'product', $1, array[$2::uuid], true, $3)`,
    [prod.product_id, station.branch_id, adminId],
  );

  // Expected gross & BOGO discount for qty = 3
  const gross3 = includeTax ? 3 * price : Math.round(3 * price * (1 + taxRate / 100) * 100) / 100;
  const expectedOfferDisc = Math.round(price * 100) / 100;
  const expectedTotal = Math.round((gross3 - expectedOfferDisc) * 100) / 100;
  const walletUse = Math.min(10, expectedTotal);
  const cashPart = Math.round((expectedTotal - walletUse) * 100) / 100;

  // Overdraft guard #1: store_credit tender > wallet balance rejected by pos_create_sale
  await expectFailInTx(
    "sp_overdraft_create",
    () =>
      client.query(
        `select public.pos_create_sale($1, $2::jsonb, $3::jsonb, 0, null, $4, null, null, null)`,
        [
          shiftId,
          JSON.stringify([{ product_id: prod.product_id, quantity: 3, unit_price: price, discount: 0, sell_unit: "primary" }]),
          JSON.stringify([{ method: "store_credit", amount: startBal + 500 }]),
          customer.phone,
        ],
      ),
    /رصيد المحفظة غير كافٍ/,
    "pos_create_sale rejects store_credit overdraft",
  );
  results.push(["pos_create_sale rejects store_credit overdraft", true]);

  // Real POS sale with BOGO + partial wallet tender + cash tender
  const payments = [{ method: "store_credit", amount: walletUse }];
  if (cashPart > 0) payments.push({ method: "cash", amount: cashPart });

  const saleRes = (
    await client.query(
      `select public.pos_create_sale($1, $2::jsonb, $3::jsonb, 0, null, $4, null, null, null) as r`,
      [
        shiftId,
        JSON.stringify([{ product_id: prod.product_id, quantity: 3, unit_price: price, discount: 0, sell_unit: "primary" }]),
        JSON.stringify(payments),
        customer.phone,
      ],
    )
  ).rows[0].r;

  assert(near(saleRes.quantity_offer_discount, expectedOfferDisc), `BOGO discount ${saleRes.quantity_offer_discount} != ${expectedOfferDisc}`);
  assert(near(saleRes.total, expectedTotal), `sale total ${saleRes.total} != ${expectedTotal}`);
  results.push([`pos_create_sale enforced BOGO (−${expectedOfferDisc.toFixed(2)} SAR, total ${expectedTotal.toFixed(2)} SAR)`, true]);

  // ── 5) Overdraft guard #2 on store_credit_apply_pos_sale ─────────────────
  await expectFailInTx(
    "sp_overdraft_apply",
    () =>
      client.query(`select public.store_credit_apply_pos_sale($1, $2)`, [
        saleRes.sale_id,
        startBal + 25,
      ]),
    /رصيد المحفظة غير كافٍ/,
    "store_credit_apply_pos_sale rejects overdraft",
  );
  results.push(["store_credit_apply_pos_sale rejects overdraft", true]);

  // ── 6) Apply wallet on POS sale + idempotency ────────────────────────────
  const applyRes = (
    await client.query(`select public.store_credit_apply_pos_sale($1, $2) as r`, [
      saleRes.sale_id,
      walletUse,
    ])
  ).rows[0].r;
  assert(applyRes.success === true, "wallet apply failed");
  assert(near(applyRes.applied, walletUse), `applied ${applyRes.applied} != ${walletUse}`);
  assert(near(applyRes.balance_after, startBal - walletUse), `balance_after ${applyRes.balance_after} != ${startBal - walletUse}`);

  // Idempotent second call does not double-debit
  const applyRes2 = (
    await client.query(`select public.store_credit_apply_pos_sale($1, $2) as r`, [
      saleRes.sale_id,
      walletUse,
    ])
  ).rows[0].r;
  assert(applyRes2.already === true, "expected idempotent already=true");

  await resetRole();
  const saleRow = (
    await client.query(
      `select quantity_offer_discount, store_credit_applied, customer_user_id from public.pos_sales where id = $1`,
      [saleRes.sale_id],
    )
  ).rows[0];
  assert(near(saleRow.quantity_offer_discount, expectedOfferDisc), "DB quantity_offer_discount mismatch");
  assert(near(saleRow.store_credit_applied, walletUse), "DB store_credit_applied mismatch");
  assert(saleRow.customer_user_id === customer.user_id, "DB customer_user_id mismatch");
  results.push([`store_credit_apply_pos_sale debited ${walletUse.toFixed(2)} SAR + idempotent`, true]);

  // ── 7) Void POS sale → wallet balance automatically reversed ─────────────
  await client.query(`update public.pos_sales set status = 'voided', voided_at = now() where id = $1`, [
    saleRes.sale_id,
  ]);
  const balAfterVoid = Number(
    (
      await client.query(`select balance from public.store_credit_accounts where user_id = $1`, [
        customer.user_id,
      ])
    ).rows[0].balance,
  );
  assert(near(balAfterVoid, startBal), `balance after void ${balAfterVoid} != ${startBal}`);
  const revRow = (
    await client.query(
      `select delta_amount from public.store_credit_ledger
        where source_type = 'pos_sale' and source_id = $1 and reason = 'reverse_pos_apply'`,
      [saleRes.sale_id],
    )
  ).rows[0];
  assert(revRow && near(revRow.delta_amount, walletUse), "reverse_pos_apply ledger row missing");
  results.push([`voiding POS sale reversed ${walletUse.toFixed(2)} SAR back to wallet`, true]);

  await client.query("rollback");
  for (const [label] of results) console.log("PASS:", label);
  console.log(`\nALL ${results.length} POS WALLET + BOGO CHECKS PASSED (rolled back cleanly)`);
} catch (err) {
  try {
    await client.query("rollback");
  } catch {
    /* ignore */
  }
  console.error("FAIL:", err);
  process.exitCode = 1;
} finally {
  await client.end();
}
