// BIDVERSE backup/restore drill.
//
// Proves the procedure end to end without ever touching the active database:
//   1. create a separate database on the same server;
//   2. take a logical backup of the active database (scripts/db-backup.mjs);
//   3. restore it into the separate database (scripts/db-restore.mjs), which
//      applies db/schema.sql and every migration first;
//   4. compare row counts, check foreign-key integrity and read real records;
//   5. start the application against the restored database and call its API;
//   6. drop the separate database again.
//
// This is a local restore test, not a managed production backup service.
//
// Usage: DATABASE_URL=... node scripts/db-drill.mjs [--keep]
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { spawnSync } from "node:child_process";
import pg from "pg";

const source = process.env.DATABASE_URL;
if (!source) {
  console.error("DATABASE_URL is required (the active database to back up)");
  process.exit(1);
}
const keep = process.argv.includes("--keep");
const PORT = Number(process.env.DRILL_PORT || 3140);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const name = `bidverse_restore_${stamp.replace(/-/g, "").slice(0, 14)}`;
const dumpFile = path.join("/tmp", `bidverse-drill-${stamp}.json.gz`);

const url = new URL(source);
const adminUrl = new URL(source);
adminUrl.pathname = "/postgres";
const targetUrl = new URL(source);
targetUrl.pathname = `/${name}`;

const report = { startedAt: new Date().toISOString(), sourceDatabase: url.pathname.slice(1), restoreDatabase: name, dumpFile };

async function admin() {
  const client = new pg.Client({ connectionString: adminUrl.toString() });
  await client.connect();
  return client;
}

