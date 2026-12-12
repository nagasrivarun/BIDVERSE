"use strict";
const { config } = require("./config");

const LOCK_KEY = 728_114_533; // fixed key for the auction tick leader

let client = null;
let leader = false;

/**
 * Keeps a session-level PostgreSQL advisory lock on a dedicated connection.
 * Only the holder runs resolveLots(), so two app instances cannot both drive
 * timers. Row locks in auction.js remain the correctness guard; this is
 * coordination. When the holder dies its connection closes and the lock is
 * released, and another instance takes over on its next tick.
 */
async function acquire(pool) {
  if (!config.tickLeadership) return true;
  if (leader && client) return true;
  try {
    if (!client) {
      client = await pool.connect();
      client.on("error", () => {
        leader = false;
        try {
          client.release();
        } catch {
          /* already released */
        }
        client = null;
      });
    }
    const { rows } = await client.query("select pg_try_advisory_lock($1) as ok", [LOCK_KEY]);
    leader = Boolean(rows[0] && rows[0].ok);
    return leader;
  } catch (e) {
    console.error("[leader] lock attempt failed", e.message);
    leader = false;
    if (client) {
      try {
        client.release(true);
      } catch {
        /* ignore */
      }
      client = null;
    }
    // A single instance must still tick when the lock cannot be taken at all.
    return !config.tickLeadership;
  }
}

async function release() {
  if (!client) return;
  try {
    if (leader) await client.query("select pg_advisory_unlock($1)", [LOCK_KEY]);
  } catch {
    /* connection is going away */
  } finally {
    leader = false;
    try {
      client.release();
    } catch {
      /* ignore */
    }
    client = null;
  }
}

const isLeader = () => leader;

module.exports = { acquire, release, isLeader, LOCK_KEY };
