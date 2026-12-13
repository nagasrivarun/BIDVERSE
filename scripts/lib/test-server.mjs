/**
 * Shared helpers for the suites that start their own server instances with
 * specific configuration (session lifetime, trust-proxy, rate limits, mocked
 * providers). Keeping them separate from the long-running dev server means a
 * guard can be tested without changing the configuration of the main server.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// Environment is inherited, but every app setting is dropped so a value set by
// one test (or by the developer's shell) cannot silently reach a test server.
const APP_SETTING = /^(PORT|HOST|NODE_ENV|DATABASE_URL|PG_|PGPORT|APP_ORIGIN|PUBLIC_BASE_URL|TRUST_PROXY|RATE_LIMIT_|SESSION_|AUTH_|REGISTER_|RESET_|ROOM_CREATE_|BID_|CHAT_|POST_|COMMENT_|UPLOAD_|MAX_UPLOAD_BYTES|ALLOW_DEV_LINKS|RESEND_|MAIL_FROM|EMAIL_|GOOGLE_|OPENAI_|AI_|EMBEDDING_|TICK_LEADERSHIP|API_ORIGIN|BASE_URL)/;

function cleanEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (APP_SETTING.test(key)) delete env[key];
  if (process.env.DATABASE_URL) env.DATABASE_URL = process.env.DATABASE_URL;
  return env;
}

function stop(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode) return resolve();
    const force = setTimeout(() => child.kill("SIGKILL"), 5000);
    child.once("exit", () => {
      clearTimeout(force);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

/**
 * Starts `node server.js` with the given settings and waits for /api/health.
 * Returns the base URL, captured logs and a stop() function.
 */
export async function startServer(name, settings) {
  if (!settings.PORT) throw new Error(`startServer(${name}) needs a PORT`);
  const child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: { ...cleanEnv(), ...settings, PORT: String(settings.PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let exited = false;
  child.stdout.on("data", (chunk) => (output += String(chunk)));
  child.stderr.on("data", (chunk) => (output += String(chunk)));
  child.once("exit", () => {
    exited = true;
  });

  const base = `http://127.0.0.1:${settings.PORT}`;
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (exited) throw new Error(`server "${name}" exited during startup\n${output}`);
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return { base, pid: child.pid, logs: () => output, stop: () => stop(child) };
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await stop(child);
  throw new Error(`server "${name}" was not ready within 60s\n${output}`);
}

/** Minimal cookie-keeping HTTP client, mirroring how the browser SPA calls the API. */
export function makeClient(base, label = "client") {
  let cookie = "";
  return {
    label,
    get cookie() {
      return cookie;
    },
    set cookie(value) {
      cookie = value;
    },
    async call(path, { method = "GET", body, headers: extra, redirect = "follow" } = {}) {
      const headers = { ...(extra || {}) };
      const mutation = method !== "GET" && method !== "HEAD";
      if (mutation && !("content-type" in headers)) headers["content-type"] = "application/json";
      if (cookie) headers.cookie = cookie;
      const res = await fetch(base + path, {
        method,
        headers,
        redirect,
        body: mutation ? (typeof body === "string" ? body : JSON.stringify(body || {})) : undefined,
      });
      const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      if (setCookies.length) {
        const merged = cookie ? cookie.split("; ") : [];
        for (const value of setCookies) {
          const pair = value.split(";")[0];
          const name = pair.slice(0, pair.indexOf("="));
          const index = merged.findIndex((c) => c.startsWith(`${name}=`));
          if (index >= 0) merged[index] = pair;
          else merged.push(pair);
        }
        cookie = merged.join("; ");
      }
      let data = null;
      try {
        data = await res.json();
      } catch {
        /* non-JSON response */
      }
      return { status: res.status, data, headers: res.headers, setCookies };
    },
  };
}

export function createReporter() {
  const result = { passed: 0, failed: 0 };
  const ok = (name) => {
    result.passed++;
    console.log(`ok   ${name}`);
  };
  const fail = (name, detail) => {
    result.failed++;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  };
  const expect = (name, condition, detail) => (condition ? ok(name) : fail(name, detail));
  const summary = () => {
    console.log(`\n${result.passed} passed · ${result.failed} failed`);
    if (result.failed) process.exitCode = 1;
  };
  return { expect, ok, fail, summary, result };
}

export const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

export const randomSuffix = () => Math.random().toString(36).slice(2, 8);

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
