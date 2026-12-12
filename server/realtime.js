"use strict";
const crypto = require("node:crypto");
const { WebSocketServer } = require("ws");
const { parseCookies, COOKIE, hashSessionToken } = require("./auth");
const { roomState } = require("./state");
const { startListener, CHANNEL } = require("./bus");
const { log } = require("./log");
const metrics = require("./metrics");

let wss = null;
let poolRef = null;
let listener = null;
let pendingTimer = null;
const pending = new Set(); // room codes waiting for one coalesced broadcast

// Random per process. It only stops an instance from re-broadcasting its own
// NOTIFY (it already pushed to its local clients before publishing).
const INSTANCE_ID = crypto.randomBytes(8).toString("hex");

// Protocol heartbeat: how often every subscribed socket is revalidated against
// the database. Configurable so tests can exercise revocation quickly.
const REVALIDATE_MS = Math.max(200, Number(process.env.REALTIME_REVALIDATE_MS || 30000));

// Bounded memory of recently connected sessions, used only to count reconnects.
// It is never used for authorization.
const recentSessions = new Map();
const RECENT_SESSION_MS = 10 * 60 * 1000;

function noteSessionConnect(sessionHash) {
  if (!sessionHash) return false;
  const now = Date.now();
  if (recentSessions.size > 4000) {
    for (const [key, seen] of recentSessions) if (now - seen > RECENT_SESSION_MS) recentSessions.delete(key);
    if (recentSessions.size > 4000) recentSessions.clear();
  }
  const returning = recentSessions.has(sessionHash);
  recentSessions.set(sessionHash, now);
  return returning;
}

let wsCollectorRegistered = false;

// One query that proves the session is still valid *and* the socket may see the
// room. Used when a client asks for the room and on every protocol heartbeat, so
// a revoked session or a removed member stops receiving updates.
async function subscriptionValid(pool, userId, code, sessionHash) {
  const { rows } = await pool.query(
    `select r.code
       from rooms r
       join room_members m on m.room_id=r.id and m.user_id=$2
       join sessions s on s.user_id=$2 and s.token=$3 and s.expires_at > now()
      where r.code=$1`,
    [code, userId, sessionHash]
  );
  return rows.length > 0;
}

