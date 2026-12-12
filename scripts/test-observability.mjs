// BIDVERSE observability suite.
//
// Verifies structured logs, the protected metrics endpoint, rate-limit
// rejection/upload/WebSocket metrics, and the split between liveness
// (/api/health) and readiness (/api/ready).
//
// Usage: DATABASE_URL=... node scripts/test-observability.mjs
import WebSocket from "ws";
import { startServer, makeClient, createReporter, randomSuffix, TINY_PNG, sleep } from "./lib/test-server.mjs";

const PORT = Number(process.env.OBS_PORT || 3151);
const DATABASE_URL = process.env.DATABASE_URL || "postgres://bidverse:bidverse@127.0.0.1:54329/bidverse";
const TOKEN = `obs-${randomSuffix()}-token`;
const { expect, summary } = createReporter();
const suffix = randomSuffix();

let server = null;

function wsConnect(base, cookie) {
  return new Promise((resolve) => {
    const ws = new WebSocket(base.replace(/^http/, "ws") + "/ws", cookie ? { headers: { cookie } } : {});
    ws.once("open", () => resolve({ ws, opened: true }));
    ws.once("close", () => resolve({ ws, opened: false }));
    ws.once("error", () => {});
    setTimeout(() => resolve({ ws, opened: false }), 3000);
  });
}

const settings = {
  DATABASE_URL,
  RATE_LIMIT_SALT: `obs-${suffix}`,
  METRICS_TOKEN: TOKEN,
  AUTH_RATE_LIMIT: "1000",
  AUTH_ACCOUNT_LIMIT: "2",
  AUTH_ACCOUNT_WINDOW_MS: "600000",
  REGISTER_RATE_LIMIT: "1000",
  UPLOAD_RATE_LIMIT: "1000",
  UPLOAD_IP_LIMIT: "1000",
  LOG_LEVEL: "info",
};

async function scrape() {
  const res = await fetch(server.base + "/api/internal/metrics", { headers: { authorization: `Bearer ${TOKEN}` } });
  return { status: res.status, text: await res.text() };
}

