"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { bootDatabase, stopDatabase, databaseConnection } = require("./server/db");
const { handleApi, endpointLabel } = require("./server/api");
const { attachRealtime, notifyRoom, startRealtimeBus, closeRealtime } = require("./server/realtime");
const { resolveLots } = require("./server/auction");
const { serveUpload, ensureDir } = require("./server/uploads");
const { startJanitor } = require("./server/ratelimit");
const leader = require("./server/leader");
const { config, validateConfig } = require("./server/config");
const knowledge = require("./server/ai/knowledge");
const { log } = require("./server/log");
const metrics = require("./server/metrics");

const ROOT = __dirname;
const PORT = config.port;
const HOST = config.host;
const TICK_MS = 500;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

// Static hosting is an allowlist, not a denylist: only the SPA shell, its
// stylesheet/script bundle and /images are public. Server code, migrations,
// .env files, deployment configs and data directories can never be fetched.
const PUBLIC_ROOT_FILES = new Set(["index.html", "app.js", "pages.css", "styles.css"]);
const IMAGES_DIR = path.join(ROOT, "images") + path.sep;

async function serveStatic(pool, req, res, pathname) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" });
    return res.end("Method Not Allowed");
  }
  if (pathname.startsWith("/uploads/")) {
    // Access is decided per file by its recorded visibility (see server/uploads.js).
    return serveUpload(pool, req, res, pathname.slice("/uploads/".length));
  }
  let rel;
  try {
    rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Bad request");
  }
  const file = path.resolve(ROOT, rel);
  const isRootFile = PUBLIC_ROOT_FILES.has(rel) && file === path.join(ROOT, rel);
  const isImage = file.startsWith(IMAGES_DIR) && !rel.split("/").some((segment) => !segment || segment.startsWith("."));
  if (!isRootFile && !isImage) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    return res.end("Not found");
  }
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return res.end("Not found");
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control": /\.(jpg|jpeg|png|webp|svg|ico)$/.test(ext) ? "public, max-age=3600" : "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
    });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

/* A request id is echoed (and logged) so one request can be followed through logs. */
function requestIdFor(req) {
  const incoming = String(req.headers["x-request-id"] || "");
  if (/^[A-Za-z0-9_-]{8,64}$/.test(incoming)) return incoming;
  return crypto.randomUUID();
}

metrics.registerProcessCollector();

(async () => {
  validateConfig();
  await ensureDir();
  const pool = await bootDatabase();
  // Seed public sources, the demo catalogue and league rules. Idempotent by
  // checksum; a failure must not stop the auction server from starting.
  try {
    const seeded = await knowledge.seedAll(pool);
    log.info("knowledge_seeded", seeded);
  } catch (e) {
    log.error("knowledge_seed_failed", { errorCategory: "ai", errorMessage: e.message });
  }
  const server = http.createServer(async (req, res) => {
    const started = process.hrtime.bigint();
    req.requestId = requestIdFor(req);
    res.setHeader("X-Request-Id", req.requestId);
    res.on("finish", () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      const isApi = req.url && req.url.startsWith("/api/");
      const route = isApi ? endpointLabel(req.url.split("?")[0]) : "static";
      metrics.inc("bidverse_http_requests_total", { method: req.method, route, status: String(res.statusCode) });
      metrics.observe("bidverse_http_request_duration_seconds", { route }, durationMs / 1000);
      if (res.statusCode >= 500) metrics.inc("bidverse_http_errors_total", { route, status: String(res.statusCode) });
      const fields = {
        requestId: req.requestId,
        method: req.method,
        endpoint: route,
        status: res.statusCode,
        durationMs: Math.round(durationMs),
      };
      if (res.statusCode >= 500) log.error("request_failed", { ...fields, errorCategory: "server" });
      else if (isApi) log.info("request_completed", fields);
      else log.debug("static_request", fields);
    });

    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    } catch {
      res.writeHead(400);
      return res.end("Bad request");
    }
    try {
      if (await handleApi(pool, (code) => notifyRoom(pool, code), req, res, url)) return;
      await serveStatic(pool, req, res, url.pathname);
    } catch (e) {
      log.error("request_unhandled", {
        requestId: req.requestId,
        method: req.method,
        endpoint: url.pathname.startsWith("/api/") ? endpointLabel(url.pathname) : "static",
        status: 500,
        ...log.errorFields(e),
      });
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("Internal server error");
      }
    }
  });
  attachRealtime(server, pool);
  // Every instance listens for room changes published by the others. Polling and
  // the WebSocket snapshot stay the correctness path; this only removes latency.
  startRealtimeBus(pool, databaseConnection());
  // Expired rate-limit buckets are removed here so the table stays bounded on
  // every instance, not only the one that created a bucket.
  startJanitor(pool);
  server.listen(PORT, HOST, () => {
    log.info("server_listening", { port: PORT, host: HOST, pid: process.pid });
  });

  let resolving = false;
  let lastTick = Date.now();
  const tick = setInterval(async () => {
    const now = Date.now();
    // Drift is how far the timer fired from its intended 500 ms cadence. It is
    // a gauge, not a counter: a healthy process returns to near zero.
    metrics.set("bidverse_auction_tick_drift_seconds", {}, Math.abs(now - lastTick - TICK_MS) / 1000);
    lastTick = now;
    metrics.inc("bidverse_auction_ticks_total", {});
    if (resolving) {
      metrics.inc("bidverse_auction_ticks_skipped_total", {});
      return;
    }
    resolving = true;
    try {
      // Only the instance holding the PostgreSQL advisory lock drives timers.
      if (await leader.acquire(pool)) {
        await resolveLots(pool, (code) => notifyRoom(pool, code));
      }
    } catch (e) {
      log.error("auction_tick_failed", log.errorFields(e, { errorCategory: "auction" }));
    } finally {
      resolving = false;
    }
  }, TICK_MS);

  let shuttingDown = false;
  async function shutdown(signal, exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("server_shutdown", { signal });
    clearInterval(tick);
    const forced = setTimeout(() => {
      log.error("server_shutdown_forced", { signal, errorCategory: "shutdown" });
      process.exit(exitCode || 1);
    }, config.shutdownGraceMs);
    if (forced.unref) forced.unref();
    try {
      await closeRealtime();
      await new Promise((resolve) => server.close(() => resolve()));
      await leader.release();
      await stopDatabase(pool);
      log.info("server_stopped", { signal });
      process.exit(exitCode);
    } catch (e) {
      log.error("server_shutdown_failed", log.errorFields(e));
      process.exit(exitCode || 1);
    }
  }
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("uncaughtException", (e) => {
    log.error("uncaught_exception", log.errorFields(e));
    shutdown("uncaughtException", 1);
  });
  process.on("unhandledRejection", (e) => {
    // Logged and counted; the process keeps serving because an isolated promise
    // failure does not make the server unsafe or unusable.
    metrics.inc("bidverse_unhandled_rejections_total", {});
    log.error("unhandled_rejection", log.errorFields(e instanceof Error ? e : new Error(String(e))));
  });
})().catch((e) => {
  log.error("server_start_failed", {
    errorMessage: (e && (e.message || e.stack)) || "unknown error (check PostgreSQL logs and stale lock/socket files)",
  });
  process.exit(1);
});
