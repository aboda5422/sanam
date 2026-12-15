// node scripts/_dump-fn.mjs "public.create_order_with_stock(jsonb,jsonb)" [outFile]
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
await client.connect();
const sig = process.argv[2];
const out = process.argv[3];
const { rows } = await client.query(`select pg_get_functiondef($1::regprocedure) def`, [sig]);
await client.end();
if (out) fs.writeFileSync(path.join(root, out), rows[0].def, "utf8");
else process.stdout.write(rows[0].def);
