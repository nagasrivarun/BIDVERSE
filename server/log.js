"use strict";
const os = require("node:os");

/*
 * Structured server log.
 *
 * One JSON object per line on stdout (warn/error on stderr). Every record has a
 * timestamp, a level, a service name and an instance id so lines from several
 * backend processes can be told apart in an aggregator.
 *
 * Never pass request bodies, cookies, authorization headers, passwords, session
 * tokens, e-mail addresses or image data to this module. As a second line of
 * defence, `redact()` drops any field whose name looks sensitive.
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[String(process.env.LOG_LEVEL || "info").toLowerCase()] || LEVELS.info;
const instance = process.env.INSTANCE_ID || `${os.hostname()}:${process.pid}`;
const service = "bidverse";

const SENSITIVE_KEY = /pass(word)?|token|cookie|authorization|secret|api[_-]?key|session|email|dataurl/i;

function redact(value, depth = 0) {
  if (value == null) return value;
  if (depth > 3) return "[truncated]";
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redact(item, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY.test(key) ? "[redacted]" : redact(item, depth + 1);
    }
    return out;
  }
  if (typeof value === "string" && value.length > 500) return `${value.slice(0, 500)}…`;
  return value;
}

function emit(level, event, fields = {}) {
  if (LEVELS[level] < threshold) return;
  const record = {
    time: new Date().toISOString(),
    level,
    service,
    instance,
    event: String(event || "log"),
    ...redact(fields),
  };
  const line = `${JSON.stringify(record)}\n`;
  if (level === "error" || level === "warn") process.stderr.write(line);
  else process.stdout.write(line);
}

/** Error details that are safe to log: category, name, code and message. */
function errorFields(err, extra = {}) {
  if (!err) return { ...extra };
  return {
    errorCategory: err.category || (err.status ? `http_${err.status}` : "internal"),
    errorName: err.name,
    errorCode: err.code,
    errorMessage: String(err.message || "").slice(0, 300),
    ...extra,
  };
}

const log = {
  debug: (event, fields) => emit("debug", event, fields),
  info: (event, fields) => emit("info", event, fields),
  warn: (event, fields) => emit("warn", event, fields),
  error: (event, fields) => emit("error", event, fields),
  errorFields,
  instance,
  service,
};

module.exports = { log, redact, instance, service };
