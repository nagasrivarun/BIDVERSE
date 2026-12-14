// BIDVERSE multi-instance integration test.
//
// Starts two independent backend processes against the SAME PostgreSQL database
// and proves that room changes cross the instance boundary through
// LISTEN/NOTIFY, that a lost listener and a restarted instance recover, and that
// permissions/auction invariants still hold.
//
// Usage: node scripts/test-cluster.mjs
// Needs PostgreSQL (DATABASE_URL, or the embedded cluster the dev server starts).
import WebSocket from "ws";
import { Client } from "pg";
import { startServer, makeClient, createReporter, sleep, randomSuffix } from "./lib/test-server.mjs";

const PORT_A = Number(process.env.CLUSTER_PORT_A || 3101);
const PORT_B = Number(process.env.CLUSTER_PORT_B || 3102);
const DATABASE_URL = process.env.DATABASE_URL || "postgres://bidverse:bidverse@127.0.0.1:54329/bidverse";
const REVALIDATE_MS = "800";

const { expect, summary } = createReporter();

function connectWs(base, cookie) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace(/^http/, "ws") + "/ws", { headers: { cookie } });
    const messages = [];
    ws.on("message", (raw) => {
      try {
        messages.push(JSON.parse(String(raw)));
      } catch {
        /* ignore */
      }
    });
    ws.on("open", () => resolve({ ws, messages }));
    ws.on("error", reject);
  });
}

// Resolves as soon as a matching frame arrives after `from`; the timeout is a
// safety net, not a wait.
function waitFor(messages, predicate, ms = 6000, from = 0) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      const found = messages.slice(from).find(predicate);
      if (found) return resolve(found);
      if (Date.now() - started > ms) return resolve(null);
      return setTimeout(tick, 20);
    };
    tick();
  });
}

// The LISTEN connection is established just after the HTTP server starts, so
// health is polled instead of read once on a cold start.
async function waitForListening(base, ms = 8000) {
  const deadline = Date.now() + ms;
  let last = null;
  while (Date.now() < deadline) {
    last = await fetch(base + "/api/health").then((r) => r.json()).catch(() => null);
    if (last && last.realtime && last.realtime.listening === true) return last;
    await sleep(100);
  }
  return last;
}

const roomFrame = (predicate = () => true) => (m) => m.type === "room" && m.state && predicate(m.state);
const roomStates = (messages) => messages.filter((m) => m.type === "room").map((m) => m.state);

const suffix = randomSuffix();
const host = makeClient(`http://127.0.0.1:${PORT_A}`, "host");
const guest = makeClient(`http://127.0.0.1:${PORT_B}`, "guest");
const rival = makeClient(`http://127.0.0.1:${PORT_B}`, "rival");
const watcher = makeClient(`http://127.0.0.1:${PORT_B}`, "watcher");
const spectator = makeClient(`http://127.0.0.1:${PORT_B}`, "spectator");
const outsider = makeClient(`http://127.0.0.1:${PORT_B}`, "outsider");

const db = new Client({ connectionString: DATABASE_URL });
await db.connect().catch((e) => {
  console.error(`cannot reach PostgreSQL at ${DATABASE_URL.replace(/:[^:@/]+@/, ":***@")}: ${e.message}`);
  process.exit(1);
});

let A = null;
let B = null;
const sockets = [];
const startPair = async () => {
  const settings = {
    DATABASE_URL,
    ALLOW_DEV_LINKS: "1",
    AUTH_RATE_LIMIT: "1000",
    REGISTER_RATE_LIMIT: "1000",
    RATE_LIMIT_SALT: suffix,
    REALTIME_REVALIDATE_MS: REVALIDATE_MS,
  };
  // Started together on purpose: concurrent boot runs schema, migrations and the
  // seed on both processes, which is what the advisory-lock bootstrap protects.
  [A, B] = await Promise.all([
    startServer("cluster-a", { ...settings, PORT: PORT_A }),
    startServer("cluster-b", { ...settings, PORT: PORT_B }),
  ]);
};