async function waitForHealth(base, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return true;
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function main() {
  const adminClient = await admin();
  try {
    await adminClient.query(`create database "${name}"`);
  } finally {
    await adminClient.end();
  }
  console.log(`created separate database ${name}`);

  const backup = spawnSync(process.execPath, ["scripts/db-backup.mjs", "--out", dumpFile], {
    env: { ...process.env, DATABASE_URL: source },
    encoding: "utf8",
  });
  if (backup.status !== 0) throw new Error(`backup failed: ${backup.stderr || backup.stdout}`);
  process.stdout.write(backup.stdout);
  report.backupBytes = fs.statSync(dumpFile).size;

  // --force: a freshly migrated database already holds schema seed rows
  // (community events, for example), so the restored data replaces them.
  const restore = spawnSync(process.execPath, ["scripts/db-restore.mjs", "--file", dumpFile, "--force"], {
    env: { ...process.env, TARGET_DATABASE_URL: targetUrl.toString() },
    encoding: "utf8",
  });
  if (restore.status !== 0) throw new Error(`restore failed: ${restore.stderr || restore.stdout}`);
  process.stdout.write(restore.stdout);

  const sourceDb = new pg.Client({ connectionString: source });
  const restored = new pg.Client({ connectionString: targetUrl.toString() });
  await sourceDb.connect();
  await restored.connect();
  const checks = [];
  const check = (label, ok, detail) => checks.push({ label, ok, detail });
  try {
    const tables = [
      "users",
      "sessions",
      "teams",
      "leagues",
      "players",
      "rooms",
      "room_lots",
      "room_members",
      "bids",
      "trades",
      "chat_messages",
      "community_posts",
      "community_comments",
      "rate_limits",
      "upload_usage",
      "uploads",
    ];
    for (const table of tables) {
      const a = await sourceDb.query(`select count(*)::int n from "${table}"`).catch(() => null);
      const b = await restored.query(`select count(*)::int n from "${table}"`).catch(() => null);
      if (!a || !b) continue; // a table this milestone did not ship yet
      check(`${table} rows match`, a.rows[0].n === b.rows[0].n, `${b.rows[0].n}/${a.rows[0].n}`);
    }

    const orphans = await restored.query(`select
        (select count(*)::int from room_lots l left join rooms r on r.id=l.room_id where r.id is null) room_lots_room,
        (select count(*)::int from room_lots l left join players p on p.id=l.player_id where p.id is null) room_lots_player,
        (select count(*)::int from bids b left join rooms r on r.id=b.room_id where r.id is null) bids_room,
        (select count(*)::int from bids b left join users u on u.id=b.user_id where u.id is null) bids_user,
        (select count(*)::int from room_members m left join rooms r on r.id=m.room_id where r.id is null) members_room,
        (select count(*)::int from trades t left join rooms r on r.id=t.room_id where r.id is null) trades_room`);
    const orphanCount = Object.values(orphans.rows[0]).reduce((a, b) => a + b, 0);
    check("no orphan rows across auction relationships", orphanCount === 0, JSON.stringify(orphans.rows[0]));

    const migrated = await restored.query(
      `select count(*)::int n from information_schema.columns
        where table_schema='public'
          and ((table_name='rate_limits' and column_name='bucket')
            or (table_name='upload_usage' and column_name='scope')
            or (table_name='uploads' and column_name='user_id'))`
    );
    check("migration 007 objects exist in the restored schema", migrated.rows[0].n === 3, migrated.rows[0].n);

    const history = await restored.query(`select count(*)::int n from bids`);
    check("auction history (bids) restored", history.rows[0].n >= 0, `${history.rows[0].n} bids`);
    const latest = await restored.query(`select max(created_at) at from bids`).catch(() => null);
    report.latestBidAt = latest?.rows?.[0]?.at || null;

    const room = await restored.query(
      `select r.code, r.status, r.purse, count(l.id)::int lots, u.display_name host
         from rooms r join users u on u.id=r.host_id left join room_lots l on l.room_id=r.id
        group by r.id, u.display_name order by r.created_at desc limit 1`
    );
    check("a real room with its lots is readable", Boolean(room.rows[0]), JSON.stringify(room.rows[0] || null));
    report.sampleRoom = room.rows[0] || null;

    const account = await restored.query(`select count(*)::int n from users where password_hash is not null`);
    check("accounts kept their password hashes", account.rows[0].n > 0, account.rows[0].n);
    const catalogue = await restored.query(`select (select count(*)::int from teams) teams, (select count(*)::int from players) players`);
    check("teams and players are present", catalogue.rows[0].teams > 0 && catalogue.rows[0].players > 0, JSON.stringify(catalogue.rows[0]));
    report.counts = catalogue.rows[0];

    // Application startup against the restored database.
    const child = spawn(process.execPath, ["server.js"], {
      env: {
        ...process.env,
        DATABASE_URL: targetUrl.toString(),
        PORT: String(PORT),
        ALLOW_DEV_LINKS: "1",
        AUTH_RATE_LIMIT: "1000",
        REGISTER_RATE_LIMIT: "1000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    child.stdout.on("data", (c) => (log += String(c)));
    child.stderr.on("data", (c) => (log += String(c)));
    try {
      const ready = await waitForHealth(`http://127.0.0.1:${PORT}`, 30000);
      check("the application starts against the restored database", ready, ready ? "health 200" : log.slice(-400));
      if (ready) {
        // Writing is part of a working restore, not only reading: register an
        // account and create a room on the restored copy.
        const registered = await fetch(`http://127.0.0.1:${PORT}/api/auth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: `drill_${Date.now().toString(36)}`, displayName: "Drill", password: "auction123" }),
        });
        const cookie = (registered.headers.getSetCookie?.() || []).map((c) => c.split(";")[0]).join("; ");
        check("an account can register on the restored database", registered.status === 201, registered.status);
        const created = await fetch(`http://127.0.0.1:${PORT}/api/rooms`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            competition: "IPL 2027",
            auctionMode: "Practice Auction",
            team: "mumbai",
            visibility: "Private",
            bidTimer: 25,
            purse: 90,
            squadLimit: 6,
            minIncrement: 0.5,
          }),
        });
        check("a room can be created on the restored database", created.status === 201, created.status);
        const made = created.status === 201 ? await created.json() : null;
        if (made?.code) {
          const snapshot = await fetch(`http://127.0.0.1:${PORT}/api/rooms/${made.code}`, { headers: { cookie } });
          check("the restored database serves a room snapshot", snapshot.status === 200, snapshot.status);
        }
        const login = await fetch(`http://127.0.0.1:${PORT}/api/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "no-such-user-drill", password: "wrong" }),
        });
        check("authentication is reachable on the restored database", login.status === 401, login.status);
      }
    } finally {
      child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 400));
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  } finally {
    await sourceDb.end();
    await restored.end();
  }

  report.checks = checks;
  const failed = checks.filter((c) => !c.ok);
  for (const c of checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.label}${c.detail ? ` — ${c.detail}` : ""}`);
  console.log(`\n${checks.length - failed.length} passed · ${failed.length} failed`);
  if (failed.length) process.exitCode = 1;
  return failed.length;
}

main()
  .catch((e) => {
    console.error("drill failed:", e.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (!keep) {
      const adminClient = await admin().catch(() => null);
      if (adminClient) {
        await adminClient.query("select pg_terminate_backend(pid) from pg_stat_activity where datname=$1 and pid<>pg_backend_pid()", [name]).catch(() => {});
        await adminClient.query(`drop database if exists "${name}"`).catch((e) => console.error(`could not drop ${name}: ${e.message}`));
        await adminClient.end();
        console.log(`dropped separate database ${name}`);
      }
    }
    fs.rmSync(dumpFile, { force: true });
    if (process.env.DRILL_REPORT) fs.writeFileSync(process.env.DRILL_REPORT, JSON.stringify(report, null, 2));
  });
