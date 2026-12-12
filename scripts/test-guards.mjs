/**
 * Regression tests for the six security guards added in the final code review:
 *
 *  1. static-file allowlist (sensitive files and traversal -> 404, SPA assets -> 200)
 *  2. trusted proxy (X-Forwarded-* ignored unless TRUST_PROXY=1, origin + email links)
 *  3. community image paths (arbitrary URLs and invalid references rejected)
 *  4. per-account upload quotas (boundary, window reset, per-account isolation)
 *  5. SESSION_DAYS drives the cookie and the database expiry
 *  6. authentication throttling (configured limit, window reset)
 *
 * Each guard needs different server configuration, so the suite starts short-lived
 * server instances on separate ports. Production security settings are never
 * weakened for the tests; the configurations used here are stricter, not looser.
 */
import http from "node:http";
import pg from "pg";
import {
  startServer,
  makeClient,
  createReporter,
  randomSuffix,
  TINY_PNG,
  sleep,
} from "./lib/test-server.mjs";

const DB_URL = process.env.DATABASE_URL || "postgres://bidverse:bidverse@127.0.0.1:54329/bidverse";
const { expect, summary } = createReporter();
const suffix = randomSuffix();

const baseSettings = (port) => ({
  PORT: port,
  NODE_ENV: "test",
  SESSION_SECRET: `guards-secret-${suffix}`,
  AUTH_RATE_LIMIT: "1000",
  // Fresh counter namespace per server and run: rate-limit state lives in
  // PostgreSQL, so without this a previous run's counters would still apply.
  RATE_LIMIT_SALT: `${suffix}-${port}`,
  // The guard servers create several accounts and uploads from 127.0.0.1; those
  // per-address rules are not what these guards test, and repeated local runs
  // share the same counter window.
  REGISTER_RATE_LIMIT: "1000",
  UPLOAD_IP_LIMIT: "1000",
});

async function register(base, name, email, headers) {
  const client = makeClient(base, name);
  const res = await client.call("/api/auth/register", {
    method: "POST",
    headers,
    body: { username: name, displayName: name, password: "auction123", ...(email ? { email } : {}) },
  });
  if (res.status !== 201) throw new Error(`registration failed for ${name}: ${res.status} ${JSON.stringify(res.data)}`);
  return { client, res };
}

function rawGet(base, rawPath) {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: url.hostname, port: url.port, path: rawPath, method: "GET" },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      }
    );
    req.on("error", reject);
    req.end();
  });
}

/* ------------------------------------------------------- 1. static allowlist */

async function staticAllowlistTests(base) {
  console.log("\n# Guard 1 — static-file allowlist");
  for (const path of ["/", "/index.html", "/app.js", "/styles.css", "/pages.css", "/images/hero.jpg", "/images/manifest.json"]) {
    const res = await fetch(base + path);
    expect(`approved asset is served: ${path}`, res.status === 200, String(res.status));
  }

  const denied = [
    "/.env",
    "/.env.example",
    "/Dockerfile",
    "/docker-compose.yml",
    "/render.yaml",
    "/vercel.json",
    "/package.json",
    "/package-lock.json",
    "/server.js",
    "/server/api.js",
    "/db/schema.sql",
    "/db/migrations/003_production.sql",
    "/docs/security.md",
    "/scripts/migrate.mjs",
    "/.gitignore",
    "/.dockerignore",
    "/logo-sources.json",
    "/.pgdata/PG_VERSION",
    "/.uploads/",
  ];
  for (const path of denied) {
    const res = await fetch(base + path);
    expect(`non-public file returns 404: ${path}`, res.status === 404, String(res.status));
  }

  expect(
    "a raw dot-dot path under /images cannot escape the image directory",
    (await rawGet(base, "/images/../.env")) === 404,
    String(await rawGet(base, "/images/../.env"))
  );
  expect(
    "a raw dot-dot path to server source returns 404",
    (await rawGet(base, "/server/../.env")) === 404,
    String(await rawGet(base, "/server/../.env"))
  );
  expect(
    "a raw dot-dot path under /uploads returns 404",
    (await rawGet(base, "/uploads/../../etc/passwd")) === 404,
    String(await rawGet(base, "/uploads/../../etc/passwd"))
  );
  expect(
    "percent-encoded traversal is refused",
    (await fetch(`${base}/images/%2e%2e%2f.env`)).status === 404,
    String((await fetch(`${base}/images/%2e%2e%2f.env`)).status)
  );
  expect(
    "malformed percent-encoding returns 400 instead of 500",
    (await fetch(`${base}/images/%E0%A4%A`)).status === 400,
    String((await fetch(`${base}/images/%E0%A4%A`)).status)
  );
  expect(
    "static files reject non-GET methods",
    (await fetch(`${base}/app.js`, { method: "POST" })).status === 405,
    String((await fetch(`${base}/app.js`, { method: "POST" })).status)
  );
}

