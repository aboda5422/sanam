// Focused live-DB test for tracking pixels settings + abandoned-cart reminders (feature 2).
//   node scripts/_test-pixels-abandoned-cart.mjs
// Creates one throwaway abandoned cart, asserts candidate selection + consent gating,
// exercises the real send inside a rolled-back transaction (so no email leaves the queue),
// then restores every setting it touched.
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

await client.connect();
const results = [];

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

/**
 * abandoned_carts has a BEFORE UPDATE trigger that rewrites updated_at, which would
 * make every cart look "fresh". Suppress triggers for this session only while the
 * test ages the cart by hand.
 */
const touchCart = async (sql, params = []) => {
  await client.query(`set session_replication_role = replica`);
  try {
    return await client.query(sql, params);
  } finally {
    await client.query(`set session_replication_role = origin`);
  }
};

let cartId = null;
let adminId = null;
let customerId = null;
let prevPixels = null;
let prevReminders = null;
let hadPrefs = false;
let prevOptIn = null;

try {
  // ── who we act as ────────────────────────────────────────────────────────
  adminId = (
    await client.query(
      `select user_id from public.user_roles where role = 'site_admin'::public.app_role limit 1`,
    )
  ).rows[0]?.user_id;
  assert(adminId, "no site_admin user found");

  customerId = (
    await client.query(
      `select p.user_id
         from public.profiles p
         join auth.users u on u.id = p.user_id
        where coalesce(p.is_guest,false) = false
          and nullif(btrim(coalesce(p.contact_email, u.email, '')), '') is not null
          and not exists (select 1 from public.user_roles r where r.user_id = p.user_id and r.role <> 'customer'::public.app_role)
          and not exists (select 1 from public.orders o where o.user_id = p.user_id and o.created_at > now() - interval '12 hours')
        limit 1`,
    )
  ).rows[0]?.user_id;
  assert(customerId, "no plain customer with an email found");
  results.push(["actors resolved (admin + customer)", true]);

  prevPixels = (await client.query(`select value from public.store_settings where key='tracking_pixels'`))
    .rows[0]?.value ?? null;
  prevReminders = (
    await client.query(`select value from public.store_settings where key='abandoned_cart_reminders'`)
  ).rows[0]?.value ?? null;
  assert(prevPixels && prevReminders, "migration settings rows missing");
  results.push(["settings seeded by migration", true]);

  // ── 1) panel can save pixel ids, customer cannot ─────────────────────────
  await asUser(
    adminId,
    `insert into public.store_settings (key, value, updated_at)
     values ('tracking_pixels', $1::jsonb, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [
      JSON.stringify({
        is_enabled: true,
        meta_pixel_id: "999000111",
        tiktok_pixel_id: "CTEST_TTQ",
        snapchat_pixel_id: "snap-test",
        ga_measurement_id: "G-TESTSAVE",
      }),
    ],
  );
  const saved = (await client.query(`select value from public.store_settings where key='tracking_pixels'`))
    .rows[0].value;
  assert(saved.meta_pixel_id === "999000111", "meta pixel id not saved");
  assert(saved.ga_measurement_id === "G-TESTSAVE", "GA id not saved");
  results.push(["panel saves pixel ids", true]);

  // RLS has no write policy for customers: the statement touches zero rows (or errors).
  let tamperedRows = 0;
  try {
    tamperedRows = (
      await asUser(
        customerId,
        `update public.store_settings set value = value || '{"meta_pixel_id":"hacked"}'::jsonb where key='tracking_pixels'`,
      )
    ).rowCount;
  } catch (e) {
    assert(/row-level security|permission denied/i.test(String(e.message)), `tamper error: ${e.message}`);
  }
  assert(tamperedRows === 0, "customer managed to update pixel settings");
  const stillSaved = (
    await client.query(`select value from public.store_settings where key='tracking_pixels'`)
  ).rows[0].value;
  assert(stillSaved.meta_pixel_id === "999000111", "pixel settings were tampered with");
  results.push(["customer cannot change pixel settings", true]);

  // storefront still needs to READ them (anon select policy)
  const readable = Number(
    (
      await client.query(
        `select count(*) c from public.store_settings where key in ('tracking_pixels','abandoned_cart_reminders')`,
      )
    ).rows[0].c,
  );
  assert(readable === 2, "settings rows not readable");
  results.push(["pixel settings readable by storefront", true]);

  // ── 2) reminder settings used by the engine ──────────────────────────────
  await client.query(
    `update public.store_settings
        set value = $1::jsonb, updated_at = now()
      where key = 'abandoned_cart_reminders'`,
    [
      JSON.stringify({
        is_enabled: true,
        delay_minutes: 90,
        window_hours: 48,
        max_per_run: 25,
        min_cart_total: 0,
        cooldown_days: 7,
      }),
    ],
  );
  const cfg = (await client.query(`select public.abandoned_cart_settings() v`)).rows[0].v;
  assert(cfg.is_enabled === true && cfg.delay_minutes === 90, "settings getter mismatch");
  results.push(["abandoned_cart_settings() reflects panel values", true]);

  // ── 3) a real abandoned cart for a consenting customer ───────────────────
  const prefRow = (
    await client.query(`select marketing_opt_in from public.privacy_preferences where user_id=$1`, [
      customerId,
    ])
  ).rows[0];
  hadPrefs = !!prefRow;
  prevOptIn = prefRow?.marketing_opt_in ?? null;

  await client.query(
    `insert into public.privacy_preferences (user_id, marketing_opt_in, marketing_opt_in_at, updated_at)
     values ($1, true, now(), now())
     on conflict (user_id) do update set marketing_opt_in = true, marketing_opt_in_at = now(), updated_at = now()`,
    [customerId],
  );

  cartId = (
    await client.query(
      `insert into public.abandoned_carts (session_id, user_id, items, total, items_count, reached_checkout, converted, created_at, updated_at)
       values ($1, $2, $3::jsonb, 180.50, 3, true, false, now() - interval '3 hours', now() - interval '3 hours')
       returning id`,
      [
        `test-abandoned-${Date.now()}`,
        customerId,
        JSON.stringify([{ name: "منتج اختبار", quantity: 3, price: 60.17 }]),
      ],
    )
  ).rows[0].id;

  const hasCandidate = async () => {
    const r = await asUser(adminId, `select cart_id, recipient_email, cart_total, items_count from public.abandoned_cart_reminder_candidates(100)`);
    return r.rows.find((x) => x.cart_id === cartId) || null;
  };

  const found = await hasCandidate();
  assert(found, "consenting abandoned cart was not selected");
  assert(Number(found.cart_total) === 180.5, `cart_total wrong: ${found.cart_total}`);
  assert(/@/.test(found.recipient_email), "recipient email missing");
  results.push(["eligible cart selected with email + total", true]);

  // ── 4) consent gate: opt-out removes the cart from the queue ─────────────
  await client.query(`update public.privacy_preferences set marketing_opt_in = false where user_id=$1`, [
    customerId,
  ]);
  assert(!(await hasCandidate()), "cart still selected after marketing opt-out");
  results.push(["opt-out customer is never nudged (PDPL)", true]);
  await client.query(`update public.privacy_preferences set marketing_opt_in = true where user_id=$1`, [
    customerId,
  ]);
  assert(await hasCandidate(), "cart not selected again after re-consent");

  // ── 5) freshness window ──────────────────────────────────────────────────
  await touchCart(`update public.abandoned_carts set updated_at = now() where id=$1`, [cartId]);
  assert(!(await hasCandidate()), "cart selected before the delay elapsed");
  await touchCart(
    `update public.abandoned_carts set updated_at = now() - interval '5 days' where id=$1`,
    [cartId],
  );
  assert(!(await hasCandidate()), "cart older than the window was selected");
  await touchCart(
    `update public.abandoned_carts set updated_at = now() - interval '3 hours' where id=$1`,
    [cartId],
  );
  assert(await hasCandidate(), "cart not selected again inside the window");
  results.push(["delay + window bounds respected", true]);

  // ── 6) converted carts are skipped ───────────────────────────────────────
  await touchCart(`update public.abandoned_carts set converted = true where id=$1`, [cartId]);
  assert(!(await hasCandidate()), "converted cart was selected");
  await touchCart(`update public.abandoned_carts set converted = false where id=$1`, [cartId]);
  assert(await hasCandidate(), "cart not selected again after un-converting");
  results.push(["converted cart skipped", true]);

  // ── 7) dry run reports without writing ───────────────────────────────────
  const dry = (
    await asUser(adminId, `select public.send_abandoned_cart_reminders(true, 100) v`)
  ).rows[0].v;
  assert(dry.dry_run === true && Number(dry.candidates) >= 1, `dry run payload: ${JSON.stringify(dry)}`);
  assert(Number(dry.queued) === 0, "dry run queued messages");
  const afterDry = Number(
    (await client.query(`select count(*) c from public.abandoned_cart_reminders where cart_id=$1`, [cartId]))
      .rows[0].c,
  );
  assert(afterDry === 0, "dry run wrote a reminder row");
  results.push(["dry run selects without sending", true]);

  // ── 8) real send (rolled back so nothing is actually delivered) ──────────
  await client.query("begin");
  try {
    await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [adminId]);
    await client.query(`select set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: adminId, role: "authenticated" }),
    ]);
    // pgmq internals are postgres-only, so read the queue before switching role
    const queueBefore = Number(
      (await client.query(`select count(*) c from pgmq.q_transactional_emails`)).rows[0].c,
    );

    await client.query(`select set_config('role', 'authenticated', true)`);
    const sent = (await client.query(`select public.send_abandoned_cart_reminders(false, 1) v`)).rows[0].v;
    assert(Number(sent.queued) === 1, `expected 1 queued, got ${JSON.stringify(sent)}`);
    await client.query(`select set_config('role', 'postgres', true)`);

    const row = (
      await client.query(
        `select status, message_id, items_count, cart_total from public.abandoned_cart_reminders where cart_id=$1`,
        [cartId],
      )
    ).rows[0];
    assert(row && row.status === "queued", "reminder row not logged");
    assert(Number(row.items_count) === 3, "reminder items_count wrong");

    const logged = Number(
      (
        await client.query(
          `select count(*) c from public.email_send_log where message_id=$1 and template_name='abandoned-cart'`,
          [row.message_id],
        )
      ).rows[0].c,
    );
    assert(logged === 1, "email_send_log row missing");

    const queueAfter = Number(
      (await client.query(`select count(*) c from pgmq.q_transactional_emails`)).rows[0].c,
    );
    assert(queueAfter === queueBefore + 1, "email was not enqueued to pgmq");

    const msg = (
      await client.query(
        `select message from pgmq.q_transactional_emails order by msg_id desc limit 1`,
      )
    ).rows[0].message;
    assert(msg.purpose === "marketing", "email purpose should be marketing");
    assert(/unsubscribe\?token=/.test(msg.html), "unsubscribe link missing from the email");
    assert(/dir="rtl"/.test(msg.html), "email is not RTL");

    // cooldown: the same cart/customer must not be picked twice
    const again = await client.query(
      `select cart_id from public.abandoned_cart_reminder_candidates(100)`,
    );
    assert(!again.rows.some((x) => x.cart_id === cartId), "cart selected twice");
    results.push(["real send logs + enqueues once, then cools down", true]);
  } finally {
    await client.query("rollback");
  }

  // ── 9) non-panel users cannot trigger the campaign ───────────────────────
  await expectFail(
    customerId,
    `select public.send_abandoned_cart_reminders(false, 1)`,
    [],
    /غير مصرح/,
    "customer triggering reminders",
  );
  await expectFail(
    customerId,
    `select * from public.abandoned_cart_reminder_candidates(5)`,
    [],
    /غير مصرح/,
    "customer listing candidates",
  );
  results.push(["only panel users can run/inspect the campaign", true]);

  // ── 10) disabled switch blocks real sends ────────────────────────────────
  await client.query(
    `update public.store_settings set value = value || '{"is_enabled":false}'::jsonb where key='abandoned_cart_reminders'`,
  );
  const off = (await asUser(adminId, `select public.send_abandoned_cart_reminders(false, 1) v`)).rows[0].v;
  assert(off.code === "disabled" && Number(off.queued) === 0, "disabled switch did not block sending");
  results.push(["disabled switch blocks sending", true]);

  // ── 11) scheduled job exists ─────────────────────────────────────────────
  const job = (
    await client.query(`select schedule, active from cron.job where jobname='abandoned-cart-reminders'`)
  ).rows[0];
  assert(job && job.active, "cron job missing/inactive");
  results.push([`cron job scheduled (${job.schedule})`, true]);
} finally {
  if (cartId) {
    await client.query(`delete from public.abandoned_cart_reminders where cart_id=$1`, [cartId]);
    await client.query(`delete from public.abandoned_carts where id=$1`, [cartId]);
  }
  if (customerId) {
    if (hadPrefs) {
      await client.query(`update public.privacy_preferences set marketing_opt_in=$2 where user_id=$1`, [
        customerId,
        prevOptIn,
      ]);
    } else {
      await client.query(`delete from public.privacy_preferences where user_id=$1`, [customerId]);
    }
  }
  if (prevPixels) {
    await client.query(`update public.store_settings set value=$1::jsonb where key='tracking_pixels'`, [
      JSON.stringify(prevPixels),
    ]);
  }
  if (prevReminders) {
    await client.query(
      `update public.store_settings set value=$1::jsonb where key='abandoned_cart_reminders'`,
      [JSON.stringify(prevReminders)],
    );
  }
  await client.end();
  console.log("\n--- results ---");
  for (const [name, ok] of results) console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  console.log(`${results.length} checks`);
}
