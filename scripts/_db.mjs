// Dev helper: run a read-only-ish SQL snippet against the live Sanam DB and print rows.
//   node scripts/_db.mjs "select 1"
//   node scripts/_db.mjs --file path/to/query.sql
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

const args = process.argv.slice(2);
const sql =
  args[0] === "--file"
    ? fs.readFileSync(path.resolve(root, args[1]), "utf8")
    : args.join(" ");

if (!sql.trim()) {
  console.error('Usage: node scripts/_db.mjs "<sql>" | --file <path>');
  process.exit(1);
}

const client = new pg.Client({
  host: "db.ykxovwuecndbapocalqn.supabase.co",
  port: 5432,
  user: "postgres",
  password,
  database: "postgres",
  ssl: { rejectUnauthorized: false },
});

await client.connect();
try {
  const res = await client.query(sql);
  const sets = Array.isArray(res) ? res : [res];
  for (const r of sets) {
    if (r.rows) console.log(JSON.stringify(r.rows, null, 1));
  }
} finally {
  await client.end();
}