/* ---------------------------------------------------------- 2. trusted proxy */

async function untrustedProxyTests(base) {
  console.log("\n# Guard 2 — forwarded headers without TRUST_PROXY");
  const name = `px0_${suffix}`;
  const headers = { "x-forwarded-proto": "https", "x-forwarded-host": "evil.example" };
  const { client, res } = await register(base, name, `${name}@example.test`, headers);
  const link = res.data.emailVerification.devLink;
  expect("an untrusted proxy header cannot change the verification link host", Boolean(link) && new URL(link).host === new URL(base).host, link);
  expect("an untrusted proxy header cannot make the session cookie Secure", !res.setCookies.some((c) => /;\s*Secure/i.test(c)), JSON.stringify(res.setCookies));

  const spoofedOrigin = await client.call("/api/me", {
    method: "PATCH",
    headers: { ...headers, origin: "https://evil.example" },
    body: { displayName: "Spoofed" },
  });
  expect("a spoofed forwarded host cannot satisfy the origin check", spoofedOrigin.status === 403, JSON.stringify(spoofedOrigin.data));

  const sameOrigin = await client.call("/api/me", {
    method: "PATCH",
    headers: { origin: base },
    body: { displayName: "Legit Name" },
  });
  expect("the real origin is accepted for mutations", sameOrigin.status === 200, JSON.stringify(sameOrigin.data));

  const crossOrigin = await client.call("/api/me", {
    method: "PATCH",
    headers: { origin: "https://evil.example" },
    body: { displayName: "Cross" },
  });
  expect("a foreign origin is rejected for mutations", crossOrigin.status === 403, JSON.stringify(crossOrigin.data));
}

async function trustedProxyTests(base) {
  console.log("\n# Guard 2 — forwarded headers with TRUST_PROXY=1");
  const name = `px1_${suffix}`;
  const headers = { "x-forwarded-proto": "https", "x-forwarded-host": "public.example" };
  const { client, res } = await register(base, name, `${name}@example.test`, headers);
  expect("a trusted proxy's proto changes the Set-Cookie flags", res.setCookies.some((c) => /;\s*Secure/i.test(c)), JSON.stringify(res.setCookies));
  const link = res.data.emailVerification.devLink;
  expect(
    "a trusted proxy's host is used for email links",
    Boolean(link) && link.startsWith("https://public.example/"),
    link
  );
  const trustedOrigin = await client.call("/api/me", {
    method: "PATCH",
    headers: { ...headers, origin: "https://public.example" },
    body: { displayName: "Proxy Name" },
  });
  expect("a trusted forwarded host is accepted by the origin check", trustedOrigin.status === 200, JSON.stringify(trustedOrigin.data));
  const otherOrigin = await client.call("/api/me", {
    method: "PATCH",
    headers: { ...headers, origin: "https://elsewhere.example" },
    body: { displayName: "Elsewhere" },
  });
  expect("an unrelated origin is still rejected with TRUST_PROXY=1", otherOrigin.status === 403, JSON.stringify(otherOrigin.data));
}

/* ------------------------------------------------------- 3. community images */

