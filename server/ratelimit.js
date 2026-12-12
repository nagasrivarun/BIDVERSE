"use strict";
const crypto = require("node:crypto");
const { ApiError } = require("./auth");
const { config } = require("./config");
const { log } = require("./log");
const metrics = require("./metrics");

/*
 * Distributed rate limiting on PostgreSQL.
 *
 * One fixed-window counter per bucket, updated with a single atomic upsert, so
 * two instances that handle the same second cannot both read "limit - 1". The
 * bucket key is `<scope>:<sha256(subject)>`: the database never stores a raw IP
 * address, username, e-mail or session token.
 *
 * If the database cannot answer, the check falls back to a process-local counter
 * and logs one line. That is degraded, not disabled: a request never passes
 * unchecked, and the fallback is capped just like the shared counter.
 *
 * Response headers (IETF RateLimit header fields, draft-ietf-httpapi-ratelimit-headers):
 *
 *   RateLimit-Limit: <limit of the governing rule>
 *   RateLimit-Remaining: <remaining requests for that rule>
 *   RateLimit-Reset: <seconds until that rule's window ends>
 *   RateLimit-Policy: <limit>;w=<window seconds>
 *   Retry-After: <seconds>   (only on 429, from the rule that refused)
 *
 * When several rules apply (for example an account rule and an IP rule), the
 * headers describe exactly one of them: the most restrictive, measured as the
 * lowest remaining/limit ratio (or the earliest reset among rules that already
 * blocked). They never combine budgets from different rules, which would
 * overstate or understate what is left. The rule name, its bucket and the
 * subject are not exposed.
 */

const WINDOW_SQL = `
  insert into rate_limits (bucket, hits, window_start, expires_at)
  values ($1, 1, now(), now() + ($2::float8 * interval '1 millisecond'))
  on conflict (bucket) do update set
    hits = case when rate_limits.expires_at <= now() then 1 else rate_limits.hits + 1 end,
    window_start = case when rate_limits.expires_at <= now() then now() else rate_limits.window_start end,
    expires_at = case when rate_limits.expires_at <= now() then now() + ($2::float8 * interval '1 millisecond') else rate_limits.expires_at end
  returning hits, expires_at
`;

const local = new Map(); // bucket -> { hits, reset }

// Optional namespace for the hashed subject. Instances that must share counters
// have to use the same value; it exists so test suites can start from an empty
// counter space on a shared database without deleting real rows.
const salt = String(process.env.RATE_LIMIT_SALT || "");

const hashSubject = (value) => crypto.createHash("sha256").update(`${salt}|${String(value)}`).digest("hex").slice(0, 32);

/** Client address for IP-scoped limits. Forwarded headers count only behind a trusted proxy. */
function clientIp(req) {
  if (config.trustProxy) {
    const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (forwarded) return forwarded;
  }
  return (req.socket && req.socket.remoteAddress) || "unknown";
}

function localConsume(bucket, limit, windowMs) {
  const now = Date.now();
  if (local.size > 4000) {
    for (const [key, entry] of local) if (entry.reset <= now) local.delete(key);
    if (local.size > 4000) local.clear();
  }
  let entry = local.get(bucket);
  if (!entry || entry.reset <= now) {
    entry = { hits: 0, reset: now + windowMs };
    local.set(bucket, entry);
  }
  entry.hits += 1;
  return {
    allowed: entry.hits <= limit,
    hits: entry.hits,
    limit,
    remaining: Math.max(0, limit - entry.hits),
    retryAfter: Math.max(1, Math.ceil((entry.reset - now) / 1000)),
    windowMs,
    source: "local",
  };
}

/** Increments (and returns) one counter. Never throws on a database fault. */
async function consume(pool, scope, subject, limit, windowMs) {
  if (!limit || limit < 1) return { allowed: true, hits: 0, limit: 0, remaining: null, retryAfter: 0, windowMs, source: "off" };
  const bucket = `${scope}:${hashSubject(subject)}`;
  try {
    const { rows } = await pool.query(WINDOW_SQL, [bucket, Math.max(1, windowMs)]);
    const row = rows[0];
    const retryAfter = Math.max(1, Math.ceil((new Date(row.expires_at).getTime() - Date.now()) / 1000));
    return {
      allowed: row.hits <= limit,
      hits: row.hits,
      limit,
      remaining: Math.max(0, limit - row.hits),
      retryAfter,
      windowMs,
      source: "postgres",
    };
  } catch (e) {
    log.warn("ratelimit_shared_unavailable", { rule: scope, source: "local", errorCategory: "database" });
    return localConsume(bucket, limit, windowMs);
  }
}

