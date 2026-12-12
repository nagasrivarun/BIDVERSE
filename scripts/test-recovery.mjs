// BIDVERSE operational recovery suite.
//
// Exercises what an operator meets in production:
//   - PostgreSQL pool connections dropped and re-established,
//   - the LISTEN/NOTIFY connection dropped and re-established,
//   - graceful SIGTERM shutdown and fast restart,
//   - an unexpected SIGKILL and restart (advisory lock released by PostgreSQL),
//   - session and WebSocket use after a restart,
//   - the rate limiter and upload quota while the database is unreachable.
//
// Usage: DATABASE_URL=... node scripts/test-recovery.mjs
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { readdirSync } from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import pg from "pg";
import { createReporter, makeClient, sleep, randomSuffix } from "./lib/test-server.mjs";

const require = createRequire(import.meta.url);
const { checkDatabase } = require("../server/db.js");
const uploads = require("../server/uploads.js");
const rate = require("../server/ratelimit.js");

const PORT = Number(process.env.RECOVERY_PORT || 3171);
const DATABASE_URL = process.env.DATABASE_URL || "postgres://bidverse:bidverse@127.0.0.1:54329/bidverse";
const { expect, summary } = createReporter();
const suffix = randomSuffix();
const base = `http://127.0.0.1:${PORT}`;
const uploadDir = path.resolve(process.cwd(), process.env.UPLOAD_DIR || ".uploads");

const env = {
  ...process.env,
  DATABASE_URL,
  PORT: String(PORT),
  HOST: "127.0.0.1",
  RATE_LIMIT_SALT: `recovery-${suffix}`,
  AUTH_RATE_LIMIT: "1000",
  REGISTER_RATE_LIMIT: "1000",
  LOG_LEVEL: "info",
};

let child = null;
let logs = "";

function spawnServer() {
  const proc = spawn(process.execPath, ["server.js"], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
  proc.stdout.on("data", (chunk) => (logs += String(chunk)));
  proc.stderr.on("data", (chunk) => (logs += String(chunk)));
  const exited = new Promise((resolve) => proc.once("exit", (code, signal) => resolve({ code, signal })));
  return { proc, exited };
}

async function waitReady(ms = 30000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(base + "/api/ready");
      if (res.ok) return true;
    } catch {
      /* not listening yet */
    }
    await sleep(100);
  }
  return false;
}

async function waitListening(ms = 12000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const body = await (await fetch(base + "/api/health")).json();
      if (body.realtime && body.realtime.listening === true) return true;
    } catch {
      /* not listening yet */
    }
    await sleep(150);
  }
  return false;
}

function wsOpen(cookie) {
  return new Promise((resolve) => {
    const ws = new WebSocket(base.replace(/^http/, "ws") + "/ws", cookie ? { headers: { cookie } } : {});
    ws.once("open", () => {
      ws.close();
      resolve(true);
    });
    ws.once("error", () => resolve(false));
    ws.once("close", () => {});
    setTimeout(() => resolve(false), 4000);
  });
}

const admin = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
let sessionCookie = "";