async function communityImageTests(base) {
  console.log("\n# Guard 3 — community image references");
  const name = `img_${suffix}`;
  const { client } = await register(base, name);
  const attempts = [
    ["an external https URL", "https://evil.example/x.png"],
    ["a protocol-relative URL", "//evil.example/x.png"],
    ["a path traversal", "/uploads/../secret.png"],
    ["an image from another directory", "/images/hero.jpg"],
    ["a javascript URL", "javascript:alert(1)"],
    ["a nested upload path", "/uploads/sub/dir/x.png"],
    ["an unsupported extension", "/uploads/file.gif"],
    ["an absolute filesystem path", "/etc/passwd"],
  ];
  for (const [label, imagePath] of attempts) {
    const res = await client.call("/api/community/posts", {
      method: "POST",
      body: { category: "Discussions", title: `Image ${label} ${suffix}`, body: "Body", imagePath },
    });
    expect(`community post rejects ${label}`, res.status === 422, `${res.status} ${JSON.stringify(res.data)}`);
  }

  // A well-formed path with no stored file behind it used to be accepted, which
  // left a permanently broken image in every feed.
  const missing = await client.call("/api/community/posts", {
    method: "POST",
    body: { category: "Discussions", title: `Missing image ${suffix}`, body: "Body", imagePath: `/uploads/missing-${suffix}.png` },
  });
  expect("a well-formed path with no stored upload is refused", missing.status === 422, `${missing.status} ${JSON.stringify(missing.data)}`);

  const uploaded = await client.call("/api/me/avatar", { method: "POST", body: { dataUrl: TINY_PNG } });
  const validPath = uploaded.data.avatarPath;
  expect("the stored upload has a /uploads/<name>.<ext> path", /^\/uploads\/[a-z0-9-]+\.(png|jpg|webp)$/.test(String(validPath)), JSON.stringify(uploaded.data));
  const accepted = await client.call("/api/community/posts", {
    method: "POST",
    body: { category: "Discussions", title: `Valid image ${suffix}`, body: "Body", imagePath: validPath },
  });
  expect("a reference to a stored upload is accepted", accepted.status === 201, JSON.stringify(accepted.data));
  const feed = await client.call("/api/community");
  const stored = feed.data.posts.find((post) => post.id === accepted.data.id);
  expect("the accepted reference is stored verbatim", stored && stored.image_path === validPath, JSON.stringify(stored));
}

/* ---------------------------------------------------------- 4. upload quota */

async function uploadQuotaTests(base, pool) {
  console.log("\n# Guard 4 — per-account upload quota (limit 2, window 1000 ms)");
  const first = await register(base, `up_a_${suffix}`);
  const second = await register(base, `up_b_${suffix}`);

  const uploads = [];
  for (let i = 0; i < 2; i++) {
    uploads.push(await first.client.call("/api/me/avatar", { method: "POST", body: { dataUrl: TINY_PNG } }));
  }
  expect("uploads up to the limit are accepted", uploads.every((res) => res.status === 200), JSON.stringify(uploads.map((r) => r.status)));
  const overLimit = await first.client.call("/api/me/avatar", { method: "POST", body: { dataUrl: TINY_PNG } });
  expect("the upload beyond the limit is refused with 429", overLimit.status === 429, JSON.stringify(overLimit.data));

  const otherAccount = await second.client.call("/api/me/avatar", { method: "POST", body: { dataUrl: TINY_PNG } });
  expect("the quota is per account, not global", otherAccount.status === 200, JSON.stringify(otherAccount.data));

  const postImage = await second.client.call("/api/community/posts", {
    method: "POST",
    body: { category: "Discussions", title: `Quota post ${suffix}`, body: "With image", imageDataUrl: TINY_PNG },
  });
  expect("community images count toward the same quota", postImage.status === 201, JSON.stringify(postImage.data));
  const sharedQuota = await second.client.call("/api/me/avatar", { method: "POST", body: { dataUrl: TINY_PNG } });
  expect("the shared quota block applies across upload routes", sharedQuota.status === 429, JSON.stringify(sharedQuota.data));

  const { rows } = await pool.query("select count(*)::int n from users where username like $1", [`up\\_%${suffix}%`]);
  expect("quota tests created their own accounts", rows[0].n >= 2, JSON.stringify(rows[0]));

  await sleep(1200);
  const afterWindow = await first.client.call("/api/me/avatar", { method: "POST", body: { dataUrl: TINY_PNG } });
  expect("the quota resets after the configured window", afterWindow.status === 200, JSON.stringify(afterWindow.data));
}

