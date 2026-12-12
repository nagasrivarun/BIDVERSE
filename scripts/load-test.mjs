// BIDVERSE multiplayer load test.
//
// Starts two backend instances on one PostgreSQL database and drives them with
// simulated WebSocket clients (Node `ws`, not browsers). Rooms are real: real
// accounts, real bids, real tick handling, real cross-instance fan-out.
//
// Profiles run in ascending size. Each one measures what it can observe:
//   - WebSocket connections opened
//   - room frames delivered per second
//   - propagation latency: bid HTTP response -> frame at a spectator on the
//     *other* instance
//   - bid acceptance latency (HTTP)
//   - tick lag: the delay between a lot's `endsAt` and the pushed state change
//   - PostgreSQL backend connections and CPU (sum of /proc for postgres)
//   - instance RSS and CPU, error rate
//   - reconnect time for a dropped subscriber
// Then a deliberate database interruption measures how long bidding takes to
// recover. Nothing here is a browser test and no capacity is inferred beyond the
// numbers printed.
//
// Usage: node scripts/load-test.mjs [--quick] [--no-outage]
import fs from "node:fs";
import WebSocket from "ws";
import { Client } from "pg";
import { startServer, makeClient, sleep, randomSuffix } from "./lib/test-server.mjs";

const PORT_A = Number(process.env.LOAD_PORT_A || 3131);
const PORT_B = Number(process.env.LOAD_PORT_B || 3132);
const DATABASE_URL = process.env.DATABASE_URL || "postgres://bidverse:bidverse@127.0.0.1:54329/bidverse";
const QUICK = process.argv.includes("--quick");
const OUTAGE = !process.argv.includes("--no-outage");
const suffix = randomSuffix();
const TEAMS = ["mumbai", "chennai", "bengaluru", "kolkata", "punjab", "rajasthan", "hyderabad", "gujarat", "lucknow", "delhi"];

const profiles = [
  { name: "small", rooms: 4, participants: 5, spectators: 2, rounds: 5 },
  { name: "medium", rooms: 8, participants: 8, spectators: 3, rounds: 4 },
  // Cricket has ten franchises: the host holds one and nine others can join.
  { name: "large", rooms: 16, participants: 9, spectators: 4, rounds: 3 },
].filter((p, i) => !QUICK || i < 2);

const settings = {
  DATABASE_URL,
  ALLOW_DEV_LINKS: "1",
  // Deliberately generous: this run measures the realtime path, not the limiter.
  // Distributed limit behaviour has its own test (test-distributed).
  AUTH_RATE_LIMIT: "100000",
  RATE_LIMIT_SALT: suffix,
  AUTH_ACCOUNT_LIMIT: "100000",
  REGISTER_RATE_LIMIT: "100000",
  ROOM_CREATE_LIMIT: "100000",
  BID_RATE_LIMIT: "100000",
  CHAT_RATE_LIMIT: "100000",
  UPLOAD_RATE_LIMIT: "100000",
  PG_POOL_MAX: "20",
};

const tickHz = 100;
function procStat(pid) {
  try {
    const parts = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(" ");
    return { cpu: (Number(parts[13]) + Number(parts[14])) / tickHz, rssMb: rss(pid) };
  } catch {
    return { cpu: 0, rssMb: 0 };
  }
}
function rss(pid) {
  try {
    const match = /VmRSS:\s+(\d+) kB/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
    return match ? Math.round(Number(match[1]) / 1024) : 0;
  } catch {
    return 0;
  }
}
function postgresCpu() {
  let total = 0;
  try {
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        if (fs.readFileSync(`/proc/${entry}/comm`, "utf8").trim() !== "postgres") continue;
        const parts = fs.readFileSync(`/proc/${entry}/stat`, "utf8").split(" ");
        total += (Number(parts[13]) + Number(parts[14])) / tickHz;
      } catch {
        /* process disappeared */
      }
    }
  } catch {
    /* no /proc */
  }
  return total;
}

const pct = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(2));
};
const mean = (values) => (values.length ? Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(2)) : null);

let A = null;
let B = null;
let db = null;

