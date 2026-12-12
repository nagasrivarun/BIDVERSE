"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");
const { log } = require("./log");
const metrics = require("./metrics");

const ROOT = path.join(__dirname, "..");
// Fixed key for the schema/migration bootstrap lock (see applySchema).
const SCHEMA_LOCK = 728_114_535;
let embedded = null;
let connection = null;
// A room push rebuilds state per subscriber, so the pool must cover concurrent
// snapshot queries under load. Kept configurable; see docs/deployment.md.
const POOL_MAX = Math.max(2, Number(process.env.PG_POOL_MAX || 20));

/**
 * Connection options for a dedicated client (the LISTEN connection in
 * server/bus.js). The pool may hold many sockets; LISTEN is session state, so
 * it always needs its own.
 */
function databaseConnection() {
  return connection;
}

/**
 * Wraps pool.query and every checked-out client so all application queries are
 * counted. Failures are counted and the error is rethrown unchanged; a failed
 * query never leaves a checked-out client behind because callers own release().
 */
function instrumentPool(pool) {
  const originalQuery = pool.query.bind(pool);
  pool.query = async (...args) => {
    const started = process.hrtime.bigint();
    try {
      const result = await originalQuery(...args);
      metrics.inc("bidverse_db_queries_total", { result: "ok" });
      return result;
    } catch (e) {
      metrics.inc("bidverse_db_queries_total", { result: "error" });
      metrics.inc("bidverse_db_query_failures_total", {});
      throw e;
    } finally {
      metrics.observe("bidverse_db_query_duration_seconds", {}, Number(process.hrtime.bigint() - started) / 1e9);
    }
  };

  const originalConnect = pool.connect.bind(pool);
  pool.connect = async (...args) => {
    const client = await originalConnect(...args);
    if (client && !client.__bidverseInstrumented) {
      client.__bidverseInstrumented = true;
      const clientQuery = client.query.bind(client);
      client.query = async (...queryArgs) => {
        const started = process.hrtime.bigint();
        try {
          const result = await clientQuery(...queryArgs);
          metrics.inc("bidverse_db_queries_total", { result: "ok" });
          return result;
        } catch (e) {
          metrics.inc("bidverse_db_queries_total", { result: "error" });
          metrics.inc("bidverse_db_query_failures_total", {});
          throw e;
        } finally {
          metrics.observe("bidverse_db_query_duration_seconds", {}, Number(process.hrtime.bigint() - started) / 1e9);
        }
      };
    }
    return client;
  };

  // Pool gauges are read at scrape time, not on every query.
  metrics.collector("pg_pool", () => {
    metrics.set("bidverse_db_pool_connections", { state: "total" }, pool.totalCount || 0);
    metrics.set("bidverse_db_pool_connections", { state: "idle" }, pool.idleCount || 0);
    metrics.set("bidverse_db_pool_connections", { state: "waiting" }, pool.waitingCount || 0);
  });
  return pool;
}

async function bootDatabase() {
  let config;
  if (process.env.DATABASE_URL) {
    config = { connectionString: process.env.DATABASE_URL, max: POOL_MAX };
  } else {
    const { default: EmbeddedPostgres } = await import("embedded-postgres");
    const dir = path.join(ROOT, ".pgdata");
    const port = Number(process.env.PGPORT || 54329);
    embedded = new EmbeddedPostgres({
      databaseDir: dir,
      user: "bidverse",
      password: "bidverse",
      port,
      persistent: true,
      autoRehydrateSymlinks: true,
      initdbFlags: ["--encoding=UTF8", "--locale=C"],
      onLog: () => {},
      onError: (m) => log.error("embedded_postgres", { errorCategory: "database", errorMessage: String(m).slice(0, 300) }),
    });
    if (!fs.existsSync(path.join(dir, "PG_VERSION"))) {
      log.info("embedded_postgres_init");
      await embedded.initialise();
    }
    await embedded.start();
    await embedded.createDatabase("bidverse").catch((e) => {
      if (!/already exists/i.test(e.message)) throw e;
    });
    config = { host: "127.0.0.1", port, user: "bidverse", password: "bidverse", database: "bidverse", max: POOL_MAX };
  }
  connection = config.connectionString
    ? { connectionString: config.connectionString }
    : { host: config.host, port: config.port, user: config.user, password: config.password, database: config.database };
  const pool = new Pool(config);
  pool.on("error", (e) => {
    metrics.inc("bidverse_db_pool_errors_total", {});
    log.error("db_idle_client_error", { errorCategory: "database", errorMessage: e.message });
  });
  instrumentPool(pool);
  await pool.query("select 1");
  await applySchema(pool);
  return pool;
}

/**
 * Schema, migrations and the first seed run under one PostgreSQL advisory lock.
 *
 * Without it, two instances that start together run the same DDL at the same
 * time; PostgreSQL can then pick one as a deadlock victim and that instance
 * exits at boot. The lock serialises bootstrap across instances and makes the
 * "did somebody already seed?" check race-free.
 */
async function applySchema(pool) {
  const client = await pool.connect();
  try {
    await client.query("select pg_advisory_lock($1)", [SCHEMA_LOCK]);
    await client.query(fs.readFileSync(path.join(ROOT, "db/schema.sql"), "utf8"));
    const migrationsDir = path.join(ROOT, "db/migrations");
    if (fs.existsSync(migrationsDir)) {
      for (const file of fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
        await client.query(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
      }
    }
    const { rows } = await client.query("select count(*)::int as n from teams");
    if (!rows[0].n) {
      await client.query(fs.readFileSync(path.join(ROOT, "db/seed.sql"), "utf8"));
      log.info("db_seeded");
    }
  } finally {
    await client.query("select pg_advisory_unlock($1)", [SCHEMA_LOCK]).catch(() => {});
    client.release();
  }
}

/**
 * Readiness probe. Bounded by a timeout so a hung database cannot hold a
 * readiness request (or a load-balancer probe) open indefinitely.
 * Returns a value; it never throws.
 */
async function checkDatabase(pool, timeoutMs = 2000) {
  const started = Date.now();
  let timer;
  try {
    const probe = pool.query("select 1 as ok");
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("database probe timed out")), Math.max(100, timeoutMs));
    });
    await Promise.race([probe, timeout]);
    return { ok: true, latencyMs: Date.now() - started, error: null };
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - started, error: e.message || "database unavailable" };
  } finally {
    clearTimeout(timer);
  }
}

function poolStats(pool) {
  return { total: pool.totalCount || 0, idle: pool.idleCount || 0, waiting: pool.waitingCount || 0, max: POOL_MAX };
}

async function stopDatabase(pool) {
  if (pool) await pool.end().catch(() => {});
  if (embedded) await embedded.stop().catch(() => {});
}

module.exports = { bootDatabase, stopDatabase, databaseConnection, checkDatabase, poolStats, instrumentPool };
