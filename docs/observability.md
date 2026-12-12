# Observability and operations

This document describes what the server actually emits today: structured logs,
health/readiness endpoints, metrics and the alert rules shipped in
`docs/monitoring/`. It also gives an investigation procedure.

**Status:** the endpoints, logs and metrics below were exercised against a real
server and PostgreSQL by `npm run test:observability` and
`npm run test:recovery`. The Prometheus rules and Grafana dashboard are
configuration examples; **no Prometheus, Grafana or alerting provider has been
deployed or tested in this environment**, so alert delivery is **NOT TESTED**.

---

## 1. Structured logging

Every log line is one JSON object. `server/log.js` writes it; `warn` and `error`
go to stderr, everything else to stdout.

```json
{"time":"2026-12-12T05:33:35.314Z","level":"info","service":"bidverse",
 "instance":"host:4985","event":"request_completed",
 "requestId":"cf20f5f1-e674-4d55-8c36-0a8e1dcf988e","method":"GET",
 "endpoint":"/api/health","status":200,"durationMs":3}
```

| Field | Meaning |
| --- | --- |
| `time` | ISO-8601 UTC timestamp |
| `level` | `debug`, `info`, `warn`, `error` |
| `service` | always `bidverse` |
| `instance` | `INSTANCE_ID`, or `hostname:pid` |
| `event` | stable machine-readable name (`request_completed`, `bus_listener_lost`, …) |
| `requestId` | from an accepted `X-Request-Id` header, otherwise a UUID; echoed on the response |
| `endpoint` | route template such as `/api/rooms/:code/bid` (never a room code or an id) |
| `status`, `durationMs` | HTTP status and duration |
| `errorCategory` | `database`, `notification`, `storage`, `auction`, `server`, `http_<status>` |
| `errorName`, `errorCode`, `errorMessage` | error metadata; truncated |

Sensitive values are never logged: no request bodies, cookies, authorization
headers, session tokens, passwords, e-mail addresses, image data URLs or raw IP
addresses. `log.js` also redacts any field whose name matches
`password|token|cookie|authorization|secret|api_key|session|email|dataurl` as a
second line of defence. The provider suite asserts that provider keys never reach
the log, and the observability suite checks the same for passwords, cookies and
the metrics token.

Configuration:

- `LOG_LEVEL` — `debug`, `info` (default), `warn`, `error`.
- `INSTANCE_ID` — set this in a container/orchestrator so lines from several
  processes are distinguishable (defaults to `hostname:pid`).

To ship logs, point your platform's log collector at stdout/stderr. No
aggregator is bundled.

---

## 2. Health and readiness

| Endpoint | Purpose | Database check | Result |
| --- | --- | --- | --- |
| `GET /api/health` | liveness | **no** | always `200` while the process serves HTTP |
| `GET /api/ready` | readiness | yes, bounded by `READY_DB_TIMEOUT_MS` (default 2000 ms) | `200` ready/degraded, `503` not ready |

Liveness never touches PostgreSQL, so a database outage does not make an
orchestrator restart a healthy process. Readiness reports:

```json
{"ok":true,"status":"ready",
 "checks":{"database":{"ok":true,"latencyMs":1},"realtime":{"listening":true},"uploads":{"configured":true,"writable":true}},
 "pool":{"total":4,"idle":2,"waiting":0,"max":20},"uptimeSeconds":120}
```

- `status: "degraded"` (HTTP 200) means the database answers but the LISTEN/NOTIFY
  listener is down, or the upload directory is not writable. Local sockets, polling
  and room versions still converge, so this is not a restart condition; alert on it
  and watch for recovery.
- `status: "not_ready"` (HTTP 503) means the database probe failed.

Use `/api/health` for the process liveness probe and `/api/ready` for the
load-balancer readiness probe. Do not use `/api/health` to decide whether the
database is up.

Graceful shutdown (`SIGTERM`/`SIGINT`) stops the auction tick, closes the
WebSocket server and listener, releases the advisory lock and ends the pool,
then exits 0. A `SHUTDOWN_GRACE_MS` timer (default 10000) forces exit if
something hangs. `SIGKILL` is covered too: PostgreSQL releases the advisory lock
when the connection closes.

---

## 3. Metrics

`GET /api/internal/metrics` returns Prometheus text (`?format=json` returns the
same series as JSON for tests).

