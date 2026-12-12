// BIDVERSE logical backup.
//
// `pg_dump` is not installed in every environment this project runs in, so the
// backup is taken through the driver the application already uses:
//   - every public table is read with `to_jsonb(t)`, which preserves types
//     (timestamps, numerics, arrays, bytea) without a CSV dialect to get wrong;
//   - the file records the source database, server version, row counts and a
//     SHA-256 of the payload so a restore can prove it read the same bytes.
//
// The schema itself is not copied: it is reproducible from db/schema.sql and
// db/migrations/*.sql, so a restore applies the code's own schema first and then
// loads this data. That is why the dump records which migration files existed.
//
// Usage: DATABASE_URL=... node scripts/db-backup.mjs [--out backups/name.gz]
// The file contains account rows, so it is written with mode 0600.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const outFlag = process.argv.indexOf("--out");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const out =
  outFlag > 0 && process.argv[outFlag + 1]
    ? process.argv[outFlag + 1]
    : path.join("backups", `bidverse-${stamp}.json.gz`);

const pool = new pg.Pool({ connectionString: url, max: 2 });

async function main() {
  const { rows: meta } = await pool.query("select current_database() db, current_user usr, version() v, (select setting from pg_settings where name='server_version') ver");
  const { rows: tableRows } = await pool.query(
    `select table_name from information_schema.tables
      where table_schema='public' and table_type='BASE TABLE' order by table_name`
  );
  const tables = [];
  for (const { table_name: name } of tableRows) {
    const { rows } = await pool.query(`select to_jsonb(t)::text j from "${name}" t`);
    tables.push({ name, count: rows.length, rows: rows.map((r) => r.j) });
    console.log(`  ${name}: ${rows.length} rows`);
  }
  const migrations = fs
    .readdirSync(path.join("db", "migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const payload = {
    format: "bidverse-logical-dump/1",
    createdAt: new Date().toISOString(),
    source: { database: meta[0].db, user: meta[0].usr, host: new URL(url).host },
    server: meta[0].v.split(",")[0],
    schema: { files: ["db/schema.sql", ...migrations.map((f) => `db/migrations/${f}`)] },
    tables,
  };
  const json = JSON.stringify(payload);
  const digest = crypto.createHash("sha256").update(json).digest("hex");
  const file = { ...payload, sha256: digest };

  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, zlib.gzipSync(JSON.stringify(file)), { mode: 0o600 });
  const bytes = fs.statSync(out).size;
  console.log(
    `backup written: ${out} (${(bytes / 1024).toFixed(1)} KiB, ${tables.reduce((s, t) => s + t.count, 0)} rows, sha256 ${digest.slice(0, 16)}…)`
  );
  return out;
}

main()
  .catch((e) => {
    console.error("backup failed:", e.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end().catch(() => {}));