try {
  child = spawnServer();
  expect("the server becomes ready", await waitReady(), "readiness timeout");
  expect("the notification listener is connected", await waitListening(), "listener timeout");

  const client = makeClient(base, "recovery");
  const reg = await client.call("/api/auth/register", {
    method: "POST",
    body: { username: `rec_${suffix}`, displayName: "Recovery User", password: "auction123" },
  });
  expect("an account and session exist", reg.status === 201, reg.status);
  sessionCookie = client.cookie;

  /* ---------------- PostgreSQL pool connection loss ---------------- */
  // Terminate the server's idle pool backends. PostgreSQL accepts the close,
  // pg-pool removes the dead clients and opens new ones on the next query.
  const killed = await admin.query(
    `select count(*)::int n, count(pg_terminate_backend(pid))::int terminated
       from pg_stat_activity
      where datname=current_database()
        and pid <> pg_backend_pid()
        and state='idle'
        and application_name=''`
  );
  expect("server pool connections were terminated", killed.rows[0].terminated >= 1, killed.rows[0]);
  const afterPoolKill = await fetch(base + "/api/ready");
  expect("readiness recovers after pool connections are lost", afterPoolKill.status === 200, afterPoolKill.status);
  const afterPoolKillApi = await client.call("/api/me");
  expect("an API request works with a fresh pool connection", afterPoolKillApi.status === 200, afterPoolKillApi.status);

  /* ---------------- notification listener loss ---------------- */
  const listenerKill = await admin.query(
    `select count(pg_terminate_backend(pid))::int terminated
       from pg_stat_activity
      where application_name like 'bidverse-bus:%'`
  );
  expect("the listener connection was terminated", listenerKill.rows[0].terminated >= 1, listenerKill.rows[0]);
  expect("the listener reconnects without a restart", await waitListening(), "listener did not reconnect");
  const readyAfterListener = await fetch(base + "/api/ready");
  expect("readiness stays 200 after listener recovery", readyAfterListener.status === 200, readyAfterListener.status);

  /* ---------------- graceful shutdown ---------------- */
  const exiting = child.exited;
  child.proc.kill("SIGTERM");
  const exitResult = await exiting;
  expect("SIGTERM exits cleanly", exitResult.code === 0, exitResult);
  expect("graceful shutdown is logged", logs.includes("server_shutdown") && logs.includes("server_stopped"), "shutdown log missing");
  const portClosed = await fetch(base + "/api/health").then(() => false).catch(() => true);
  expect("the port is closed after shutdown", portClosed);

  /* ---------------- restart and session continuity ---------------- */
  logs = "";
  child = spawnServer();
  expect("the restarted server becomes ready", await waitReady(), "restart readiness timeout");
  const afterRestart = await client.call("/api/me");
  expect("the existing session survives a restart", afterRestart.status === 200, afterRestart.status);
  expect("a WebSocket reconnects with the same session", await wsOpen(sessionCookie), "ws did not open");

  /* ---------------- unexpected termination and recovery ---------------- */
  const killedExiting = child.exited;
  child.proc.kill("SIGKILL");
  const killedResult = await killedExiting;
  expect("SIGKILL ends the process abnormally", killedResult.signal === "SIGKILL" || killedResult.code !== 0, killedResult);
  logs = "";
  child = spawnServer();
  expect("the server recovers after an unexpected termination", await waitReady(), "post-kill readiness timeout");
  expect("the advisory lock was released by PostgreSQL", await waitListening(), "listener timeout after kill");
  const afterKill = await client.call("/api/me");
  expect("requests work after the crash restart", afterKill.status === 200, afterKill.status);

  /* ---------------- degraded database behaviour ---------------- */
  const brokenPool = {
    query: async () => {
      throw new Error("connection refused");
    },
    connect: async () => {
      throw new Error("connection refused");
    },
  };
  const probe = await checkDatabase(brokenPool, 300);
  expect("the readiness probe reports an unreachable database", probe.ok === false, probe);
  const liveProbe = await checkDatabase(admin, 2000);
  expect("the same probe reports a healthy database", liveProbe.ok === true, liveProbe);

  const offline = await rate.consume(brokenPool, "recovery-offline", "subject", 2, 60000);
  expect("the rate limiter degrades to its local counter during an outage", offline.allowed === true && offline.source === "local", offline);
  const offline2 = await rate.consume(brokenPool, "recovery-offline", "subject", 2, 60000);
  const offline3 = await rate.consume(brokenPool, "recovery-offline", "subject", 2, 60000);
  expect("the degraded limiter still refuses the third request", offline2.allowed && !offline3.allowed, [offline2.allowed, offline3.allowed]);

  const filesBefore = (() => {
    try {
      return readdirSync(uploadDir).filter((f) => /\.(png|jpg|webp)$/.test(f)).length;
    } catch {
      return 0;
    }
  })();
  let quotaError = null;
  try {
    await uploads.storeImage(brokenPool, 1, "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", { visibility: "private" });
  } catch (e) {
    quotaError = e;
  }
  expect("an upload during a database outage fails as a temporary error", quotaError && quotaError.status === 503, quotaError && quotaError.status);
  const filesAfter = (() => {
    try {
      return readdirSync(uploadDir).filter((f) => /\.(png|jpg|webp)$/.test(f)).length;
    } catch {
      return 0;
    }
  })();
  expect("the failed upload writes no file", filesBefore === filesAfter, { filesBefore, filesAfter });

  /* ---------------- no weak authentication in degraded mode ---------------- */
  const anonymousUpload = await fetch(base + "/api/me/avatar", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ dataUrl: "data:image/png;base64,iVBORw0KGgo=" }),
  });
  expect("uploads still require a session", anonymousUpload.status === 401, anonymousUpload.status);
  const anonymousMe = await fetch(base + "/api/me");
  expect("protected API routes still require a session", anonymousMe.status === 401, anonymousMe.status);
} catch (e) {
  console.error("recovery suite crashed:", e);
  if (logs) console.error(logs.slice(-3000));
  process.exitCode = 1;
} finally {
  await admin.end().catch(() => {});
  if (child) {
    try {
      child.proc.kill("SIGTERM");
    } catch {
      /* already gone */
    }
    await Promise.race([child.exited, sleep(4000)]);
  }
  summary();
}