function connect(base, cookie, onFrame) {
  const ws = new WebSocket(base.replace(/^http/, "ws") + "/ws", cookie ? { headers: { cookie } } : {});
  ws.frames = 0;
  ws.on("message", (raw) => {
    ws.frames += 1;
    try {
      onFrame(JSON.parse(String(raw)));
    } catch {
      /* ignore malformed frame */
    }
  });
  ws.on("error", () => {});
  return ws;
}
const opened = (ws) => new Promise((resolve, reject) => {
  if (ws.readyState === ws.OPEN) return resolve();
  ws.once("open", resolve);
  ws.once("error", reject);
});

const accounts = [];
let ipSeed = 0;
async function makeAccounts(count) {
  const batch = [];
  for (let i = 0; i < count; i += 1) {
    const index = accounts.length + i;
    const clientA = makeClient(A.base, `load${index}a`);
    const clientB = makeClient(B.base, `load${index}b`);
    batch.push(
      clientA
        .call("/api/auth/register", {
          method: "POST",
          headers: { "x-forwarded-for": `198.18.${(ipSeed % 200) + 1}.${index + 1}` },
          body: { username: `ld_${suffix}_${index}`, displayName: `Load ${index}`, password: "auction123" },
        })
        .then((res) => {
          if (res.status !== 201) throw new Error(`register ${index}: ${res.status} ${JSON.stringify(res.data)}`);
          clientB.cookie = clientA.cookie;
          accounts.push({ a: clientA, b: clientB });
        })
    );
  }
  await Promise.all(batch);
}

async function createRoom(host, index, participantCount) {
  const res = await host.a.call("/api/rooms", {
    method: "POST",
    body: {
      competition: "IPL 2027",
      auctionMode: "Practice Auction",
      team: TEAMS[0],
      visibility: "Private",
      bidTimer: 25,
      purse: 90,
      squadLimit: 6,
      minIncrement: 0.5,
    },
  });
  if (res.status !== 201) throw new Error(`create room ${index}: ${res.status} ${JSON.stringify(res.data)}`);
  return res.data.code;
}