**Protection:** with `METRICS_TOKEN` set, the request must send
`Authorization: Bearer <METRICS_TOKEN>`. Without a token, only an authenticated
account with `role = 'admin'` may read it. Unauthorised requests get `401` and
`Cache-Control: no-store`. The endpoint is internal: do not expose it on the
public origin; scrape it over the private network or through an authenticated
proxy.

### Metric families

| Metric | Type | Labels |
| --- | --- | --- |
| `bidverse_http_requests_total` | counter | `method`, `route` (template), `status` |
| `bidverse_http_request_duration_seconds` | histogram | `route` |
| `bidverse_http_errors_total` | counter | `route`, `status` (5xx only) |
| `bidverse_ws_connections_active` | gauge | — |
| `bidverse_ws_connections_total` / `_closed_total` | counter | — |
| `bidverse_ws_connection_failures_total` | counter | `reason` = `unauthorized`, `error` |
| `bidverse_ws_reconnects_total` | counter | — (same session seen again within 10 min) |
| `bidverse_ws_room_pushes_total` | counter | — |
| `bidverse_bus_listener_connected` | gauge | — (1/0) |
| `bidverse_bus_listener_reconnects_total` | counter | — |
| `bidverse_bus_notifications_received_total` | counter | — |
| `bidverse_bus_publish_failures_total` | counter | — |
| `bidverse_bus_delivery_failures_total` | counter | — |
| `bidverse_realtime_resync_total` | counter | — (resync runs after a listener connects) |
| `bidverse_db_pool_connections` | gauge | `state` = `total`, `idle`, `waiting` |
| `bidverse_db_queries_total` | counter | `result` = `ok`, `error` |
| `bidverse_db_query_failures_total` | counter | — |
| `bidverse_db_query_duration_seconds` | histogram | — |
| `bidverse_auction_bids_total` | counter | `result` = `accepted`, `rejected`, `error` |
| `bidverse_auction_ticks_total` / `_skipped_total` | counter | — |
| `bidverse_auction_tick_drift_seconds` | gauge | — (deviation from 500 ms) |
| `bidverse_ratelimit_rejections_total` | counter | `rule` = configured rule name |
| `bidverse_uploads_total` | counter | `result` = `success`/`failure`, `kind` = `avatar`/`post`/`private` |
| `bidverse_upload_quota_rejections_total` | counter | `scope` = `user`/`global` |
| `bidverse_unhandled_rejections_total` | counter | — |
| `process_resident_memory_bytes`, `process_heap_used_bytes`, `process_uptime_seconds` | gauge | — |

Labels are bounded: route **templates**, HTTP status codes, fixed result/reason
names and configured rule names. Room codes, user ids, usernames, e-mails,
session ids and raw IP addresses never become labels. Each family is limited to
200 series, and collectors are called at scrape time for pool and process
values.

---

## 4. Alert rules

Example Prometheus rules are in
[docs/monitoring/alerts.yml](monitoring/alerts.yml). Thresholds are starting
points; tune them against your traffic.

| Alert | Condition | For | Why it matters |
| --- | --- | --- | --- |
| `BidverseHttp5xxRateHigh` | 5xx share of API requests > 5 % | 10 m | a real server-side failure, not a client mistake |
| `BidverseDatabaseUnreachable` | `/api/ready` fails or `db_query_failures` rises | 2 m | readiness fails; uploads and limits degrade |
| `BidverseDbPoolExhausted` | `db_pool_connections{state="waiting"} > 0` | 5 m | requests wait for connections; latency climbs |
| `BidverseListenerDown` | `bus_listener_connected == 0` | 2 m | cross-instance pushes are delayed, sessions still work |
| `BidverseNotificationFailures` | publish failures or listener reconnects > 3 in 10 m | 5 m | cross-instance delivery is unhealthy |
| `BidverseAuctionTickDrift` | `auction_tick_drift_seconds > 0.5` | 5 m | the auction clock is late; lots may settle late |
| `BidverseMemoryHigh` | RSS > 1.5 GB per instance | 10 m | leak or overload; check uploads/WS counts |
| `BidverseUploadFailureRate` | upload failures > 20 % with ≥ 20 attempts | 10 m | storage or quota problem; check the 503 path |
| `BidverseUnhandledRejections` | `increase(unhandled_rejections_total[10m]) > 0` | 0 m | a promise path is failing |
| `BidverseMetricsAbsent` | `absent(bidverse_http_requests_total)` | 5 m | the process or scrape target is down |