function attachRealtime(server, pool) {
  poolRef = pool;
  wss = new WebSocketServer({
    server,
    path: "/ws",
    // A room frame is a few kilobytes. Capping the frame protects memory before
    // and after authentication, and compression is off to avoid a CPU/zip-bomb
    // surface on untrusted input.
    maxPayload: 64 * 1024,
    perMessageDeflate: false,
  });
  if (!wsCollectorRegistered) {
    wsCollectorRegistered = true;
    metrics.collector("websockets", () => {
      metrics.set("bidverse_ws_connections_active", {}, wss ? wss.clients.size : 0);
    });
  }
  wss.on("connection", (ws, req) => {
    metrics.inc("bidverse_ws_connections_total", {});
    const token = parseCookies(req.headers.cookie)[COOKIE];
    ws.sessionHash = token ? hashSessionToken(token) : null;
    if (noteSessionConnect(ws.sessionHash)) metrics.inc("bidverse_ws_reconnects_total", {});
    ws.on("close", () => {
      metrics.inc("bidverse_ws_connections_closed_total", {});
    });
    ws.userId = null;
    ws.roomCode = null;
    ws.roomRev = null;
    ws.lastSentRev = null;
    ws.isAlive = true;
    ws.lastSubscribeAt = 0;
    ws.on("pong", () => (ws.isAlive = true));
    ws.on("error", () => {});

    const queue = [];
    const send = (payload) => {
      if (ws.readyState !== 1) return;
      try {
        ws.send(JSON.stringify(payload));
      } catch {
        /* the socket is already going away */
      }
    };
    const handleSubscribe = async (code) => {
      const now = Date.now();
      // A repeated subscribe for the room we already follow is answered with the
      // cached confirmation instead of another database round trip.
      if (ws.roomCode === code && now - ws.lastSubscribeAt < 5000) {
        send({ type: "subscribed", code });
        return;
      }
      ws.lastSubscribeAt = now;
      if (!(await subscriptionValid(pool, ws.userId, code, ws.sessionHash))) {
        ws.roomCode = null;
        ws.roomRev = null;
        send({ type: "error", message: "Join this room to receive updates", code });
        return;
      }
      ws.roomCode = code;
      send({ type: "subscribed", code });
      try {
        const state = await roomState(pool, ws.roomCode, ws.userId);
        ws.roomRev = state.rev;
        ws.lastSentRev = state.rev;
        send({ type: "room", state, rev: state.rev });
      } catch (e) {
        send({ type: "error", message: e.message, code });
      }
    };

    const handleMessage = async (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== "string") return;
      if (msg.type === "ping") {
        // Application-level heartbeat. It reports liveness and the room version
        // the server holds, so a client can tell that it missed a notification.
        // It never changes auction state and carries no private data.
        let rev = null;
        if (ws.roomCode) {
          try {
            const { rows } = await pool.query("select rev from rooms where code=$1", [ws.roomCode]);
            if (rows[0]) rev = Number(rows[0].rev);
          } catch {
            /* a version lookup failure must not close a healthy socket */
          }
        }
        send({ type: "pong", t: Date.now(), rev });
        return;
      }
      if (msg.type === "unsubscribe") {
        ws.roomCode = null;
        ws.roomRev = null;
        send({ type: "unsubscribed" });
        return;
      }
      if (msg.type !== "subscribe" || typeof msg.code !== "string") return;
      const code = msg.code.trim().toUpperCase();
      if (!/^[A-Z0-9]{4,10}$/.test(code)) {
        send({ type: "error", message: "Invalid room code" });
        return;
      }
      await handleSubscribe(code);
    };

    ws.on("message", (raw) => {
      if (!ws.userId) {
        // Messages that arrive before the session check settles are queued, but
        // the queue is bounded: an unauthenticated flood must not grow memory.
        if (queue.length >= 16) {
          metrics.inc("bidverse_ws_connection_failures_total", { reason: "flood" });
          try {
            ws.close(1009, "Too many messages before authentication");
          } catch {
            /* already closing */
          }
          return;
        }
        queue.push(raw);
        return;
      }
      handleMessage(raw).catch(() => {});
    });

    (async () => {
      let user = null;
      if (ws.sessionHash) {
        const { rows } = await pool.query(
          "select u.id from sessions s join users u on u.id=s.user_id where s.token=$1 and s.expires_at > now()",
          [ws.sessionHash]
        );
        user = rows[0] || null;
      }
      if (!user) {
        metrics.inc("bidverse_ws_connection_failures_total", { reason: "unauthorized" });
        try {
          ws.close(4001, "Unauthorized");
        } catch {
          /* already closed */
        }
        return;
      }
      ws.userId = user.id;
      for (const raw of queue.splice(0)) handleMessage(raw).catch(() => {});
    })().catch(() => {
      metrics.inc("bidverse_ws_connection_failures_total", { reason: "error" });
      ws.close(1011, "Server error");
    });
  });

  // Protocol heartbeat: terminate connections whose pong never came back, and
  // revalidate session + membership for every subscribed socket. This is what
  // stops a removed member or a logged-out session from keeping a live feed.
  let revalidating = false;
  const heartbeat = setInterval(async () => {
    // A slow database must not let heartbeat passes overlap and pile up queries.
    if (revalidating) return;
    revalidating = true;
    try {
      for (const ws of wss ? wss.clients : []) {
        if (ws.isAlive === false) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        try {
          ws.ping();
        } catch {
          /* ignore a socket that closed mid-loop */
        }
        if (!ws.userId || !ws.roomCode) continue;
        try {
          if (!(await subscriptionValid(pool, ws.userId, ws.roomCode, ws.sessionHash))) {
            ws.roomCode = null;
            ws.roomRev = null;
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({ type: "revoked", message: "Your access to this room ended" }));
            }
            ws.terminate();
          }
        } catch {
          /* a database hiccup must not kill a healthy subscriber */
        }
      }
    } finally {
      revalidating = false;
    }
  }, REVALIDATE_MS);
  wss.on("close", () => clearInterval(heartbeat));
  return wss;
}

/**
 * Rebuild and send the authoritative room state to every local socket
 * subscribed to `code`. State is rebuilt per viewer because a manager and a
 * spectator see different purses and permissions; a viewer whose membership
 * disappeared is told so instead of being left with a silent, stale feed.
 *
 * No-op when this instance has no subscriber for the room, which is the normal
 * case on an instance that only received the notification.
 */
async function broadcast(pool, code) {
  if (!wss) return 0;
  let sent = 0;
  for (const ws of wss.clients) {
    if (ws.readyState !== 1 || ws.roomCode !== code || !ws.userId) continue;
    try {
      // The version always comes from the snapshot itself, never from the
      // notification payload, so a forged or duplicated payload can never move
      // a client's version line.
      const state = await roomState(pool, code, ws.userId);
      if (ws.lastSentRev === state.rev) continue; // nothing changed: no duplicate snapshot
      ws.roomRev = state.rev;
      ws.lastSentRev = state.rev;
      ws.send(JSON.stringify({ type: "room", state, rev: state.rev }));
      metrics.inc("bidverse_ws_room_pushes_total", {});
      sent += 1;
    } catch (e) {
      if (e && e.status === 403) {
        ws.roomCode = null;
        ws.roomRev = null;
        ws.lastSentRev = null;
        try {
          ws.send(JSON.stringify({ type: "revoked", message: "Your access to this room ended" }));
          ws.close(4003, "Access revoked");
        } catch {
          /* already closed */
        }
      }
      /* otherwise the room may have been deleted while the query ran */
    }
  }
  return sent;
}