async function runProfile(profile) {
  const { rooms: roomCount, participants, spectators, rounds } = profile;
  const needed = 1 + participants + spectators;
  if (accounts.length < needed) await makeAccounts(needed - accounts.length);
  const host = accounts[0];
  const bidders = accounts.slice(1, 1 + participants);
  const spectatorAccounts = accounts.slice(1 + participants, needed);

  const rooms = [];
  for (let i = 0; i < roomCount; i += 1) {
    const code = await createRoom(host, i, participants);
    const joins = [];
    bidders.forEach((client, j) => {
      const side = i % 2 === 0 ? client.b : client.a;
      joins.push(side.call("/api/rooms/join", { method: "POST", body: { code, team: TEAMS[j + 1] } }));
    });
    const joined = await Promise.all(joins);
    joined.forEach((r, j) => {
      if (r.status !== 200) throw new Error(`join room ${code} #${j}: ${r.status} ${JSON.stringify(r.data)}`);
    });
    rooms.push({ code, bids: [], pending: new Map(), frames: 0, byInstance: i % 2 === 0 ? "A" : "B" });
  }
  const started = await Promise.all(rooms.map((room) => host.a.call(`/api/rooms/${room.code}/start`, { method: "POST", body: {} })));
  started.forEach((r, i) => {
    if (r.status !== 200) throw new Error(`start ${rooms[i].code}: ${r.status} ${JSON.stringify(r.data)}`);
  });

  // Spectators: at least one per instance per room, so cross-instance fan-out is always observed.
  const sockets = [];
  for (const room of rooms) {
    const watchers = {};
    // Spectators must join with the spectator role, exactly as the UI does.
    const spectateJoins = await Promise.all(
      spectatorAccounts.slice(0, Math.max(2, spectators)).map((client, s) =>
        client[s % 2 === 0 ? "a" : "b"].call("/api/rooms/join", { method: "POST", body: { code: room.code, spectate: true } })
      )
    );
    spectateJoins.forEach((r) => {
      if (r.status !== 200) throw new Error(`spectate ${room.code}: ${r.status} ${JSON.stringify(r.data)}`);
    });
    for (let s = 0; s < Math.max(2, spectators); s += 1) {
      const instance = s % 2 === 0 ? "A" : "B";
      const client = spectatorAccounts[s % spectatorAccounts.length];
      const ws = connect(instance === "A" ? A.base : B.base, client.a.cookie, (frame) => {
        if (frame.type !== "room") return;
        room.frames += 1;
        const bid = frame.state.auction.currentBid;
        const waiting = room.pending.get(bid);
        if (waiting && waiting.target === instance) {
          room.pending.delete(bid);
          waiting.done(Number(process.hrtime.bigint() - waiting.t0) / 1e6);
        }
      });
      watchers[instance] = ws;
      sockets.push(ws);
      await opened(ws);
      ws.send(JSON.stringify({ type: "subscribe", code: room.code }));
    }
    room.watchers = watchers;
  }
  // Bidders also subscribe, because real participants do.
  for (let i = 0; i < rooms.length; i += 1) {
    const room = rooms[i];
    const ws = connect(i % 2 === 0 ? B.base : A.base, bidders[0].a.cookie, () => {});
    sockets.push(ws);
    await opened(ws);
    ws.send(JSON.stringify({ type: "subscribe", code: room.code }));
  }
  await sleep(1000);

  const dbBefore = await db.query("select count(*)::int n from pg_stat_activity where datname=current_database()");
  const cpuBefore = { A: procStat(A.pid), B: procStat(B.pid), pg: postgresCpu() };
  const wallStart = Date.now();
  const bidLatency = [];
  const propagation = [];
  let errors = 0;
  let bidsSent = 0;

  await Promise.all(
    rooms.map(async (room) => {
      let state = (await host.a.call(`/api/rooms/${room.code}`)).data;
      if (!state?.auction) throw new Error(`room ${room.code} snapshot missing auction: ${JSON.stringify(state)}`);
      for (let round = 0; round < rounds; round += 1) {
        for (let b = 0; b < bidders.length; b += 1) {
          if (state.auction.nextMin == null) return;
          const amount = state.auction.nextMin;
          const instance = (round + b) % 2 === 0 ? "A" : "B";
          const target = instance === "A" ? "B" : "A";
          const prop = new Promise((resolve) => {
            const timer = setTimeout(() => {
              room.pending.delete(amount);
              resolve(null);
            }, 5000);
            room.pending.set(amount, {
              target,
              t0: process.hrtime.bigint(),
              done: (ms) => {
                clearTimeout(timer);
                resolve(ms);
              },
            });
          });
          const t0 = process.hrtime.bigint();
          const res = await bidders[b][instance === "A" ? "a" : "b"].call(`/api/rooms/${room.code}/bid`, { method: "POST", body: { amount } });
          const elapsed = Number(process.hrtime.bigint() - t0) / 1e6;
          bidsSent += 1;
          if (res.status === 200) {
            bidLatency.push(elapsed);
            const propagated = await prop;
            if (propagated != null) propagation.push(propagated);
            // The bid response carries the accepted amount and the next minimum,
            // not a whole snapshot, so only those two fields are updated here.
            state.auction.currentBid = res.data.bid;
            state.auction.nextMin = res.data.nextMin;
          } else {
            errors += 1;
            const waiting = room.pending.get(amount);
            room.pending.delete(amount);
            if (waiting) waiting.done(null);
            if (res.status >= 500) return;
            state = (await host.a.call(`/api/rooms/${room.code}`)).data;
            if (!state?.auction || state.auction.nextMin == null) return;
          }
        }
      }
    })
  );

  const wallMs = Math.max(1, Date.now() - wallStart);
  const cpuAfter = { A: procStat(A.pid), B: procStat(B.pid), pg: postgresCpu() };
  const dbAfter = await db.query("select count(*)::int n from pg_stat_activity where datname=current_database()");
  const frames = rooms.reduce((sum, room) => sum + room.frames, 0);
  const wsCount = sockets.filter((ws) => ws.readyState === ws.OPEN).length;

  // Reconnect: drop one spectator and time the next room frame after resubscribing.
  const sample = rooms[0];
  const instance = "A";
  const observer = sample.watchers[instance];
  observer.close();
  await sleep(100);
  const replacement = connect(A.base, spectatorAccounts[0].a.cookie, () => {});
  const reconnectStart = Date.now();
  await opened(replacement);
  replacement.send(JSON.stringify({ type: "subscribe", code: sample.code }));
  const reconnectMs = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 5000);
    replacement.once("message", () => {
      clearTimeout(timer);
      resolve(Date.now() - reconnectStart);
    });
  });
  sample.watchers[instance] = replacement;
  sockets.push(replacement);

  for (const ws of sockets) ws.close();
  await sleep(200);

  return {
    profile: profile.name,
    rooms: roomCount,
    participantsPerRoom: participants,
    spectatorsPerRoom: spectators,
    websocketConnections: wsCount,
    bidsSent,
    bidsAccepted: bidLatency.length,
    errors,
    errorRatePct: Number(((errors / Math.max(1, bidsSent)) * 100).toFixed(2)),
    durationMs: wallMs,
    bidsPerSecond: Number((bidsSent / (wallMs / 1000)).toFixed(1)),
    eventsDelivered: frames,
    eventsPerSecond: Number((frames / (wallMs / 1000)).toFixed(1)),
    bidLatencyMs: { p50: pct(bidLatency, 50), p95: pct(bidLatency, 95), max: pct(bidLatency, 100) },
    propagationMs: { p50: pct(propagation, 50), p95: pct(propagation, 95), max: pct(propagation, 100), samples: propagation.length },
    reconnectMs,
    dbConnections: { before: dbBefore.rows[0].n, after: dbAfter.rows[0].n },
    postgresCpuSeconds: Number((cpuAfter.pg - cpuBefore.pg).toFixed(2)),
    instanceCpuSeconds: { a: Number((cpuAfter.A.cpu - cpuBefore.A.cpu).toFixed(2)), b: Number((cpuAfter.B.cpu - cpuBefore.B.cpu).toFixed(2)) },
    instanceRssMb: { a: cpuAfter.A.rssMb, b: cpuAfter.B.rssMb },
  };
}

