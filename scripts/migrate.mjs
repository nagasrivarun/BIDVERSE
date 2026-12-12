/**
 * Applies db/schema.sql, every db/migrations/*.sql in order and (optionally) db/seed.sql.
 *
 * Usage:
 *   DATABASE_URL=postgres://... node scripts/migrate.mjs            # schema + migrations
 *   DATABASE_URL=postgres://... node scripts/migrate.mjs --seed     # also seed empty tables
 *
 * Safe to run repeatedly: every statement is idempotent.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required (for example postgres://user:pass@host:5432/bidverse)");
  process.exit(1);
}
const root = process.cwd();
const pool = new pg.Pool({ connectionString: url, max: 1 });

try {
  const started = Date.now();
  await pool.query(readFileSync(path.join(root, "db/schema.sql"), "utf8"));
  console.log("applied db/schema.sql");

  const dir = path.join(root, "db/migrations");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    await pool.query(readFileSync(path.join(dir, file), "utf8"));
    console.log(`applied db/migrations/${file}`);
  }

  if (process.argv.includes("--seed")) {
    const { rows } = await pool.query("select count(*)::int n from teams");
    if (!rows[0].n) {
      await pool.query(readFileSync(path.join(root, "db/seed.sql"), "utf8"));
      console.log("seeded franchises, leagues and players");
    } else {
      console.log(`seed skipped: ${rows[0].n} teams already present`);
    }
  }

  const { rows: version } = await pool.query("select version() v");
  console.log(`database ready in ${Date.now() - started} ms (${String(version[0].v).split(",")[0]})`);
} catch (e) {
  console.error("migration failed:", e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