/**
 * Bumped by every room mutation. `rev` is stored on the room row, so it survives
 * restarts and is shared by every instance. A missing room means the room was
 * deleted: there is nobody left to push to.
 */
async function bumpVersion(pool, code) {
  const { rows } = await pool.query("update rooms set rev = rev + 1 where code=$1 returning rev", [code]);
  if (!rows.length) return null;
  return Number(rows[0].rev);
}

// A burst (bid + timer resolution + trade answer in the same tick) becomes one
// burst of pushes, not one push per notification.
function enqueueBroadcast(code) {
  pending.add(code);
  if (pendingTimer) return;
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    const batch = [...pending];
    pending.clear();
    for (const roomCode of batch) {
      broadcast(poolRef, roomCode).catch(() => {});
    }
  }, 25);
  if (pendingTimer.unref) pendingTimer.unref();
}

/**
 * Publish a room change. Order of work matters:
 *   1. bump the persisted version (this is what makes a lost notification visible)
 *   2. push to this instance's own clients immediately (low latency)
 *   3. NOTIFY so every other instance pushes to its clients
 * A failed NOTIFY is not an error for the caller: the next heartbeat reports the
 * newer version and clients resynchronise.
 */
async function notifyRoom(pool, code) {
  let rev = null;
  try {
    rev = await bumpVersion(pool, code);
  } catch (e) {
    log.error("room_version_bump_failed", { errorCategory: "database", errorMessage: String(e.message || "").slice(0, 300) });
  }
  if (rev === null) return;
  await broadcast(pool, code);
  try {
    await pool.query("select pg_notify($1, $2)", [
      CHANNEL,
      JSON.stringify({ code, rev, origin: INSTANCE_ID }),
    ]);
  } catch (e) {
    metrics.inc("bidverse_bus_publish_failures_total", {});
    log.error("room_notification_failed", { errorCategory: "notification", errorMessage: String(e.message || "").slice(0, 300) });
  }
}

/**
 * Repush every room this instance currently has subscribers for. Runs after the
 * LISTEN connection is established (including after a reconnect), so a change
 * made while the listener was down is repaired without waiting for the client
 * heartbeat.
 */
async function resyncLocalRooms(reason) {
  if (!wss || !poolRef) return;
  const codes = new Set();
  for (const ws of wss.clients) if (ws.readyState === 1 && ws.roomCode) codes.add(ws.roomCode);
  for (const code of codes) {
    try {
      const { rows } = await poolRef.query("select rev from rooms where code=$1", [code]);
      if (!rows.length) continue;
      await broadcast(poolRef, code);
    } catch (e) {
      log.error("realtime_resync_failed", { errorCategory: "notification", errorMessage: String(e.message || "").slice(0, 300) });
    }
  }
  if (codes.size) {
    metrics.inc("bidverse_realtime_resync_total", {});
    log.info("realtime_resynced", { rooms: codes.size, reason });
  }
}

/** Starts the cross-instance listener. Safe to call once per process. */
function startRealtimeBus(pool, connection) {
  if (listener || !connection) return null;
  poolRef = pool;
  listener = startListener({
    connection,
    label: `bidverse-bus:${process.env.PORT || 3000}`,
    onReady: () => resyncLocalRooms("listener connect"),
    onRoom: (code, rev, origin) => {
      // Our own change was already pushed locally before publishing.
      if (origin === INSTANCE_ID) return;
      // The payload version is only a hint; the snapshot below is authoritative.
      void rev;
      enqueueBroadcast(code);
    },
  });
  return listener;
}

function busStatus() {
  return { channel: CHANNEL, listening: Boolean(listener && listener.isConnected()) };
}

async function closeRealtime() {
  if (pendingTimer) clearTimeout(pendingTimer);
  pendingTimer = null;
  pending.clear();
  const stopping = listener;
  listener = null;
  if (stopping) await stopping.stop();
  if (!wss) return;
  const server = wss;
  wss = null;
  await new Promise((resolve) => {
    for (const ws of server.clients) {
      try {
        ws.terminate();
      } catch {
        /* already closed */
      }
    }
    server.close(() => resolve());
  });
}

module.exports = {
  attachRealtime,
  notifyRoom,
  startRealtimeBus,
  busStatus,
  closeRealtime,
  resyncLocalRooms,
};