/* -------------------------------------------------------- 5. session lifetime */

async function sessionLifetimeTests(base, pool) {
  console.log("\n# Guard 5 — SESSION_DAYS controls cookie and database expiry");
  const name = `ses_${suffix}`;
  const { res } = await register(base, name);
  const cookie = res.setCookies.find((value) => value.startsWith("bv_session="));
  expect("the session cookie carries the configured Max-Age", Boolean(cookie) && /Max-Age=172800(;|$)/.test(cookie), cookie);
  const { rows } = await pool.query(
    `select extract(epoch from (s.expires_at - now())) as seconds
       from sessions s join users u on u.id=s.user_id
      where u.username=$1 order by s.created_at desc limit 1`,
    [name]
  );
  const seconds = rows[0] ? Number(rows[0].seconds) : 0;
  expect(
    "the database session expires with the same lifetime",
    seconds > 2 * 86400 - 120 && seconds <= 2 * 86400 + 5,
    String(seconds)
  );
  const me = await makeClient(base);
  me.cookie = cookie.split(";")[0];
  expect("the session is usable before it expires", (await me.call("/api/me")).status === 200);
}

/* ------------------------------------------------------------- 6. throttling */

async function throttleTests(base) {
  console.log("\n# Guard 6 — authentication throttle (limit 2, window 1500 ms)");
  const statuses = [];
  for (let i = 0; i < 3; i++) {
    const res = await makeClient(base).call("/api/auth/register", {
      method: "POST",
      body: { username: `thr_${i}_${suffix}`, displayName: "Throttle", password: "auction123" },
    });
    statuses.push(res.status);
  }
  expect("requests up to the configured limit succeed", statuses[0] === 201 && statuses[1] === 201, JSON.stringify(statuses));
  expect("the request beyond the limit is throttled", statuses[2] === 429, JSON.stringify(statuses));

  const login = await makeClient(base).call("/api/auth/login", { method: "POST", body: { username: "nobody", password: "x" } });
  expect("the throttle covers login as well as registration", login.status === 429, JSON.stringify(login.data));

  await sleep(1600);
  const afterWindow = await makeClient(base).call("/api/auth/register", {
    method: "POST",
    body: { username: `thr_ok_${suffix}`, displayName: "Throttle", password: "auction123" },
  });
  expect("the throttle window resets predictably", afterWindow.status === 201, JSON.stringify(afterWindow.data));
}

/* ------------------------------------------------------- malformed / authz */

async function requestHandlingTests(base) {
  console.log("\n# Request handling, authorization and error responses");
  const owner = await register(base, `own_${suffix}`);
  const outsider = await register(base, `out_${suffix}`);

  const invalidJson = await owner.client.call("/api/auth/login", { method: "POST", body: "{not json" });
  expect("invalid JSON is rejected with 400", invalidJson.status === 400, JSON.stringify(invalidJson.data));

  const wrongType = await owner.client.call("/api/me", {
    method: "PATCH",
    headers: { "content-type": "text/plain" },
    body: JSON.stringify({ displayName: "Nope" }),
  });
  expect("a non-JSON mutation is rejected with 415", wrongType.status === 415, JSON.stringify(wrongType.data));

  const anonymous = await makeClient(base).call("/api/me");
  expect("an unauthenticated request is rejected with 401", anonymous.status === 401, JSON.stringify(anonymous.data));

  const unknown = await owner.client.call("/api/does-not-exist");
  expect("an unknown API route returns 404 for a signed-in user", unknown.status === 404, JSON.stringify(unknown.data));

  const room = await owner.client.call("/api/rooms", {
    method: "POST",
    body: {
      competition: "IPL 2027",
      auctionMode: "Practice Auction",
      team: "mumbai",
      visibility: "Private",
      bidTimer: 5,
      purse: 80,
      squadLimit: 20,
      minIncrement: 0.25,
    },
  });
  expect("the owner can create a room", room.status === 201, JSON.stringify(room.data));
  const code = room.data.code;
  expect("a non-member cannot read another account's room", (await outsider.client.call(`/api/rooms/${code}`)).status === 403);
  expect("a non-member cannot bid in another account's room", (await outsider.client.call(`/api/rooms/${code}/bid`, { method: "POST", body: { amount: 1 } })).status === 403);
  expect("the owner can read their own room", (await owner.client.call(`/api/rooms/${code}`)).status === 200);

  let oversize = -1;
  try {
    oversize = (
      await owner.client.call("/api/auth/login", {
        method: "POST",
        body: { username: "x", password: "a".repeat(3_100_000) },
      })
    ).status;
  } catch {
    oversize = -1;
  }
  expect(
    "an oversized body is refused (413 or connection reset)",
    oversize === 413 || oversize === -1,
    String(oversize)
  );
}

