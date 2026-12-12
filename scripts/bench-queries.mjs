/**
 * Query benchmark for the hot paths. Run before and after a change and compare.
 * Usage: DATABASE_URL=... node scripts/bench-queries.mjs [label]
 *
 * It counts database round trips per call and reports p50/p95 wall time for the
 * queries that run on every room push, page load and bid.
 */
import { Client } from "pg";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DB_URL = process.env.DATABASE_URL || "postgres://bidverse:bidverse@127.0.0.1:54329/bidverse";
const label = process.argv[2] || "run";
const N = Number(process.env.BENCH_ITERATIONS || 40);

const state = (await import(path.join(ROOT, "server/state.js"))).default || (await import(path.join(ROOT, "server/state.js")));

let queries = 0;
const originalQuery = Client.prototype.query;
Client.prototype.query = function patched(...args) {
  queries += 1;
  return originalQuery.apply(this, args);
};

const pool = (await import(path.join(ROOT, "server/db.js"))).default;
const { Pool } = await import("pg");
const db = new Pool({ connectionString: DB_URL, max: 4 });

const pct = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};

async function time(fn, iterations = N) {
  const durations = [];
  for (let i = 0; i < iterations; i += 1) {
    const started = process.hrtime.bigint();
    await fn();
    durations.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  return {
    p50: Number(pct(durations, 50).toFixed(2)),
    p95: Number(pct(durations, 95).toFixed(2)),
    calls: iterations,
  };
}

const room = (
  await db.query(
    `select r.code, r.host_id, m.user_id, m.member_role
       from rooms r join room_members m on m.room_id=r.id
      where r.status in ('live','complete','paused')
      order by r.created_at desc, m.member_role limit 1`
  )
).rows[0];
if (!room) {
  console.error("no room with a member found; run the test suites first");
  process.exit(1);
}

const result = { label, room: room.code, iterations: N, measuredAt: new Date().toISOString() };

// Round trips per authoritative room snapshot (what every push does per viewer).
queries = 0;
await state.roomState(db, room.code, room.user_id);
result.roomStateQueries = queries;
result.roomState = await time(() => state.roomState(db, room.code, room.user_id), 20);

result.myTeams = await time(() => state.myTeams(db, room.user_id), 20);
result.leaderboard = await time(() => state.leaderboard(db, room.user_id), 20);
result.players = await time(() => state.players(db, { sport: "cricket", page: "1" }), 20);
result.home = await time(() => state.home(db), 20);
result.community = await time(async () => {
  const { default: community } = await import(path.join(ROOT, "server/community.js"));
  return community.overview(db, room.user_id);
}, 20);

// Session validation is on every authenticated request.
result.sessionLookup = await time(
  () => db.query("select u.id from sessions s join users u on u.id=s.user_id where s.token=$1 and s.expires_at > now()", ["bench-no-session"]),
  20
);

// EXPLAIN for the two queries most likely to scan.
const explains = {};
for (const [name, sql, params] of [
  ["playerCatalogue", "select id from players where sport=$1 order by base_price desc, name limit 9", ["cricket"]],
  ["roomLotsByBuyer", "select sum(price) from room_lots where room_id=$1 and buyer_id=$2 and status='sold'", [1, room.user_id]],
  ["roomSnapshotLots", "select id from room_lots where room_id=$1 order by position", [1]],
]) {
  const { rows } = await db.query(`explain (analyze, format json) ${sql}`, params).catch(() => ({ rows: [] }));
  explains[name] = rows[0]?.[0]?.["Plan"]?.["Total Runtime"] ?? null;
}
result.explainMs = explains;

console.log(JSON.stringify(result, null, 2));
await db.end();
process.exit(0);
