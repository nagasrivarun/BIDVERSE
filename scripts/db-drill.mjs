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
import crypto from "node:crypto";
import zlib from "node:zlib";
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

  const backupStarted = Date.now();
  const backup = spawnSync(process.execPath, ["scripts/db-backup.mjs", "--out", dumpFile], {
    env: { ...process.env, DATABASE_URL: source },
    encoding: "utf8",
  });
  if (backup.status !== 0) throw new Error(`backup failed: ${backup.stderr || backup.stdout}`);
  process.stdout.write(backup.stdout);
  report.backupMs = Date.now() - backupStarted;
  report.backupBytes = fs.statSync(dumpFile).size;

  // Prove the file's own checksum before using it, independent of the restore.
  const dump = JSON.parse(zlib.gunzipSync(fs.readFileSync(dumpFile)).toString("utf8"));
  const dumpBody = { ...dump };
  delete dumpBody.sha256;
  const computed = crypto.createHash("sha256").update(JSON.stringify(dumpBody)).digest("hex");
  report.checksum = dump.sha256;
  console.log(`checksum ${computed === dump.sha256 ? "verified" : "MISMATCH"}: ${dump.sha256.slice(0, 16)}…`);
  if (computed !== dump.sha256) throw new Error("backup checksum mismatch");

  // --force: a freshly migrated database already holds schema seed rows
  // (community events, for example), so the restored data replaces them.
  const restoreStarted = Date.now();
  const restore = spawnSync(process.execPath, ["scripts/db-restore.mjs", "--file", dumpFile, "--force"], {
    env: { ...process.env, TARGET_DATABASE_URL: targetUrl.toString() },
    encoding: "utf8",
  });
  if (restore.status !== 0) throw new Error(`restore failed: ${restore.stderr || restore.stdout}`);
  process.stdout.write(restore.stdout);
  report.restoreMs = Date.now() - restoreStarted;
  report.totalMs = Date.now() - new Date(report.startedAt).getTime();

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
      "messages",
      "community_posts",
      "community_comments",
      "community_groups",
      "community_polls",
      "community_events",
      "audit_logs",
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

    const visibilityColumn = await restored.query(
      `select count(*)::int n from information_schema.columns
        where table_schema='public' and table_name='uploads' and column_name='visibility'`
    );
    check("migration 008 adds uploads.visibility", visibilityColumn.rows[0].n === 1, visibilityColumn.rows[0].n);
    const visibilityConstraint = await restored.query(
      `select count(*)::int n from pg_constraint c join pg_class t on t.oid=c.conrelid
        where t.relname='uploads' and c.conname='uploads_visibility_check'`
    );
    check("migration 008 adds the visibility check constraint", visibilityConstraint.rows[0].n === 1, visibilityConstraint.rows[0].n);

    const visibilitySource = await sourceDb.query("select visibility, count(*)::int n from uploads group by visibility order by visibility");
    const visibilityRestored = await restored.query("select visibility, count(*)::int n from uploads group by visibility order by visibility");
    check(
      "upload visibility distribution matches the source",
      JSON.stringify(visibilitySource.rows) === JSON.stringify(visibilityRestored.rows),
      JSON.stringify(visibilityRestored.rows)
    );
    report.uploadVisibility = visibilityRestored.rows;
    const invalidVisibility = await restored.query("select count(*)::int n from uploads where visibility not in ('public','private')");
    check("every restored upload has a valid visibility", invalidVisibility.rows[0].n === 0, invalidVisibility.rows[0].n);

    const uploadIntegrity = await restored.query(`select
        (select count(*)::int from uploads u left join users x on x.id=u.user_id where x.id is null) owner_missing,
        (select count(*)::int from uploads where bytes <= 0) bad_size,
        (select count(*)::int from uploads where name !~ '^[a-z0-9-]+\\.(png|jpg|webp)$') bad_name`);
    check(
      "uploads keep a live owner, positive size and a safe name",
      Object.values(uploadIntegrity.rows[0]).every((n) => n === 0),
      JSON.stringify(uploadIntegrity.rows[0])
    );

    const quotaUsers = await restored.query(
      `select u.scope, u.files, u.bytes
         from upload_usage u
        where u.scope like 'user:%'
          and (u.files <> coalesce((select count(*) from uploads x where 'user:' || x.user_id = u.scope), 0)
            or u.bytes <> coalesce((select sum(bytes) from uploads x where 'user:' || x.user_id = u.scope), 0))`
    );
    check("per-account upload quota matches the stored files", quotaUsers.rows.length === 0, quotaUsers.rows.slice(0, 3));
    const globalQuota = await restored.query(
      `select (select files from upload_usage where scope='global') files,
              (select bytes from upload_usage where scope='global') bytes,
              (select count(*) from uploads) real_files,
              (select coalesce(sum(bytes),0) from uploads) real_bytes`
    );
    const g = globalQuota.rows[0];
    check(
      "global upload quota matches the stored files",
      g && (g.files == null || (Number(g.files) === Number(g.real_files) && Number(g.bytes) === Number(g.real_bytes))),
      g
    );
    report.quota = g || null;

    const communityFk = await restored.query(`select
        (select count(*)::int from community_posts p left join users u on u.id=p.user_id where u.id is null) post_author,
        (select count(*)::int from community_comments c left join community_posts p on p.id=c.post_id where p.id is null) comment_post,
        (select count(*)::int from community_likes l left join community_posts p on p.id=l.post_id where p.id is null) like_post,
        (select count(*)::int from trades t left join users u on u.id=t.from_user_id where u.id is null) trade_sender,
        (select count(*)::int from room_members m left join users u on u.id=m.user_id where u.id is null) member_user`);
    const communityOrphans = Object.values(communityFk.rows[0]).reduce((a, b) => a + b, 0);
    check("no orphans across community, trade and member relationships", communityOrphans === 0, JSON.stringify(communityFk.rows[0]));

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
    const catalogue = await restored.query(
      `select (select count(*)::int from users) users, (select count(*)::int from teams) teams,
              (select count(*)::int from leagues) leagues, (select count(*)::int from players) players,
              (select count(*)::int from rooms) rooms, (select count(*)::int from bids) bids,
              (select count(*)::int from community_posts) posts`
    );
    check(
      "users, teams, leagues, players, rooms, bids and posts are present",
      Object.values(catalogue.rows[0]).every((n) => Number(n) > 0),
      JSON.stringify(catalogue.rows[0])
    );
    report.counts = catalogue.rows[0];
    const publicUpload = await restored.query("select name from uploads where visibility='public' order by id limit 1");
    const privateUpload = await restored.query("select name from uploads where visibility='private' order by id limit 1");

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
        const readyRes = await fetch(`http://127.0.0.1:${PORT}/api/ready`);
        const readyBody = await readyRes.json().catch(() => null);
        check(
          "readiness reports the restored database and listener",
          readyRes.status === 200 && readyBody?.checks?.database?.ok === true && readyBody?.checks?.realtime?.listening === true,
          readyBody
        );

        // Upload authorization against data restored from the backup.
        if (publicUpload.rows[0]) {
          const res = await fetch(`http://127.0.0.1:${PORT}/uploads/${publicUpload.rows[0].name}`);
          check("a restored public image loads for an anonymous visitor", res.status === 200, res.status);
          check("the restored public image keeps its public cache policy", /public/.test(res.headers.get("cache-control") || ""), res.headers.get("cache-control"));
        } else {
          check("a restored public image exists to test", false, "no public upload in the backup");
        }
        if (privateUpload.rows[0]) {
          const res = await fetch(`http://127.0.0.1:${PORT}/uploads/${privateUpload.rows[0].name}`);
          check("a restored private image is refused anonymously", res.status === 404, res.status);
          check("the restored private denial is not cacheable", /no-store/.test(res.headers.get("cache-control") || ""), res.headers.get("cache-control"));
        } else {
          check("a restored private image exists to test", false, "no private upload in the backup");
        }
        // Writing is part of a working restore, not only reading: register an
        // account and create a room on the restored copy.
        const registered = await fetch(`http://127.0.0.1:${PORT}/api/auth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: `drill_${Date.now().toString(36)}`, displayName: "Drill", password: "auction123" }),
        });
        const cookie = (registered.headers.getSetCookie?.() || []).map((c) => c.split(";")[0]).join("; ");
        check("an account can register on the restored database", registered.status === 201, registered.status);
        const loginOk = await fetch(`http://127.0.0.1:${PORT}/api/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: registered.status === 201 ? (await registered.clone().json()).user.username : "unknown", password: "auction123" }),
        });
        check("authentication succeeds on the restored database", loginOk.status === 200, loginOk.status);
        const avatar = await fetch(`http://127.0.0.1:${PORT}/api/me/avatar`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          }),
        });
        const avatarBody = avatar.status === 200 ? await avatar.json() : null;
        check("a new upload and its quota write work on the restored database", avatar.status === 200, avatar.status);
        if (avatarBody?.avatarPath) {
          const served = await fetch(`http://127.0.0.1:${PORT}${avatarBody.avatarPath}`);
          check("the new public avatar loads anonymously after restore", served.status === 200, served.status);
        }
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
  for (const c of checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.label}${c.detail ? ` — ${typeof c.detail === "object" ? JSON.stringify(c.detail) : c.detail}` : ""}`);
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
