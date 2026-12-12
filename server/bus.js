"use strict";
const { Client } = require("pg");
const { log } = require("./log");
const metrics = require("./metrics");

// One NOTIFY channel carries room invalidations between backend instances.
const CHANNEL = "bidverse_rooms";

// A payload is only used as a hint: room code plus its persisted version. It is
// small, contains no user data and is validated before it is trusted.
const CODE_RE = /^[A-Z0-9]{4,10}$/;

/**
 * Listens on the PostgreSQL channel with a dedicated connection (LISTEN is
 * session state, so it cannot live in the query pool).
 *
 * NOTIFY is not a durable queue. A missed message is repaired by the room
 * version on every snapshot (clients compare it and fetch once when it diverges)
 * and by a full local resync whenever this connection comes back, which covers
 * the window in which the listener was down.
 */
function startListener({ connection, onRoom, onReady, label = "bus" }) {
  let client = null;
  let retry = null;
  let attempts = 0;
  let stopped = false;
  let connected = false;
  let everConnected = false;

  const schedule = () => {
    if (stopped || retry) return;
    const base = Math.min(10000, 500 * 2 ** Math.min(attempts, 4));
    const delay = Math.round(base * (0.5 + Math.random()));
    attempts += 1;
    retry = setTimeout(() => {
      retry = null;
      connect();
    }, delay);
    if (retry.unref) retry.unref();
  };

  async function connect() {
    if (stopped) return;
    const c = new Client({ ...connection, application_name: label });
    client = c;
    let ended = false;
    const fail = (err) => {
      if (ended) return;
      ended = true;
      connected = false;
      if (client === c) client = null;
      metrics.set("bidverse_bus_listener_connected", {}, 0);
      // Only log a real fault; a normal shutdown is not an error.
      if (err && !stopped) log.error("bus_listener_lost", { errorCategory: "notification", errorMessage: String(err.message || "").slice(0, 300) });
      try {
        c.end().catch(() => {});
      } catch {
        /* already gone */
      }
      schedule();
    };
    c.on("error", fail);
    c.on("end", () => fail(null));
    c.on("notification", (msg) => {
      if (msg.channel !== CHANNEL || !msg.payload) return;
      let event;
      try {
        event = JSON.parse(msg.payload);
      } catch {
        return;
      }
      if (!event || typeof event.code !== "string" || !CODE_RE.test(event.code)) return;
      const rev = Number(event.rev);
      if (!Number.isFinite(rev) || rev < 0) return;
      metrics.inc("bidverse_bus_notifications_received_total", {});
      try {
        onRoom(event.code, rev, String(event.origin || ""));
      } catch {
        metrics.inc("bidverse_bus_delivery_failures_total", {});
      }
    });
    try {
      await c.connect();
      await c.query(`LISTEN ${CHANNEL}`);
      if (stopped) {
        await c.end().catch(() => {});
        return;
      }
      connected = true;
      metrics.set("bidverse_bus_listener_connected", {}, 1);
      if (everConnected) metrics.inc("bidverse_bus_listener_reconnects_total", {});
      everConnected = true;
      attempts = 0;
      log.info("bus_listener_connected", { channel: CHANNEL });
      if (onReady) {
        try {
          await onReady();
        } catch (e) {
          metrics.inc("bidverse_bus_delivery_failures_total", {});
          log.error("bus_resync_failed", { errorCategory: "notification", errorMessage: String(e.message || "").slice(0, 300) });
        }
      }
    } catch (e) {
      fail(e);
    }
  }

  const started = connect();

  return {
    channel: CHANNEL,
    isConnected: () => connected,
    stopped: () => stopped,
    /** Resolves when the first connection attempt settled (success or failure). */
    started,
    async stop() {
      stopped = true;
      connected = false;
      if (retry) clearTimeout(retry);
      retry = null;
      metrics.set("bidverse_bus_listener_connected", {}, 0);
      const c = client;
      client = null;
      if (c) await c.end().catch(() => {});
    },
  };
}

module.exports = { startListener, CHANNEL };