try {
  server = await startServer("obs", { ...settings, PORT });

  /* ---------------- liveness and readiness are separate ---------------- */
  const requestId = "obs-test-request-1234";
  const health = await fetch(server.base + "/api/health", { headers: { "x-request-id": requestId } });
  const healthBody = await health.json();
  expect("liveness returns 200", health.status === 200, health.status);
  expect("liveness reports the instance and uptime", Boolean(healthBody.instance) && healthBody.uptimeSeconds >= 0, healthBody);
  expect("the request id is echoed", health.headers.get("x-request-id") === requestId, health.headers.get("x-request-id"));

  const ready = await fetch(server.base + "/api/ready");
  const readyBody = await ready.json();
  expect("readiness returns 200 with a reachable database", ready.status === 200, ready.status);
  expect(
    "readiness reports database, listener and pool state",
    readyBody.checks?.database?.ok === true &&
      typeof readyBody.checks?.realtime?.listening === "boolean" &&
      typeof readyBody.pool?.total === "number",
    readyBody
  );
  expect("readiness is logically distinct from liveness", readyBody.status !== healthBody.status, { health: healthBody.status, ready: readyBody.status });

  /* ---------------- metrics endpoint protection ---------------- */
  const anonymous = await fetch(server.base + "/api/internal/metrics");
  expect("metrics without a token are refused", anonymous.status === 401, anonymous.status);
  expect("the refusal is not cached", /no-store/.test(anonymous.headers.get("cache-control") || ""), anonymous.headers.get("cache-control"));
  const wrong = await fetch(server.base + "/api/internal/metrics", { headers: { authorization: "Bearer wrong-token" } });
  expect("metrics with the wrong token are refused", wrong.status === 401, wrong.status);

  /* ---------------- exercise the application ---------------- */
  const client = makeClient(server.base, "obs-user");
  const reg = await client.call("/api/auth/register", {
    method: "POST",
    body: { username: `obs_${suffix}`, displayName: "Obs User", password: "auction123" },
  });
  expect("a test account is created", reg.status === 201, reg.status);
  const upload = await client.call("/api/me/avatar", { method: "POST", body: { dataUrl: TINY_PNG } });
  expect("an upload succeeds", upload.status === 200, upload.status);
  const badUpload = await client.call("/api/me/avatar", { method: "POST", body: { dataUrl: "data:image/png;base64,bm90" } });
  expect("a bad upload is refused", badUpload.status === 422, badUpload.status);
  for (let i = 0; i < 3; i += 1) {
    await client.call("/api/auth/login", { method: "POST", body: { username: `obs_${suffix}`, password: "wrong" } });
  }

  const unauth = await new Promise((resolve) => {
    const ws = new WebSocket(server.base.replace(/^http/, "ws") + "/ws");
    let opened = false;
    ws.once("open", () => {
      opened = true;
    });
    ws.once("close", (code) => resolve({ opened, code }));
    ws.once("error", () => {});
    setTimeout(() => resolve({ opened, code: null }), 3000);
  });
  expect("an unauthenticated socket is closed", unauth.code === 4001, unauth.code);
  const firstWs = await wsConnect(server.base, client.cookie);
  expect("an authenticated socket opens", firstWs.opened === true);
  firstWs.ws.close();
  await sleep(100);
  const secondWs = await wsConnect(server.base, client.cookie);
  expect("the same session can reconnect", secondWs.opened === true);
  secondWs.ws.close();
  await sleep(150);

  // A frame larger than the documented 64 KiB cap must be refused instead of
  // buffered in memory.
  const oversized = await new Promise((resolve) => {
    const ws = new WebSocket(server.base.replace(/^http/, "ws") + "/ws", { headers: { cookie: client.cookie } });
    ws.once("open", () => ws.send(JSON.stringify({ type: "subscribe", code: "P".padEnd(70000, "A") })));
    ws.once("close", (code) => resolve(code));
    ws.once("error", () => {});
    setTimeout(() => resolve(null), 4000);
  });
  expect("an oversized WebSocket frame closes the socket", oversized === 1009, oversized);


  // Wait for at least one auction tick so its gauge has a sample.
  await sleep(700);
  const metrics = await scrape();
  expect("metrics with the token return 200", metrics.status === 200, metrics.status);
  expect("metrics use the Prometheus text format", /# TYPE bidverse_http_requests_total counter/.test(metrics.text), metrics.text.slice(0, 120));
  for (const name of [
    "bidverse_http_requests_total",
    "bidverse_http_request_duration_seconds_bucket",
    "bidverse_http_errors_total",
    "bidverse_ws_connections_active",
    "bidverse_ws_connection_failures_total",
    "bidverse_ws_reconnects_total",
    "bidverse_bus_listener_connected",
    "bidverse_bus_notifications_received_total",
    "bidverse_realtime_resync_total",
    "bidverse_db_pool_connections",
    "bidverse_db_queries_total",
    "bidverse_db_query_duration_seconds_bucket",
    "bidverse_auction_bids_total",
    "bidverse_auction_tick_drift_seconds",
    "bidverse_auction_ticks_total",
    "bidverse_ratelimit_rejections_total",
    "bidverse_uploads_total",
    "bidverse_upload_quota_rejections_total",
    "process_resident_memory_bytes",
    "process_uptime_seconds",
  ]) {
    expect(`metric is exposed: ${name}`, metrics.text.includes(name), name);
  }
  expect("upload successes are counted", /bidverse_uploads_total\{kind="avatar",result="success"\} [1-9]/.test(metrics.text), "uploads total");
  expect("upload failures are counted", /bidverse_uploads_total\{kind="avatar",result="failure"\} [1-9]/.test(metrics.text), "uploads failure");
  expect("rate-limit rejections are counted", /bidverse_ratelimit_rejections_total\{rule="authAccount"\} [1-9]/.test(metrics.text), "ratelimit metric");
  expect("WebSocket connection failures are counted", /bidverse_ws_connection_failures_total\{reason="unauthorized"\} [1-9]/.test(metrics.text), "ws failures");
  expect("WebSocket reconnects are counted", /bidverse_ws_reconnects_total [1-9]/.test(metrics.text), "ws reconnects");
  expect("the notification listener gauge is 1", /bidverse_bus_listener_connected 1/.test(metrics.text), "bus gauge");
  expect("auction tick drift is exposed as seconds", /bidverse_auction_tick_drift_seconds [0-9.e-]+/.test(metrics.text), "tick drift");

  /* ---------------- bounded labels, no private data ---------------- */
  expect("metrics contain no test username", !metrics.text.includes(`obs_${suffix}`), "username leaked");
  expect("metrics contain no email address", !/@example\.|@test\./.test(metrics.text), "email leaked");
  expect("metrics contain no session cookie", !metrics.text.includes("bv_session"), "cookie leaked");
  expect("metrics contain no raw address label", !/"(?:ip|address|remote)"=/.test(metrics.text), "ip label leaked");
  const json = await fetch(server.base + "/api/internal/metrics?format=json", { headers: { authorization: `Bearer ${TOKEN}` } });
  expect("the JSON view is available for tooling", json.status === 200 && typeof (await json.json()) === "object");

  /* ---------------- structured logs ---------------- */
  const lines = server
    .logs()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  expect("server logs are one JSON object per line", lines.length > 0, lines.length);
  expect(
    "every log record has time, level, service and instance",
    lines.every((line) => line.time && line.level && line.service === "bidverse" && line.instance),
    lines[0]
  );
  const healthLog = lines.find((line) => line.event === "request_completed" && line.endpoint === "/api/health" && line.requestId === requestId);
  expect("the request log carries the request id", Boolean(healthLog), healthLog);
  expect(
    "the request log carries endpoint, status and duration",
    healthLog && healthLog.method === "GET" && healthLog.status === 200 && typeof healthLog.durationMs === "number",
    healthLog
  );
  expect("no log line contains a password", !server.logs().includes("auction123"), "password leaked");
  expect("no log line contains the session cookie value", !server.logs().includes(client.cookie.split("=")[1]), "cookie leaked");
  expect("no log line contains authorization or cookie headers", !/"authorization"|"cookie":/.test(server.logs()), "header leaked");
  expect("no log line contains the metrics token", !server.logs().includes(TOKEN), "token leaked");

  /* ---------------- 500s are counted and logged ---------------- */
  // A request to an unknown API route is a 404; a real 5xx is hard to trigger
  // without breaking the app, so this checks the counter/label pipeline with the
  // 4xx paths that are reachable.
  const notFound = await client.call("/api/does-not-exist");
  expect("an unknown API route is a clean 404", notFound.status === 404, notFound.status);
  const after = await scrape();
  expect("per-route request counters include the status", /bidverse_http_requests_total\{method="GET",route="\/api\/does-not-exist",status="404"\} [1-9]/.test(after.text), "status label");
} catch (e) {
  console.error("observability suite crashed:", e);
  process.exitCode = 1;
} finally {
  if (server) await server.stop().catch(() => {});
  summary();
}
