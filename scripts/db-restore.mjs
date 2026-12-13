// BIDVERSE logical restore.
//
// Restores a file produced by db-backup.mjs into a database that already has the
// schema (scripts/migrate.mjs is run for you unless --no-migrate). Safety rules:
//   - it refuses to write to the database the backup came from;
//   - it refuses to write to a database that still holds rows, unless --force;
//   - the whole load runs in one transaction, so a partial restore never stays.
//
// Usage:
//   TARGET_DATABASE_URL=postgres://.../bidverse_restore \
//     node scripts/db-restore.mjs --file backups/bidverse-....json.gz [--force]
import fs from "node:fs";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import pg from "pg";

const fileFlag = process.argv.indexOf("--file");
const file = fileFlag > 0 ? process.argv[fileFlag + 1] : null;
const force = process.argv.includes("--force");
const skipMigrate = process.argv.includes("--no-migrate");
const target = process.env.TARGET_DATABASE_URL || process.env.DATABASE_URL;

if (!file || !target) {
  console.error("usage: TARGET_DATABASE_URL=... node scripts/db-restore.mjs --file <dump.json.gz> [--force]");
  process.exit(1);
}

const dump = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString("utf8"));
if (dump.format !== "bidverse-logical-dump/1") throw new Error(`unknown backup format ${dump.format}`);
const body = { ...dump };
delete body.sha256;
const actual = crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
if (actual !== dump.sha256) throw new Error("backup checksum mismatch: the file is corrupt or was edited");
console.log(`backup verified: ${dump.source.database} @ ${dump.createdAt}, sha256 ${dump.sha256.slice(0, 16)}…`);

const targetDb = decodeURIComponent(new URL(target).pathname.replace(/^\//, ""));
if (targetDb === dump.source.database) {
  throw new Error(`refusing to restore into the source database "${targetDb}"; use a separate database`);
}

async function fkOrder(client, names) {
  const { rows } = await client.query(
    `select child.relname child, parent.relname parent
       from pg_constraint c
       join pg_class child on child.oid = c.conrelid
       join pg_class parent on parent.oid = c.confrelid
       join pg_namespace n on n.oid = child.relnamespace
      where c.contype='f' and n.nspname='public'`
  );
  const edges = rows.filter((r) => r.child !== r.parent && names.has(r.child) && names.has(r.parent));
  const order = [];
  const state = new Map();
  const visit = (name) => {
    if (state.get(name) === 2) return;
    if (state.get(name) === 1) return; // cycle: leave the rest to the load order below
    state.set(name, 1);
    for (const edge of edges) if (edge.child === name) visit(edge.parent);
    state.set(name, 2);
    order.push(name);
  };
  for (const name of names) visit(name);
  return order;
}

async function main() {
  if (!skipMigrate) {
    const res = spawnSync(process.execPath, ["scripts/migrate.mjs"], {
      env: { ...process.env, DATABASE_URL: target },
      encoding: "utf8",
    });
    if (res.status !== 0) throw new Error(`migrate failed: ${res.stderr || res.stdout}`);
    console.log(`schema applied to ${targetDb}`);
  }

  const client = new pg.Client({ connectionString: target });
  await client.connect();
  try {
    const names = new Set(dump.tables.map((t) => t.name));
    const order = await fkOrder(client, names);
    const extra = [...names].filter((n) => !order.includes(n));
    const sequence = [...order, ...extra];

    const existing = [];
    for (const name of sequence) {
      const { rows } = await client.query(`select count(*)::int n from "${name}"`);
      if (rows[0].n) existing.push(`${name}(${rows[0].n})`);
    }
    if (existing.length && !force) {
      throw new Error(`target database is not empty: ${existing.join(", ")}; pass --force to replace its rows`);
    }

    await client.query("begin");
    if (existing.length) {
      await client.query(`truncate ${sequence.map((n) => `"${n}"`).join(", ")} restart identity cascade`);
    }
    let total = 0;
    for (const name of sequence) {
      const table = dump.tables.find((t) => t.name === name);
      if (!table) continue;
      // Generated columns (for example the knowledge chunk search vector) are
      // derived by PostgreSQL and cannot be inserted. Build an explicit column
      // list so a dump stays restorable when a generated column is added.
      const { rows: columnRows } = await client.query(
        `select column_name from information_schema.columns
          where table_schema='public' and table_name=$1 and is_generated='NEVER'
          order by ordinal_position`,
        [name]
      );
      const columns = columnRows.map((r) => r.column_name);
      if (!columns.length) continue;
      const quoted = columns.map((c) => `"${c}"`).join(", ");
      const selected = columns.map((c) => `r."${c}"`).join(", ");
      for (let i = 0; i < table.rows.length; i += 200) {
        const chunk = table.rows.slice(i, i + 200);
        await client.query(
          `insert into "${name}" (${quoted})
           select ${selected} from unnest($1::text[]) as u(j)
           cross join lateral jsonb_populate_record(null::"${name}", u.j::jsonb) r`,
          [chunk]
        );
      }
      total += table.rows.length;
    }
    // Explicit ids leave every sequence behind; advance each one past its column.
    const { rows: serials } = await client.query(
      `select table_name, column_name from information_schema.columns
        where table_schema='public' and column_default like 'nextval(%'`
    );
    for (const { table_name: table, column_name: column } of serials) {
      if (!names.has(table)) continue;
      await client.query(
        `select setval(pg_get_serial_sequence($1, $2), coalesce((select max("${column}") from "${table}"), 1), (select max("${column}") from "${table}") is not null)`,
        [table, column]
      );
    }
    await client.query("commit");
    console.log(`restored ${total} rows into ${targetDb}`);

    const counts = {};
    for (const name of sequence) {
      const { rows } = await client.query(`select count(*)::int n from "${name}"`);
      counts[name] = rows[0].n;
    }
    const mismatched = dump.tables.filter((t) => counts[t.name] !== t.count);
    if (mismatched.length) throw new Error(`row counts differ: ${mismatched.map((t) => `${t.name} ${counts[t.name]}/${t.count}`).join(", ")}`);
    console.log("row counts match the backup for every table");
    return counts;
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error("restore failed:", e.message);
  process.exitCode = 1;
});
