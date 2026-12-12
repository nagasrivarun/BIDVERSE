"use strict";

/*
 * Small in-process metrics registry with a Prometheus text exposition.
 *
 * Labels must stay bounded: route templates, status codes, result names and
 * rule names only. Room codes, usernames, e-mail addresses, session ids and raw
 * IP addresses are never used as label values.
 */

const MAX_SERIES = 2000;
const SERIES_PER_METRIC = 200;
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const collectors = new Map();

const metrics = new Map(); // name -> { type, help, series: Map<key, value> }

function metric(name, type, help) {
  let entry = metrics.get(name);
  if (!entry) {
    if (!NAME_RE.test(name)) throw new Error(`invalid metric name ${name}`);
    entry = { type, help, series: new Map() };
    metrics.set(name, entry);
  }
  return entry;
}

function labelKey(labels) {
  const entries = Object.entries(labels || {})
    .filter(([, value]) => value != null && value !== "")
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return entries.map(([key, value]) => `${key}="${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`).join(",");
}

function bump(entry, key, delta) {
  if (entry.series.size >= SERIES_PER_METRIC && !entry.series.has(key)) return;
  entry.series.set(key, (entry.series.get(key) || 0) + delta);
}

function inc(name, labels, value = 1) {
  const entry = metric(name, "counter", "");
  bump(entry, labelKey(labels), value);
}

function set(name, labels, value) {
  const entry = metric(name, "gauge", "");
  const key = labelKey(labels);
  if (entry.series.size >= SERIES_PER_METRIC && !entry.series.has(key)) return;
  entry.series.set(key, Number(value) || 0);
}

function observe(name, labels, value) {
  const entry = metric(name, "histogram", "");
  const key = labelKey(labels);
  if (entry.series.size >= SERIES_PER_METRIC && !entry.series.has(key)) return;
  let series = entry.series.get(key);
  if (!series) {
    series = { buckets: new Array(BUCKETS.length).fill(0), sum: 0, count: 0 };
    entry.series.set(key, series);
  }
  const seconds = Number(value) || 0;
  series.sum += seconds;
  series.count += 1;
  for (let i = 0; i < BUCKETS.length; i += 1) {
    if (seconds <= BUCKETS[i]) series.buckets[i] += 1;
  }
}

/** A function called at scrape time, for values that are read from another object. */
function collector(name, fn) {
  collectors.set(name, fn);
}

/** Runs every collector once; a failing collector must not break the scrape. */
function refresh() {
  for (const [name, fn] of collectors) {
    try {
      fn();
    } catch (e) {
      inc("bidverse_metrics_collector_errors_total", { collector: name });
    }
  }
}

function formatLabels(prefix) {
  return prefix ? `{${prefix}}` : "";
}