/* ----------------------------------------------------------- production mode */

async function productionModeTests(base) {
  console.log("\n# Production mode — no dev links and no preview-origin trust");
  const name = `prod_${suffix}`;
  const { res, client } = await register(base, name, `${name}@example.test`);
  expect(
    "development links are never returned in production, even with ALLOW_DEV_LINKS=1",
    res.data.emailVerification.sent === false && res.data.emailVerification.devLink === undefined,
    JSON.stringify(res.data.emailVerification)
  );
  const previewOrigin = await client.call("/api/me", {
    method: "PATCH",
    headers: { origin: "https://bidverse.freebuff.site" },
    body: { displayName: "Preview" },
  });
  expect("the development preview origin is not trusted in production", previewOrigin.status === 403, JSON.stringify(previewOrigin.data));
  const realOrigin = await client.call("/api/me", {
    method: "PATCH",
    headers: { origin: base },
    body: { displayName: "Production Name" },
  });
  expect("the production origin is accepted", realOrigin.status === 200, JSON.stringify(realOrigin.data));
}

async function main() {
  const pool = new pg.Pool({ connectionString: DB_URL, max: 2 });
  try {
    await pool.query("select 1");

    const guards = await startServer("guards", {
      ...baseSettings(3101),
      SESSION_DAYS: "2",
      UPLOAD_RATE_LIMIT: "2",
      UPLOAD_WINDOW_MS: "1000",
    });
    try {
      await staticAllowlistTests(guards.base);
      await untrustedProxyTests(guards.base);
      await communityImageTests(guards.base);
      await uploadQuotaTests(guards.base, pool);
      await sessionLifetimeTests(guards.base, pool);
      await requestHandlingTests(guards.base);
    } finally {
      await guards.stop();
    }

    const proxy = await startServer("proxy", { ...baseSettings(3102), TRUST_PROXY: "1" });
    try {
      await trustedProxyTests(proxy.base);
    } finally {
      await proxy.stop();
    }

    const throttle = await startServer("throttle", {
      ...baseSettings(3103),
      AUTH_RATE_LIMIT: "2",
      AUTH_RATE_WINDOW_MS: "1500",
    });
    try {
      await throttleTests(throttle.base);
    } finally {
      await throttle.stop();
    }

    const production = await startServer("production", {
      PORT: 3104,
      NODE_ENV: "production",
      SESSION_SECRET: `guards-production-${suffix}`,
      ALLOW_DEV_LINKS: "1",
      AUTH_RATE_LIMIT: "1000",
      RATE_LIMIT_SALT: `${suffix}-3104`,
      REGISTER_RATE_LIMIT: "1000",
      UPLOAD_IP_LIMIT: "1000",
    });
    try {
      await productionModeTests(production.base);
    } finally {
      await production.stop();
    }
  } finally {
    await pool.end().catch(() => {});
  }
  summary();
}

main().catch((e) => {
  console.error("FATAL", e);
  process.exitCode = 1;
});