/*
 * The governing rule is the one closest to its limit, so remaining never looks
 * larger than the rule that will actually refuse the next request. Among rules
 * that have already blocked, the one with the nearest reset sets Retry-After.
 */
function governing(results) {
  const active = results.filter((r) => r.limit > 0);
  if (!active.length) return null;
  const blocked = active.filter((r) => !r.allowed);
  const pool = blocked.length ? blocked : active;
  return pool.slice().sort((a, b) => {
    const ratioA = (a.remaining || 0) / a.limit;
    const ratioB = (b.remaining || 0) / b.limit;
    if (ratioA !== ratioB) return ratioA - ratioB;
    if ((a.remaining || 0) !== (b.remaining || 0)) return (a.remaining || 0) - (b.remaining || 0);
    return (a.retryAfter || 0) - (b.retryAfter || 0);
  })[0];
}

function applyHeaders(res, result) {
  if (!res || typeof res.setHeader !== "function" || !result || !result.limit) return;
  res.setHeader("RateLimit-Limit", String(result.limit));
  res.setHeader("RateLimit-Remaining", String(Math.max(0, result.remaining ?? 0)));
  res.setHeader("RateLimit-Reset", String(Math.max(1, result.retryAfter || 1)));
  // Quota policy only: no rule name, subject or bucket identifier.
  res.setHeader("RateLimit-Policy", `${result.limit};w=${Math.max(1, Math.round((result.windowMs || 1000) / 1000))}`);
}

/**
 * Enforces one or more named rules for one request.
 *
 * `specs` is a list of `{ key, subject, preset? }` (or a bare rule name).
 * Every rule is counted, then the response headers describe the single most
 * restrictive rule. A 429 is thrown if any rule blocked, with Retry-After from
 * the blocking rule that resets soonest.
 */
async function enforceMany(pool, res, specs) {
  const results = [];
  for (const spec of specs) {
    const key = typeof spec === "string" ? spec : spec.key;
    const rule = (typeof spec === "object" && spec.preset) || config.rateLimits[key];
    if (!rule) throw new Error(`unknown rate-limit rule ${key}`);
    const subject = typeof spec === "object" ? spec.subject : spec;
    results.push({ key, ...(await consume(pool, key, subject, rule.limit, rule.windowMs)) });
  }
  const lead = governing(results);
  applyHeaders(res, lead);
  const blocked = results.filter((r) => r.limit > 0 && !r.allowed);
  if (blocked.length) {
    const refusal = blocked.slice().sort((a, b) => a.retryAfter - b.retryAfter)[0];
    res.setHeader("Retry-After", String(refusal.retryAfter));
    for (const rule of blocked) metrics.inc("bidverse_ratelimit_rejections_total", { rule: rule.key });
    const error = new ApiError(429, "Too many requests. Try again later.");
    error.retryAfter = refusal.retryAfter;
    throw error;
  }
  return { results, governing: lead };
}

/** Enforces one named rule for one subject. */
async function enforce(pool, res, key, subject, preset) {
  return enforceMany(pool, res, [{ key, subject, preset }]);
}

/** Deletes expired buckets. Called on a timer so the table cannot grow forever. */
async function sweep(pool) {
  try {
    const { rowCount } = await pool.query("delete from rate_limits where expires_at <= now()");
    return rowCount || 0;
  } catch (e) {
    log.warn("ratelimit_sweep_failed", { errorCategory: "database" });
    return 0;
  }
}

function startJanitor(pool, everyMs = 60000) {
  const timer = setInterval(() => sweep(pool), Math.max(5000, everyMs));
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = { consume, enforce, enforceMany, clientIp, sweep, startJanitor, hashSubject, governing };