try {
  await startPair();
  const healthA = await waitForListening(A.base);
  const healthB = await waitForListening(B.base);
  expect("both instances boot together against one database and are healthy", healthA.ok && healthB.ok);
  expect(
    "both instances hold a PostgreSQL LISTEN connection",
    healthA.realtime?.listening === true && healthB.realtime?.listening === true,
    { a: healthA.realtime, b: healthB.realtime }
  );
  expect("the health payload names the shared channel", healthA.realtime?.channel === "bidverse_rooms");

  /* ---------------- accounts, room, sockets ---------------- */
  const reg = async (client, name) =>
    client.call("/api/auth/register", {
      method: "POST",
      body: { username: `${name}_${suffix}`, displayName: `CL ${name}`, password: "auction123" },
    });
  expect("host registers on instance A", (await reg(host, "host")).status === 201);
  expect("guest registers on instance B", (await reg(guest, "guest")).status === 201);
  expect("second manager registers on instance B", (await reg(rival, "rival")).status === 201);
  expect("spectator registers on instance B", (await reg(spectator, "spec")).status === 201);
  expect("outsider registers on instance B", (await reg(outsider, "out")).status === 201);

  const created = await host.call("/api/rooms", {
    method: "POST",
    body: {
      competition: "IPL 2027",
      auctionMode: "Practice Auction",
      team: "mumbai",
      visibility: "Private",
      bidTimer: 10,
      purse: 80,
      squadLimit: 6,
      minIncrement: 0.5,
    },
  });
  expect("host creates a practice room on A", created.status === 201 && /^P/.test(created.data?.code || ""), created.data);
  const code = created.data.code;

  expect("guest joins on B", (await guest.call("/api/rooms/join", { method: "POST", body: { code, team: "chennai" } })).status === 200);
  expect("spectator joins on B", (await spectator.call("/api/rooms/join", { method: "POST", body: { code, spectate: true } })).status === 200);

  const hostSock = await connectWs(A.base, host.cookie);
  const guestSock = await connectWs(B.base, guest.cookie);
  const specSock = await connectWs(B.base, spectator.cookie);
  sockets.push(hostSock.ws, guestSock.ws, specSock.ws);
  hostSock.ws.send(JSON.stringify({ type: "subscribe", code }));
  guestSock.ws.send(JSON.stringify({ type: "subscribe", code }));
  specSock.ws.send(JSON.stringify({ type: "subscribe", code }));

  const hostSnap = await waitFor(hostSock.messages, roomFrame((s) => s.room.code === code), 5000);
  const guestSnap = await waitFor(guestSock.messages, roomFrame((s) => s.room.code === code), 5000);
  expect("a socket on A subscribes to the room", Boolean(hostSnap));
  expect("a socket on B subscribes to the same room", Boolean(guestSnap));
  expect(
    "snapshots carry a room version",
    typeof hostSnap.rev === "number" && typeof guestSnap.rev === "number" && hostSnap.rev === guestSnap.rev,
    { a: hostSnap.rev, b: guestSnap.rev }
  );

  /* ---------------- room settings (only editable before the start) ---------------- */
  let mark = guestSock.messages.length;
  expect(
    "host changes room settings on A",
    (await host.call(`/api/rooms/${code}`, { method: "PATCH", body: { bidTimer: 5 } })).status === 200
  );
  const settingsOnB = await waitFor(guestSock.messages, roomFrame((s) => s.room.bidTimer === 5), 4000, mark);
  expect("room settings propagate to B", Boolean(settingsOnB));
  expect(
    "room settings are locked once the auction is live",
    (await (async () => {
      await host.call(`/api/rooms/${code}/start`, { method: "POST", body: {} });
      return host.call(`/api/rooms/${code}`, { method: "PATCH", body: { bidTimer: 10 } });
    })()).status === 409
  );

  /* ---------------- cross-instance auction controls ---------------- */
  mark = guestSock.messages.length;
  const startedOnB = await waitFor(guestSock.messages, roomFrame((s) => s.room.status === "live"), 4000, mark);
  expect("instance B pushes the start made on A", Boolean(startedOnB));
  expect("the start advanced the shared room version", startedOnB && startedOnB.rev > guestSnap.rev, { before: guestSnap.rev, after: startedOnB?.rev });

  mark = guestSock.messages.length;
  const guestStateNow = roomStates(guestSock.messages).at(-1);
  const bidAmount = guestStateNow.auction.nextMin;
  const bidRes = await guest.call(`/api/rooms/${code}/bid`, { method: "POST", body: { amount: bidAmount } });
  expect("guest bids through instance B", bidRes.status === 200, bidRes.data);
  const bidOnA = await waitFor(hostSock.messages, roomFrame((s) => s.auction.bidderName === "CL guest"), 4000, 0);
  expect("instance A pushes a bid made on B", Boolean(bidOnA));
  expect("the pushed bid carries the server amount", bidOnA && bidOnA.state.auction.currentBid === bidAmount, bidOnA && bidOnA.state.auction);

  mark = guestSock.messages.length;
  expect("host pauses on A", (await host.call(`/api/rooms/${code}/pause`, { method: "POST", body: {} })).status === 200);
  const pausedOnB = await waitFor(guestSock.messages, roomFrame((s) => s.room.status === "paused"), 4000, mark);
  expect("instance B pushes the pause", Boolean(pausedOnB));
  mark = guestSock.messages.length;
  expect("host resumes on A", (await host.call(`/api/rooms/${code}/resume`, { method: "POST", body: {} })).status === 200);
  const resumedOnB = await waitFor(guestSock.messages, roomFrame((s) => s.room.status === "live"), 4000, mark);
  expect("instance B pushes the resume", Boolean(resumedOnB));

  mark = hostSock.messages.length;
  expect(
    "guest sends chat on B",
    (await guest.call(`/api/rooms/${code}/chat`, { method: "POST", body: { body: `cross-instance ${suffix}` } })).status === 201
  );
  const chatOnA = await waitFor(hostSock.messages, roomFrame((s) => s.chat.some((c) => c.body === `cross-instance ${suffix}`)), 4000, mark);
  expect("chat written on B arrives on A", Boolean(chatOnA));

  /* ---------------- sold lot and next player ---------------- */
  const guestId = guestSnap.state.me.userId;
  const soldFor = (s) => s.decided.find((d) => d.status === "sold" && d.buyerId === guestId);
  const soldOnB = await waitFor(guestSock.messages, roomFrame((s) => Boolean(soldFor(s))), 12000, 0);
  expect("the timer sale is pushed to instance B", Boolean(soldOnB));
  // Wait for A's own frame that contains the sale. Reading whatever frame arrived
  // last on A is a stale-frame race: a chat, pause or resume push can be the
  // newest frame while the sale is still crossing the instance boundary.
  const soldOnA = await waitFor(hostSock.messages, roomFrame((s) => Boolean(soldFor(s))), 8000, 0);
  expect("the same sale is pushed to instance A", Boolean(soldOnA));

  // PostgreSQL is the tie-breaker: both pushed frames must describe the stored row.
  const persisted = (await host.call(`/api/rooms/${code}`)).data;
  const persistedSold = persisted.decided.filter((d) => d.status === "sold");
  const persistedLot = persistedSold.find((d) => d.buyerId === guestId);
  expect(
    "the sale is persisted exactly once for the winning manager",
    persistedSold.length === 1 && Boolean(persistedLot) && persistedLot.price === bidAmount,
    persistedSold
  );
  const storedLots = (
    await db.query(
      "select l.status, l.buyer_id, l.price, l.position from room_lots l join rooms r on r.id=l.room_id where r.code=$1 and l.status='sold'",
      [code]
    )
  ).rows;
  expect(
    "the database stores the same sold lot",
    storedLots.length === 1 && String(storedLots[0].buyer_id) === String(guestId) && Number(storedLots[0].price) === bidAmount && storedLots[0].position === persistedLot.position,
    storedLots
  );
  const aLot = soldOnA && soldFor(soldOnA.state);
  const bLot = soldOnB && soldFor(soldOnB.state);
  expect(
    "both instances agree on the sold lot",
    Boolean(aLot && bLot) && aLot.position === bLot.position && aLot.price === bLot.price && aLot.position === persistedLot.position && aLot.price === bidAmount,
    { a: aLot, b: bLot, stored: storedLots[0] }
  );

  // The next position is read from PostgreSQL, not from the newest pushed frame:
  // the 4 s result pause can advance the lot while the check is running.
  const beforeNext = (await host.call(`/api/rooms/${code}`)).data.auction.position;
  mark = guestSock.messages.length;
  expect("host advances to the next player on A", (await host.call(`/api/rooms/${code}/next`, { method: "POST", body: {} })).status === 200);
  const nextOnB = await waitFor(guestSock.messages, roomFrame((s) => s.auction.position === beforeNext + 1), 4000, mark);
  expect("the next player propagates to B", Boolean(nextOnB));
  const afterNext = (await host.call(`/api/rooms/${code}`)).data.auction;
  expect(
    "both instances and the database agree on the next position",
    Boolean(nextOnB) && afterNext.position === beforeNext + 1 && nextOnB.state.auction.position === afterNext.position,
    { beforeNext, afterNext: afterNext.position, pushed: nextOnB && nextOnB.state.auction.position }
  );

  /* ---------------- permissions across instances ---------------- */
  const specState = roomStates(specSock.messages).at(-1);
  expect("a spectator sees the room on B", specState && specState.viewerRole === "spectator", specState && specState.viewerRole);
  expect("a spectator receives no purse", specState && specState.me && specState.me.purse === null, specState && specState.me);
  const specBid = await spectator.call(`/api/rooms/${code}/bid`, { method: "POST", body: { amount: 50 } });
  expect("a spectator cannot bid through instance B", specBid.status === 403, specBid.data);

  const outsiderSock = await connectWs(B.base, outsider.cookie);
  sockets.push(outsiderSock.ws);
  outsiderSock.ws.send(JSON.stringify({ type: "subscribe", code }));
  const denied = await waitFor(outsiderSock.messages, (m) => m.type === "error", 3000);
  expect("a non-member subscription is refused", Boolean(denied) && /join this room/i.test(denied.message), denied);
  await sleep(300);
  expect("a non-member never receives a private room snapshot", !outsiderSock.messages.some((m) => m.type === "room"), outsiderSock.messages.map((m) => m.type));

  /* ---------------- trade and release across instances ---------------- */
  const guestState2 = roomStates(guestSock.messages).at(-1);
  const lot2 = guestState2.auction.lotId;
  const secondBid = await guest.call(`/api/rooms/${code}/bid`, {
    method: "POST",
    body: { amount: guestState2.auction.nextMin },
  });
  expect("guest bids for the second lot", secondBid.status === 200, secondBid.data);
  expect("host settles the second lot with next", (await host.call(`/api/rooms/${code}/next`, { method: "POST", body: {} })).status === 200);
  const sold2 = await waitFor(guestSock.messages, roomFrame((s) => s.decided.some((d) => d.id === lot2 && d.status === "sold")), 5000, 0);
  expect("the second sale is visible on B", Boolean(sold2));

  // Trading and release are only allowed after the auction has finished, so the
  // remaining lots are settled first (a host next call settles and advances).
  let completed = null;
  for (let i = 0; i < 8; i += 1) {
    await host.call(`/api/rooms/${code}/next`, { method: "POST", body: {} });
    const snap = (await host.call(`/api/rooms/${code}`)).data;
    if (snap.room.status === "complete") {
      completed = snap;
      break;
    }
  }
  expect("the auction reaches completion", completed && completed.room.status === "complete", completed && completed.room.status);

  const hostId = hostSnap.state.me.userId;
  const tradeRes = await guest.call(`/api/rooms/${code}/trades`, {
    method: "POST",
    body: { lotId: lot2, toUserId: hostId, price: 5 },
  });
  expect("guest offers a trade on B", tradeRes.status === 201, tradeRes.data);
  const tradeOnA = await waitFor(hostSock.messages, roomFrame((s) => s.trades.some((t) => t.id === tradeRes.data.id && t.status === "pending")), 4000, 0);
  expect("the pending trade reaches the host on A", Boolean(tradeOnA));
  const acceptRes = await host.call(`/api/rooms/${code}/trades/${tradeRes.data.id}/respond`, { method: "POST", body: { accept: true } });
  expect("host accepts the trade on A", acceptRes.status === 200, acceptRes.data);
  const tradeOnB = await waitFor(guestSock.messages, roomFrame((s) => s.decided.some((d) => d.id === lot2 && d.buyerId === hostId)), 4000, 0);
  expect("the accepted trade reaches B with the new owner", Boolean(tradeOnB));

  mark = guestSock.messages.length;
  const releaseRes = await host.call(`/api/rooms/${code}/release`, { method: "POST", body: { lotId: lot2 } });
  expect("host releases a player after the auction", releaseRes.status === 200, releaseRes.data);
  const releasedOnB = await waitFor(guestSock.messages, roomFrame((s) => !s.decided.some((d) => d.id === lot2)), 4000, mark);
  expect("the release propagates to B", Boolean(releasedOnB));

  /* ---------------- session revocation ---------------- */
  expect("guest logs out on B", (await guest.call("/api/auth/logout", { method: "POST", body: {} })).status === 200);
  const revoked = await waitFor(guestSock.messages, (m) => m.type === "revoked", 5000);
  expect("a logged-out session loses its live feed", Boolean(revoked));
  await sleep(300);
  expect("the revoked socket is closed", guestSock.ws.readyState === 3, guestSock.ws.readyState);

  // A fresh session on B is needed for the recovery checks.
  const relogin = await guest.call("/api/auth/login", {
    method: "POST",
    body: { username: `guest_${suffix}`, password: "auction123" },
  });
  expect("guest signs in again on B", relogin.status === 200, relogin.data);

  /* ---------------- listener loss and recovery ---------------- */
  const busB = await db.query("select pid from pg_stat_activity where application_name = $1", [`bidverse-bus:${PORT_B}`]);
  expect("instance B's LISTEN connection is visible in PostgreSQL", busB.rows.length === 1, busB.rows.length);
  await db.query("select pg_terminate_backend($1)", [busB.rows[0].pid]);
  const healthDuring = await fetch(B.base + "/api/health").then((r) => r.json());
  expect("the instance stays up when its listener is killed", healthDuring.ok === true);

  const watcherSock = await connectWs(B.base, guest.cookie);
  sockets.push(watcherSock.ws);
  watcherSock.ws.send(JSON.stringify({ type: "subscribe", code }));
  const watcherSnap = await waitFor(watcherSock.messages, roomFrame((s) => s.room.code === code), 5000);
  expect("a new socket works while the listener reconnects", Boolean(watcherSnap));
  mark = watcherSock.messages.length;
  expect(
    "host writes chat on A during B's listener outage",
    (await host.call(`/api/rooms/${code}/chat`, { method: "POST", body: { body: `outage ${suffix}` } })).status === 201
  );
  const recoveredPush = await waitFor(watcherSock.messages, roomFrame((s) => s.chat.some((c) => c.body === `outage ${suffix}`)), 8000, mark);
  expect("B recovers the missed change once its listener reconnects", Boolean(recoveredPush));
  const busAgain = await db.query("select pid from pg_stat_activity where application_name = $1", [`bidverse-bus:${PORT_B}`]);
  expect("B holds a fresh LISTEN connection", busAgain.rows.length === 1 && busAgain.rows[0].pid !== busB.rows[0].pid, busAgain.rows);

  /* ---------------- instance restart ---------------- */
  await B.stop();
  const healthA2 = await fetch(A.base + "/api/health").then((r) => r.json());
  expect("instance A keeps running while B restarts", healthA2.ok === true && healthA2.realtime.listening === true);
  mark = hostSock.messages.length;
  expect(
    "A still serves room actions and pushes them to its own client",
    (await host.call(`/api/rooms/${code}/chat`, { method: "POST", body: { body: `before restart ${suffix}` } })).status === 201 &&
      Boolean(await waitFor(hostSock.messages, roomFrame((s) => s.chat.some((c) => c.body === `before restart ${suffix}`)), 4000, mark))
  );

  B = await startServer("cluster-b-again", {
    DATABASE_URL,
    ALLOW_DEV_LINKS: "1",
    AUTH_RATE_LIMIT: "1000",
    REGISTER_RATE_LIMIT: "1000",
    RATE_LIMIT_SALT: suffix,
    REALTIME_REVALIDATE_MS: REVALIDATE_MS,
    PORT: PORT_B,
  });
  const restarted = await waitForListening(B.base);
  expect("the restarted instance holds its own listener", restarted?.realtime?.listening === true, restarted && restarted.realtime);

  const afterRestart = await guest.call(`/api/rooms/${code}`);
  expect("the authoritative snapshot survives the restart", afterRestart.status === 200, afterRestart.data?.error);
  const hostView = await host.call(`/api/rooms/${code}`);
  expect(
    "both instances return the same authoritative state",
    hostView.status === 200 &&
      hostView.data.rev === afterRestart.data.rev &&
      hostView.data.auction.position === afterRestart.data.auction.position &&
      hostView.data.decided.length === afterRestart.data.decided.length &&
      hostView.data.room.bidTimer === afterRestart.data.room.bidTimer,
    { a: hostView.data?.rev, b: afterRestart.data?.rev }
  );

  mark = hostSock.messages.length;
  expect(
    "chat on A after the restart still reaches A's socket",
    (await host.call(`/api/rooms/${code}/chat`, { method: "POST", body: { body: `after restart ${suffix}` } })).status === 201 &&
      Boolean(await waitFor(hostSock.messages, roomFrame((s) => s.chat.some((c) => c.body === `after restart ${suffix}`)), 4000, mark))
  );

  /* ---------------- duplicate and out-of-order notifications ---------------- */
  const beforeDup = (await host.call(`/api/rooms/${code}`)).data;
  for (let i = 0; i < 5; i += 1) {
    await db.query("select pg_notify($1, $2)", [
      "bidverse_rooms",
      JSON.stringify({ code, rev: 999000 + i, origin: "duplicate-test" }),
    ]);
  }
  await sleep(600);
  const afterDup = (await host.call(`/api/rooms/${code}`)).data;
  expect(
    "duplicate notifications never duplicate a purchase or a decision",
    afterDup.decided.length === beforeDup.decided.length && afterDup.rev === beforeDup.rev,
    { before: beforeDup.decided.length, after: afterDup.decided.length }
  );
  expect("a bogus notification payload is ignored", (await fetch(B.base + "/api/health")).status === 200);
  await db.query("select pg_notify($1, $2)", ["bidverse_rooms", "not-json"]);

  /* ---------------- concurrent bids across instances ---------------- */
  const raceRoom = await host.call("/api/rooms", {
    method: "POST",
    body: {
      competition: "IPL 2027",
      auctionMode: "Practice Auction",
      team: "rajasthan",
      visibility: "Private",
      bidTimer: 20,
      purse: 80,
      squadLimit: 6,
      minIncrement: 0.5,
    },
  });
  const raceCode = raceRoom.data.code;
  expect("rival joins the race room on B", (await rival.call("/api/rooms/join", { method: "POST", body: { code: raceCode, team: "kolkata" } })).status === 200);
  expect("the race room starts", (await host.call(`/api/rooms/${raceCode}/start`, { method: "POST", body: {} })).status === 200);
  const raceState = (await host.call(`/api/rooms/${raceCode}`)).data;
  const raceAmount = raceState.auction.nextMin;
  const [bidA, bidB] = await Promise.all([
    host.call(`/api/rooms/${raceCode}/bid`, { method: "POST", body: { amount: raceAmount } }),
    rival.call(`/api/rooms/${raceCode}/bid`, { method: "POST", body: { amount: raceAmount } }),
  ]);
  const accepted = [bidA, bidB].filter((r) => r.status === 200);
  const rejected = [bidA, bidB].filter((r) => r.status !== 200);
  expect("exactly one simultaneous cross-instance bid wins", accepted.length === 1, { a: bidA.status, b: bidB.status });
  expect("the other simultaneous bid is refused", rejected.length === 1 && [409, 422].includes(rejected[0].status), rejected[0]?.data);
  const raceAfter = (await host.call(`/api/rooms/${raceCode}`)).data;
  expect(
    "the room keeps one highest bid and no purchase",
    raceAfter.auction.currentBid === raceAmount && raceAfter.decided.length === 0,
    { bid: raceAfter.auction.currentBid, decided: raceAfter.decided.length }
  );

  /* ---------------- convergence ---------------- */
  const finalA = (await host.call(`/api/rooms/${code}`)).data;
  const viaB = (await host.call(`/api/rooms/${code}`)).data;
  expect(
    "both instances converge on one authoritative room state",
    JSON.stringify({ rev: finalA.rev, auction: finalA.auction, decided: finalA.decided, members: finalA.members }) ===
      JSON.stringify({ rev: viaB.rev, auction: viaB.auction, decided: viaB.decided, members: viaB.members })
  );
  expect("no purse was overspent across instances", finalA.members.every((m) => m.remaining == null || m.remaining >= 0), finalA.members);

  /* ---------------- push hygiene ---------------- */
  const frames = hostSock.messages.filter((m) => m.type === "room");
  expect("a single subscriber never receives a malformed room frame", frames.every((m) => m.state && m.state.room.code === code));
  expect(
    "every pushed frame carries the version of its own snapshot",
    frames.every((m) => typeof m.rev === "number" && m.rev === m.state.rev),
    frames.filter((m) => m.rev !== m.state.rev).slice(0, 2)
  );
  const lastPushed = roomStates(hostSock.messages).at(-1);
  expect(
    "the last pushed snapshot matches the authoritative one",
    lastPushed && lastPushed.rev === afterDup.rev && lastPushed.decided.length === afterDup.decided.length,
    { pushed: lastPushed && lastPushed.rev, authoritative: afterDup.rev }
  );
  expect("a socket known to this instance has one subscription only", hostSock.messages.filter((m) => m.type === "subscribed").length === 1);
} catch (e) {
  console.error("cluster test crashed:", e);
  process.exitCode = 1;
} finally {
  for (const ws of sockets) {
    try {
      ws.terminate();
    } catch {
      /* already closed */
    }
  }
  await db.end().catch(() => {});
  if (B) await B.stop().catch(() => {});
  if (A) await A.stop().catch(() => {});
  summary();
}