function renderPrometheus() {
  refresh();
  const totalSeries = [...metrics.values()].reduce((sum, entry) => sum + entry.series.size, 0);
  if (totalSeries > MAX_SERIES) {
    // Keep the scrape bounded even if a caller mislabels a metric.
    metrics.get("bidverse_metrics_series_dropped_total") || metric("bidverse_metrics_series_dropped_total", "counter", "");
    inc("bidverse_metrics_series_dropped_total", {}, 1);
  }
  const lines = [];
  for (const [name, entry] of [...metrics.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (entry.type === "histogram") {
      lines.push(`# HELP ${name} ${entry.help || name}`);
      lines.push(`# TYPE ${name} histogram`);
      for (const [key, series] of entry.series) {
        for (let i = 0; i < BUCKETS.length; i += 1) {
          const bucketLabels = formatLabels([key, `le="${BUCKETS[i]}"`].filter(Boolean).join(","));
          lines.push(`${name}_bucket${bucketLabels} ${series.buckets[i]}`);
        }
        const infLabels = formatLabels([key, 'le="+Inf"'].filter(Boolean).join(","));
        lines.push(`${name}_bucket${infLabels} ${series.count}`);
        lines.push(`${name}_sum${formatLabels(key)} ${series.sum}`);
        lines.push(`${name}_count${formatLabels(key)} ${series.count}`);
      }
      continue;
    }
    lines.push(`# HELP ${name} ${entry.help || name}`);
    lines.push(`# TYPE ${name} ${entry.type}`);
    for (const [key, value] of entry.series) lines.push(`${name}${formatLabels(key)} ${value}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Plain object for tests and the JSON surface of the metrics endpoint. */
function snapshot() {
  refresh();
  const out = {};
  for (const [name, entry] of metrics) {
    out[name] = {};
    for (const [key, value] of entry.series) out[name][key || "_"] = entry.type === "histogram" ? { count: value.count, sum: value.sum } : value;
  }
  return out;
}

function reset() {
  metrics.clear();
  collectors.clear();
}

/*
 * Families are registered up front so a scrape still names them before their
 * first observation. Prometheus consumers can then alert on "absent()" being
 * false from the first scrape of a process.
 */
const PREDEFINED = [
  ["bidverse_http_requests_total", "counter", "HTTP requests by method, route template and status"],
  ["bidverse_http_request_duration_seconds", "histogram", "HTTP request duration by route template"],
  ["bidverse_http_errors_total", "counter", "HTTP responses with status 5xx"],
  ["bidverse_ws_connections_total", "counter", "WebSocket connections accepted"],
  ["bidverse_ws_connections_active", "gauge", "WebSocket connections currently open"],
  ["bidverse_ws_connections_closed_total", "counter", "WebSocket connections closed"],
  ["bidverse_ws_connection_failures_total", "counter", "WebSocket connection failures by reason"],
  ["bidverse_ws_reconnects_total", "counter", "WebSocket connections for a recently seen session"],
  ["bidverse_ws_room_pushes_total", "counter", "Room snapshots pushed to local sockets"],
  ["bidverse_bus_listener_connected", "gauge", "1 when this instance holds the notification listener"],
  ["bidverse_bus_listener_reconnects_total", "counter", "Notification listener reconnections"],
  ["bidverse_bus_notifications_received_total", "counter", "Cross-instance room notifications received"],
  ["bidverse_bus_publish_failures_total", "counter", "Failed notification publishes"],
  ["bidverse_bus_delivery_failures_total", "counter", "Failed local deliveries of a cross-instance notification"],
  ["bidverse_realtime_resync_total", "counter", "Local room resynchronisations after a listener connect"],
  ["bidverse_db_pool_connections", "gauge", "PostgreSQL pool connections by state"],
  ["bidverse_db_pool_errors_total", "counter", "Idle PostgreSQL client errors"],
  ["bidverse_db_queries_total", "counter", "Database queries by result"],
  ["bidverse_db_query_failures_total", "counter", "Database query failures"],
  ["bidverse_db_query_duration_seconds", "histogram", "Database query duration"],
  ["bidverse_auction_bids_total", "counter", "Auction bids by result"],
  ["bidverse_auction_ticks_total", "counter", "Auction timer ticks"],
  ["bidverse_auction_ticks_skipped_total", "counter", "Auction ticks skipped because the previous one was still running"],
  ["bidverse_auction_tick_drift_seconds", "gauge", "Absolute deviation of the auction tick from its 500 ms cadence"],
  ["bidverse_ratelimit_rejections_total", "counter", "Requests refused by a rate-limit rule"],
  ["bidverse_uploads_total", "counter", "Upload attempts by result and kind"],
  ["bidverse_upload_quota_rejections_total", "counter", "Uploads refused by a storage quota"],
  ["bidverse_unhandled_rejections_total", "counter", "Unhandled promise rejections"],
  ["bidverse_metrics_collector_errors_total", "counter", "Metric collectors that threw during a scrape"],
];
for (const [name, type, help] of PREDEFINED) metric(name, type, help);

/** Standard process metrics; called by the default collector registration. */
function registerProcessCollector() {
  collector("process", () => {
    const memory = process.memoryUsage();
    set("process_resident_memory_bytes", {}, memory.rss);
    set("process_heap_used_bytes", {}, memory.heapUsed);
    set("process_heap_total_bytes", {}, memory.heapTotal);
    set("process_uptime_seconds", {}, Math.round(process.uptime()));
  });
}

module.exports = {
  inc,
  set,
  observe,
  collector,
  renderPrometheus,
  snapshot,
  reset,
  registerProcessCollector,
  BUCKETS,
};