/** Tick lag: how late the pushed state change arrives relative to the lot's endsAt. */
async function measureTickLag() {
  if (accounts.length < 3) await makeAccounts(3 - accounts.length);
  const host = accounts[0];
  const bidders = accounts.slice(1, 3);
  const codes = [];
  for (let i = 0; i < 2; i += 1) {
    const res = await host.a.call("/api/rooms", {
      method: "POST",
      body: {
        competition: "IPL 2027",
        auctionMode: "Practice Auction",
        team: TEAMS[0],
        visibility: "Private",
        bidTimer: 5,
        purse: 90,
        squadLimit: 6,
        minIncrement: 0.5,
      },
    });
    if (res.status !== 201) throw new Error(`tick room: ${res.status}`);
    codes.push(res.data.code);
    const joins = await Promise.all(
      bidders.map((client, j) => client.b.call("/api/rooms/join", { method: "POST", body: { code: res.data.code, team: TEAMS[j + 1] } }))
    );
    joins.forEach((r) => {
      if (r.status !== 200) throw new Error(`tick join: ${r.status} ${JSON.stringify(r.data)}`);
    });
    await host.a.call(`/api/rooms/${codes[i]}/start`, { method: "POST", body: {} });
  }

  const lateness = [];
  for (const code of codes) {
    const snapshot = (await host.b.call(`/api/rooms/${code}`)).data;
    const endsAt = Date.parse(snapshot.auction.endsAt);
    const lotId = snapshot.auction.lotId;
    const ws = connect(B.base, host.b.cookie, () => {});
    await opened(ws);
    // The unambiguous transition is the next lot replacing this one: the state
    // that leaves bidding for good. Measured from this lot's endsAt, so it
    // includes the server's settle phase, not just the tick interval.
    const settled = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 15000);
      ws.on("message", (raw) => {
        try {
          const frame = JSON.parse(String(raw));
          if (frame.type !== "room") return;
          if (frame.state.auction.lotId !== lotId) {
            clearTimeout(timer);
            resolve(Date.now() - endsAt);
          }
        } catch {
          /* ignore */
        }
      });
    });
    ws.send(JSON.stringify({ type: "subscribe", code }));
    lateness.push(await settled);
    ws.close();
  }
  return {
    note: "delay from a 5 s lot's endsAt until the client received the next lot; includes the server settle phase (two lots, no bids)",
    samples: lateness.filter((v) => v != null),
    avgMs: mean(lateness.filter((v) => v != null)),
    maxMs: lateness.filter((v) => v != null).length ? Math.max(...lateness.filter((v) => v != null)) : null,
  };
}