The readiness endpoint is also suitable for an external uptime check from two
regions. **Alert delivery is not configured in this repository**; connect these
rules to Alertmanager/PagerDuty/email yourself and test one delivery before
relying on it.

---

## 5. Dashboard

[docs/monitoring/grafana-dashboard.json](monitoring/grafana-dashboard.json) is a
minimal Grafana dashboard (datasource variable `DS_PROMETHEUS`) with panels for:

- request rate by route and status, and the 5xx share,
- p50/p95 request latency,
- active WebSocket connections and connection failures,
- listener state and notification/resync activity,
- pool total/idle/waiting,
- auction tick drift and bid outcomes,
- upload successes/failures and quota rejections,
- rate-limit rejections by rule,
- process memory.

Import it in Grafana (Dashboards → Import) and select the Prometheus data
source. It has **not** been rendered against a live Prometheus in this build.

---

## 6. Investigating an outage

1. **Is the process up?** `GET /api/health` on each instance. If it fails, check
   the platform's process status and the last log lines for
   `server_start_failed`, `uncaught_exception` or `server_shutdown_forced`.
2. **Can it serve traffic?** `GET /api/ready`. Read `checks.database` and
   `checks.realtime`.
   - `database.ok=false` → PostgreSQL is unreachable or slow. Check the database
     provider/status, connection limits, and `pg_stat_activity` for long
     transactions or locks. The app keeps running; uploads return 503 and the
     rate limiter falls back to per-process counters (still enforcing).
   - `status=degraded` (listener false) → cross-instance notifications are
     delayed. Local sockets and polling still work. Look for
     `bus_listener_lost` and a later `bus_listener_connected`.
3. **Which requests are failing?** Filter logs by `"status":5` or
   `"level":"error"`, group by `endpoint` and `errorCategory`. Every line has a
   `requestId`; search that id to see the whole request.
4. **Is it slow?** Check `bidverse_db_pool_connections{state="waiting"}` and
   `bidverse_db_query_duration_seconds`; then `bidverse_auction_tick_drift_seconds`.
   Long queries plus a waiting pool usually mean a lock or a missing index.
5. **Is realtime healthy?** `ws_connections_active`, `ws_connection_failures_total`,
   `bus_listener_connected`, `bus_listener_reconnects_total` and
   `realtime_resync_total`. A flapping listener shows as repeated reconnects and
   resyncs; a client-side network problem shows as active sockets dropping with
   no listener change.
6. **Uploads failing?** Split `uploads_total{result="failure"}` by `kind` and look
   at `upload_quota_rejections_total{scope}`. Quota rejections are expected user
   behaviour (413); 503s mean storage/database trouble.
7. **Rate limiting too aggressive?** `ratelimit_rejections_total{rule}` names the
   configured rule (not the subject). Compare with traffic and adjust the
   environment limits; never disable a rule to "fix" an outage.
8. **After recovery:** confirm `/api/ready` is `ready`, the listener gauge is 1,
   and the 5xx rate returns to its baseline. The server does not need a restart
   for a database or listener recovery.

### Incident checklist

- Take note of the first timestamp and the affected instances from `instance`.
- Save the relevant log window and a metrics snapshot
  (`/api/internal/metrics`) before restarting anything.
- Prefer draining and replacing an instance over restarting a healthy one.
- If data may be damaged, follow [database-recovery.md](database-recovery.md)
  and restore into a new database.

---

## 7. Configuration reference

| Variable | Default | Purpose |
| --- | --- | --- |
| `LOG_LEVEL` | `info` | minimum level written |
| `INSTANCE_ID` | `hostname:pid` | value in every log line |
| `METRICS_TOKEN` | empty | bearer token for `/api/internal/metrics`; when empty, admin session only |
| `METRICS_JSON` | `true` | allow `?format=json` on the metrics endpoint |
| `READY_DB_TIMEOUT_MS` | `2000` | readiness database probe timeout |
| `SHUTDOWN_GRACE_MS` | `10000` | forced-exit deadline during shutdown |

The application reads these at boot; restart the instance after changing them.
No paid dependency is required: logs are stdout/stderr, metrics are a text
endpoint, and the rules/dashboard are plain files.