/** Terminates every client backend of the app, then measures recovery. */
async function measureOutage() {
  if (accounts.length < 3) await makeAccounts(3 - accounts.length);
  const host = accounts[0];
  const bidder = accounts[1];
  const res = await host.a.call("/api/rooms", {
    method: "POST",
    body: {
      competition: "IPL 2027",
      auctionMode: "Practice Auction",
      team: TEAMS[0],
      visibility: "Private",
      bidTimer: 25,
      purse: 90,
      squadLimit: 6,
      minIncrement: 0.5,
    },
  });
  if (res.status !== 201) throw new Error(`outage room: ${res.status}`);
  const code = res.data.code;
  await bidder.b.call("/api/rooms/join", { method: "POST", body: { code, team: TEAMS[1] } });
  await host.a.call(`/api/rooms/${code}/start`, { method: "POST", body: {} });

  const killed = await db.query(
    "select pg_terminate_backend(pid) from pg_stat_activity where datname=current_database() and backend_type='client backend' and pid <> pg_backend_pid()"
  );
  const killAt = Date.now();
  let failures = 0;
  let recoveredAt = null;
  let state = null;
  for (let i = 0; i < 100 && recoveredAt == null; i += 1) {
    const attempt = await host.a.call(`/api/rooms/${code}`).catch(() => ({ status: 0, data: null }));
    if (attempt.status === 200) {
      state = attempt.data;
      recoveredAt = Date.now();
    } else {
      failures += 1;
      await sleep(100);
    }
  }
  let bidWorked = false;
  if (state) {
    const bid = await bidder.b.call(`/api/rooms/${code}/bid`, { method: "POST", body: { amount: state.auction.nextMin } });
    bidWorked = bid.status === 200;
  }
  // Give the LISTEN connection time to come back, then confirm a cross-instance push.
  await sleep(1000);
  const ws = connect(A.base, host.a.cookie, () => {});
  await opened(ws);
  ws.send(JSON.stringify({ type: "subscribe", code }));
  const pushAfterOutage = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 6000);
    ws.on("message", (raw) => {
      try {
        if (JSON.parse(String(raw)).type === "room") {
          clearTimeout(timer);
          resolve(true);
        }
      } catch {
        /* ignore */
      }
    });
    setTimeout(async () => {
      const snap = await host.a.call(`/api/rooms/${code}`).catch(() => null);
      if (snap?.status === 200) {
        await bidder.b.call(`/api/rooms/${code}/bid`, { method: "POST", body: { amount: snap.data.auction.nextMin } }).catch(() => null);
      }
    }, 1500);
  });
  ws.close();
  return {
    backendsTerminated: killed.rowCount,
    failedRequests: failures,
    recoveryMs: recoveredAt == null ? null : recoveredAt - killAt,
    bidAcceptedAfterRecovery: bidWorked,
    crossInstancePushAfterRecovery: pushAfterOutage,
  };
}

try {
  db = new Client({ connectionString: DATABASE_URL });
  await db.connect();
  [A, B] = await Promise.all([startServer("load-a", { ...settings, PORT: PORT_A }), startServer("load-b", { ...settings, PORT: PORT_B })]);
  console.log(`load test ${suffix}: a=${A.base} b=${B.base} postgres=${new URL(DATABASE_URL).host}`);

  const results = [];
  for (const profile of profiles) {
    const result = await runProfile(profile);
    results.push(result);
    console.log(`\n# ${profile.name}`);
    console.log(JSON.stringify(result, null, 2));
  }
  const tick = await measureTickLag();
  console.log(`\n# tick lag\n${JSON.stringify(tick, null, 2)}`);
  const outage = OUTAGE ? await measureOutage() : null;
  if (outage) console.log(`\n# database interruption\n${JSON.stringify(outage, null, 2)}`);

  const report = {
    startedAt: new Date().toISOString(),
    environment: {
      hosts: { a: A.base, b: B.base },
      database: new URL(DATABASE_URL).host,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      clients: "simulated Node ws clients (not browsers)",
      pgPoolMax: settings.PG_POOL_MAX,
    },
    profiles: results,
    tickLag: tick,
    databaseInterruption: outage,
  };
  const file = process.env.LOAD_REPORT || `/tmp/bidverse-load-${suffix}.json`;
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(`\nreport written to ${file}`);
} catch (e) {
  console.error("load test crashed:", e);
  process.exitCode = 1;
} finally {
  if (db) await db.end().catch(() => {});
  if (B) await B.stop().catch(() => {});
  if (A) await A.stop().catch(() => {});
}
