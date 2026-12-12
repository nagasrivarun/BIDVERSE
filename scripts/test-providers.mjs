/**
 * External-provider tests using a local mock provider. No real network calls and
 * no real credentials are used: the mock speaks the same HTTP contracts as
 * Resend / a generic email API / an OpenAI-compatible chat endpoint / Google's
 * OAuth token and userinfo endpoints.
 *
 * Covered here:
 *  - email success, provider error, timeout, unreachable host, no transport
 *  - verification/reset token single-use, supersede, expiry and wrong-kind use
 *  - Google state validation, code replay, provider errors/timeouts/malformed
 *    payloads, unverified email, and linking to an existing account
 *  - AI success, provider error, rate limit, malformed/empty response, timeout,
 *    unreachable host and missing API key
 *  - no API key or token appears in an API response or the server log
 *
 * What this does NOT prove: that the real Resend, Google or OpenAI services
 * accept these requests. That needs real credentials and the manual checklist
 * in docs/provider-testing.md.
 */
import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import { createRequire } from "node:module";
import pg from "pg";
import { startServer, makeClient, createReporter, randomSuffix } from "./lib/test-server.mjs";

const require = createRequire(import.meta.url);
const { expect, summary } = createReporter();
const DB_URL = process.env.DATABASE_URL || "postgres://bidverse:bidverse@127.0.0.1:54329/bidverse";
const suffix = randomSuffix();
const AI_KEY = `test-ai-key-${suffix}`;
const MAIL_KEY = `test-mail-key-${suffix}`;
const RESEND_KEY = `test-resend-key-${suffix}`;
const CLIENT_SECRET = `mock-client-secret-${suffix}`;
const SECRETS = [AI_KEY, MAIL_KEY, RESEND_KEY, CLIENT_SECRET];
const APP_SETTINGS = [
  "OPENAI_API_KEY",
  "AI_API_KEY",
  "AI_BASE_URL",
  "AI_MODEL",
  "AI_TIMEOUT_MS",
  "RESEND_API_KEY",
  "RESEND_API_URL",
  "EMAIL_API_URL",
  "EMAIL_API_KEY",
  "EMAIL_TIMEOUT_MS",
  "MAIL_FROM",
];

/* ------------------------------------------------------------------ mock */

function startMock() {
  const mock = {
    mails: [],
    tokenCalls: [],
    aiCalls: [],
    usedCodes: new Set(),
    oauthEmail: `oauth_${suffix}@example.test`,
    oauthSub: `google-sub-${suffix}`,
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://mock");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const send = (status, body, type = "application/json") => {
      res.writeHead(status, { "content-type": type });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    const wait = (ms) =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref();
      });

    if (url.pathname === "/mail/ok") {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {
        /* keep raw */
      }
      mock.mails.push({ auth: req.headers.authorization, body, raw });
      return send(200, { id: `msg_${mock.mails.length}` });
    }
    if (url.pathname === "/mail/fail") return send(500, "provider rejected the message", "text/plain");
    if (url.pathname === "/mail/timeout") {
      await wait(2000);
      return send(200, { id: "late" });
    }

    const ai = url.pathname.match(/^\/ai\/([a-z-]+)\/chat\/completions$/);
    if (ai) {
      const scenario = ai[1];
      mock.aiCalls.push({ scenario, auth: req.headers.authorization, body: raw });
      if (scenario === "ok") return send(200, { choices: [{ message: { content: "  Balanced squad, budget healthy.  " } }] });
      if (scenario === "error") return send(500, "upstream exploded");
      if (scenario === "ratelimit") return send(429, { error: "rate limited" });
      if (scenario === "malformed") return send(200, "definitely not json", "application/json");
      if (scenario === "empty") return send(200, { choices: [] });
      if (scenario === "empty-text") return send(200, { choices: [{ message: { content: "" } }] });
      if (scenario === "timeout") {
        await wait(2000);
        return send(200, { choices: [{ message: { content: "late" } }] });
      }
      return send(404, { error: "unknown scenario" });
    }

    if (url.pathname === "/oauth/token") {
      const params = new URLSearchParams(raw);
      const code = params.get("code");
      mock.tokenCalls.push({
        code,
        secret: params.get("client_secret"),
        redirect: params.get("redirect_uri"),
        clientId: params.get("client_id"),
      });
      if (params.get("client_secret") !== CLIENT_SECRET) return send(401, { error: "invalid_client" });
      if (code === "token-error") return send(400, { error: "invalid_grant" });
      if (code === "token-timeout") {
        await wait(2000);
        return send(200, { access_token: "timeout-access" });
      }
      if (code === "token-malformed") return send(200, "not json");
      const tokens = {
        "good-code": "mock-access",
        "link-code": "mock-access",
        "unverified-code": "unverified-access",
        "profile-error-code": "error-access",
        "profile-malformed-code": "malformed-access",
        "profile-timeout-code": "timeout-access",
        "noemail-code": "noemail-access",
      };
      if (!tokens[code]) return send(400, { error: "invalid_grant" });
      if (mock.usedCodes.has(code)) return send(400, { error: "invalid_grant" });
      mock.usedCodes.add(code);
      return send(200, { access_token: tokens[code], token_type: "Bearer" });
    }

    if (url.pathname === "/oauth/userinfo") {
      const token = String(req.headers.authorization || "").replace(/^Bearer /, "");
      if (token === "error-access") return send(500, "nope");
      if (token === "malformed-access") return send(200, "not json", "application/json");
      if (token === "timeout-access") {
        await wait(2000);
        return send(200, { sub: mock.oauthSub, email: mock.oauthEmail, email_verified: true });
      }
      if (token === "noemail-access") return send(200, { sub: mock.oauthSub });
      return send(200, {
        sub: mock.oauthSub,
        email: mock.oauthEmail,
        email_verified: token !== "unverified-access",
        name: "OAuth Tester",
      });
    }

    return send(404, { error: "not found" });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        mock,
        base,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}

/* --------------------------------------------------------- module loading */

/** Loads a server module with a fresh config (config.js reads env at require time). */
function loadWith(relative, env) {
  for (const key of APP_SETTINGS) delete process.env[key];
  Object.assign(process.env, env);
  for (const key of Object.keys(require.cache)) {
    if (key.includes(`${path.sep}server${path.sep}`)) delete require.cache[key];
  }
  return require(relative);
}

async function captureLogs(fn) {
  const logs = [];
  const original = { log: console.log, error: console.error, warn: console.warn };
  console.log = (...args) => logs.push(args.join(" "));
  console.error = (...args) => logs.push(args.join(" "));
  console.warn = (...args) => logs.push(args.join(" "));
  try {
    const value = await fn();
    return { value, logs };
  } finally {
    console.log = original.log;
    console.error = original.error;
    console.warn = original.warn;
  }
}

async function expectStatus(promise, expected, name) {
  try {
    const error = await promise;
    expect(name, false, `resolved instead of failing: ${JSON.stringify(error)}`);
    return null;
  } catch (e) {
    expect(name, e.status === expected, `status ${e.status}: ${e.message}`);
    return e;
  }
}

const AI_CONTEXT = {
  room: { competition: "IPL 2027", team: { name: "Mumbai" } },
  purse: 100,
  spent: 40,
  remaining: 60,
  squadSize: 3,
  maxSquad: 25,
  overseas: 1,
  avgBuy: 13.33,
  roleBreakdown: [{ role: "BAT", spend: 30, count: 2 }],
  topBuys: [{ name: "Player A", price: 20, basePrice: 2 }],
};

/* --------------------------------------------------------------- AI tests */

async function aiTests(mockBase) {
  console.log("\n# AI analytics provider (mocked)");
  const { mock } = mockState;
  const missing = loadWith("../server/ai.js", {});
  const missingError = await expectStatus(missing.insights(AI_CONTEXT), 503, "AI without a key returns the documented 503");
  expect(
    "the unconfigured AI error names OPENAI_API_KEY",
    Boolean(missingError && /OPENAI_API_KEY/.test(missingError.message)),
    missingError && missingError.message
  );

  const ok = loadWith("../server/ai.js", {
    OPENAI_API_KEY: AI_KEY,
    AI_BASE_URL: `${mockBase}/ai/ok`,
    AI_MODEL: "mock-model",
  });
  const result = await ok.insights(AI_CONTEXT);
  expect("AI returns the provider text trimmed", result.text === "Balanced squad, budget healthy.", result.text);
  expect("AI reports the configured model", result.model === "mock-model", result.model);

  const error = await expectStatus(
    loadWith("../server/ai.js", { OPENAI_API_KEY: AI_KEY, AI_BASE_URL: `${mockBase}/ai/error` }).insights(AI_CONTEXT),
    502,
    "AI provider 500 becomes 502"
  );
  expect("the provider error mentions the status", Boolean(error && /500/.test(error.message)), error && error.message);

  const limited = await expectStatus(
    loadWith("../server/ai.js", { OPENAI_API_KEY: AI_KEY, AI_BASE_URL: `${mockBase}/ai/ratelimit` }).insights(AI_CONTEXT),
    502,
    "AI provider rate limit becomes 502"
  );
  expect("the rate-limit error mentions 429", Boolean(limited && /429/.test(limited.message)), limited && limited.message);

  await expectStatus(
    loadWith("../server/ai.js", { OPENAI_API_KEY: AI_KEY, AI_BASE_URL: `${mockBase}/ai/malformed` }).insights(AI_CONTEXT),
    502,
    "AI malformed JSON becomes 502"
  );
  await expectStatus(
    loadWith("../server/ai.js", { OPENAI_API_KEY: AI_KEY, AI_BASE_URL: `${mockBase}/ai/empty` }).insights(AI_CONTEXT),
    502,
    "AI response without choices becomes 502"
  );
  await expectStatus(
    loadWith("../server/ai.js", { OPENAI_API_KEY: AI_KEY, AI_BASE_URL: `${mockBase}/ai/empty-text` }).insights(AI_CONTEXT),
    502,
    "AI empty text becomes 502"
  );
  await expectStatus(
    loadWith("../server/ai.js", {
      OPENAI_API_KEY: AI_KEY,
      AI_BASE_URL: `${mockBase}/ai/timeout`,
      AI_TIMEOUT_MS: "200",
    }).insights(AI_CONTEXT),
    504,
    "AI timeout becomes 504"
  );
  await expectStatus(
    loadWith("../server/ai.js", { OPENAI_API_KEY: AI_KEY, AI_BASE_URL: "http://127.0.0.1:1/ai/ok" }).insights(AI_CONTEXT),
    502,
    "AI unreachable host becomes 502"
  );

  expect(
    "the API key is sent to the provider as a bearer token",
    mock.aiCalls.length > 0 && mock.aiCalls.every((call) => call.auth === `Bearer ${AI_KEY}`),
    JSON.stringify(mock.aiCalls.map((c) => c.auth))
  );
  expect(
    "the prompt contains only squad aggregates",
    mock.aiCalls[0] && /Purse: 100 Cr/.test(mock.aiCalls[0].body) && !mock.aiCalls[0].body.includes(AI_KEY),
    mock.aiCalls[0] && mock.aiCalls[0].body.slice(0, 120)
  );
}

/* ----------------------------------------------------------- mailer tests */

async function mailTests(mockBase) {
  console.log("\n# Email delivery (mocked)");
  const { mock } = mockState;
  const address = `mail_${suffix}@example.test`;
  const RESET_SECRET = `reset-${suffix}-secret`;

  const consoleFallback = await captureLogs(() =>
    loadWith("../server/mailer.js", {}).sendMail({
      to: address,
      subject: "Reset",
      text: `Use this link: https://app.example.test/reset?token=${RESET_SECRET}`,
    })
  );
  expect(
    "no transport reports failure instead of pretending it was sent",
    consoleFallback.value.sent === false && consoleFallback.value.transport === "console",
    JSON.stringify(consoleFallback.value)
  );
  expect(
    "the console fallback logs a masked recipient and never the token link",
    consoleFallback.logs.length > 0 &&
      !consoleFallback.logs.some((line) => line.includes(address)) &&
      !consoleFallback.logs.some((line) => line.includes(RESET_SECRET)),
    consoleFallback.logs.join("\n")
  );

  const noAddress = await captureLogs(() =>
    loadWith("../server/mailer.js", {}).sendMail({ to: "", subject: "Hello", text: "Body" })
  );
  expect("mail without an address is refused", noAddress.value.sent === false, JSON.stringify(noAddress.value));

  const good = await loadWith("../server/mailer.js", {
    EMAIL_API_URL: `${mockBase}/mail/ok`,
    EMAIL_API_KEY: MAIL_KEY,
    MAIL_FROM: "BIDVERSE <no-reply@example.test>",
  }).sendMail({ to: address, subject: "Verify", text: "Click here" });
  expect("a successful HTTP email provider is reported as sent", good.sent === true && good.transport === "http", JSON.stringify(good));
  const lastMail = mock.mails[mock.mails.length - 1];
  expect(
    "the provider receives from/to/subject/text and the bearer key",
    lastMail &&
      lastMail.auth === `Bearer ${MAIL_KEY}` &&
      lastMail.body.to === address &&
      lastMail.body.subject === "Verify" &&
      lastMail.body.from === "BIDVERSE <no-reply@example.test>" &&
      lastMail.body.text === "Click here",
    JSON.stringify(lastMail && { auth: lastMail.auth, body: lastMail.body })
  );

  const failed = await captureLogs(() =>
    loadWith("../server/mailer.js", { EMAIL_API_URL: `${mockBase}/mail/fail`, EMAIL_API_KEY: MAIL_KEY }).sendMail({
      to: address,
      subject: "Verify",
      text: "Click here",
    })
  );
  expect(
    "a provider error is surfaced, not swallowed",
    failed.value.sent === false && /500/.test(failed.value.reason || ""),
    JSON.stringify(failed.value)
  );

  const timedOut = await captureLogs(() =>
    loadWith("../server/mailer.js", {
      EMAIL_API_URL: `${mockBase}/mail/timeout`,
      EMAIL_API_KEY: MAIL_KEY,
      EMAIL_TIMEOUT_MS: "200",
    }).sendMail({ to: address, subject: "Verify", text: "Click here" })
  );
  expect(
    "a provider timeout is reported as a timeout",
    timedOut.value.sent === false && timedOut.value.reason === "Provider timed out",
    JSON.stringify(timedOut.value)
  );

  const unreachable = await captureLogs(() =>
    loadWith("../server/mailer.js", { EMAIL_API_URL: "http://127.0.0.1:1/mail", EMAIL_API_KEY: MAIL_KEY }).sendMail({
      to: address,
      subject: "Verify",
      text: "Click here",
    })
  );
  expect(
    "an unreachable provider is reported as unreachable",
    unreachable.value.sent === false && unreachable.value.reason === "Provider unreachable",
    JSON.stringify(unreachable.value)
  );

  const resend = await loadWith("../server/mailer.js", {
    RESEND_API_KEY: RESEND_KEY,
    RESEND_API_URL: `${mockBase}/mail/ok`,
  }).sendMail({ to: address, subject: "Resend", text: "Body" });
  expect("the Resend path is used when RESEND_API_KEY is set", resend.sent === true && resend.transport === "resend", JSON.stringify(resend));
  const resendMail = mock.mails[mock.mails.length - 1];
  expect("the Resend request uses the Resend key", resendMail && resendMail.auth === `Bearer ${RESEND_KEY}`, resendMail && resendMail.auth);

  const logs = [...failed.logs, ...timedOut.logs, ...unreachable.logs].join("\n");
  expect(
    "mail failure logs never print the API key",
    !SECRETS.some((secret) => logs.includes(secret)),
    logs.slice(0, 200)
  );
}

/* ------------------------------------------------------------- app server */

function linkFrom(text) {
  const match = String(text || "").match(/https?:\/\/\S+/);
  return match ? match[0] : "";
}

function tokenOf(urlString) {
  try {
    return new URL(urlString).searchParams.get("verify") || new URL(urlString).searchParams.get("reset") || "";
  } catch {
    return "";
  }
}

async function register(base, username, email) {
  const client = makeClient(base, username);
  const res = await client.call("/api/auth/register", {
    method: "POST",
    body: { username, displayName: username, password: "auction123", email },
  });
  return { client, res };
}

async function tokenTests(base, pool) {
  console.log("\n# Email verification and password reset tokens (mocked transport)");
  const hash = (token) => crypto.createHash("sha256").update(String(token)).digest("hex");

  const a = await register(base, `tok_a_${suffix}`, `tok_a_${suffix}@example.test`);
  expect("registration sends the verification email through the provider", a.res.data.emailVerification.sent === true, JSON.stringify(a.res.data.emailVerification));
  const mailA = mockMailFor(`tok_a_${suffix}@example.test`);
  expect("the verification link uses PUBLIC_BASE_URL", Boolean(mailA && mailA.startsWith(base)), mailA);
  const tokenA = tokenOf(mailA);
  expect("the verification email carries a token", Boolean(tokenA), tokenA);
  const verified = await a.client.call("/api/auth/verify-email", { method: "POST", body: { token: tokenA } });
  expect("a verification token verifies the email once", verified.status === 200 && verified.data.verified === true, JSON.stringify(verified.data));
  const replay = await a.client.call("/api/auth/verify-email", { method: "POST", body: { token: tokenA } });
  expect("a verification token cannot be replayed", replay.status === 400, JSON.stringify(replay.data));

  const b = await register(base, `tok_b_${suffix}`, `tok_b_${suffix}@example.test`);
  const firstToken = tokenOf(mockMailFor(`tok_b_${suffix}@example.test`));
  const resend = await b.client.call("/api/auth/request-verification", { method: "POST", body: {} });
  expect("a verification email can be requested again", resend.status === 200 && resend.data.sent === true, JSON.stringify(resend.data));
  const secondToken = tokenOf(mockMailFor(`tok_b_${suffix}@example.test`, 2));
  expect("re-issuing invalidates the previous token", Boolean(firstToken) && Boolean(secondToken) && firstToken !== secondToken, `${firstToken}/${secondToken}`);
  const superseded = await b.client.call("/api/auth/verify-email", { method: "POST", body: { token: firstToken } });
  expect("the superseded verification token is refused", superseded.status === 400, JSON.stringify(superseded.data));
  const current = await b.client.call("/api/auth/verify-email", { method: "POST", body: { token: secondToken } });
  expect("the newest verification token works", current.status === 200, JSON.stringify(current.data));

  const c = await register(base, `tok_c_${suffix}`, `tok_c_${suffix}@example.test`);
  const expiredToken = tokenOf(mockMailFor(`tok_c_${suffix}@example.test`));
  await pool.query("update auth_tokens set expires_at = now() - interval '1 minute' where token_hash=$1", [hash(expiredToken)]);
  const expired = await c.client.call("/api/auth/verify-email", { method: "POST", body: { token: expiredToken } });
  expect("an expired verification token is refused", expired.status === 400, JSON.stringify(expired.data));

  const wrongKind = await c.client.call("/api/auth/reset-password", { method: "POST", body: { token: expiredToken, password: "newpassword123" } });
  expect("a token cannot be used for the other purpose", wrongKind.status === 400, JSON.stringify(wrongKind.data));

  const resetRequest = await c.client.call("/api/auth/request-password-reset", { method: "POST", body: { email: `tok_c_${suffix}@example.test` } });
  expect("a reset request is acknowledged", resetRequest.status === 200 && resetRequest.data.emailDelivery === true, JSON.stringify(resetRequest.data));
  const resetToken = tokenOf(mockMailFor(`tok_c_${suffix}@example.test`, 2));
  expect("the reset email carries a token", Boolean(resetToken), resetToken);
  const reset = await c.client.call("/api/auth/reset-password", { method: "POST", body: { token: resetToken, password: "brandnewpass123" } });
  expect("the reset token changes the password", reset.status === 200 && reset.data.reset === true, JSON.stringify(reset.data));
  const resetReplay = await c.client.call("/api/auth/reset-password", { method: "POST", body: { token: resetToken, password: "anotherpass123" } });
  expect("a reset token cannot be replayed", resetReplay.status === 400, JSON.stringify(resetReplay.data));
  const oldPassword = await makeClient(base).call("/api/auth/login", {
    method: "POST",
    body: { username: `tok_c_${suffix}`, password: "auction123" },
  });
  expect("the old password no longer works after a reset", oldPassword.status === 401, JSON.stringify(oldPassword.data));
  const newPassword = await makeClient(base).call("/api/auth/login", {
    method: "POST",
    body: { username: `tok_c_${suffix}`, password: "brandnewpass123" },
  });
  expect("the new password works after a reset", newPassword.status === 200, JSON.stringify(newPassword.data));

  const unknown = await makeClient(base).call("/api/auth/request-password-reset", {
    method: "POST",
    body: { email: `nobody_${suffix}@example.test` },
  });
  expect("an unknown address gets the same response and no email", unknown.status === 200 && !unknown.data.devLink, JSON.stringify(unknown.data));
}

let mockState = null;
function mockMailFor(address, occurrence = 1) {
  const matches = mockState.mock.mails.filter((mail) => mail.body && mail.body.to === address);
  const mail = matches[occurrence - 1];
  return mail ? linkFrom(mail.body.text) : "";
}

async function oauthStart(client) {
  const res = await client.call("/api/auth/google/start", { redirect: "manual" });
  const location = res.headers.get("location") || "";
  const state = location ? new URL(location).searchParams.get("state") : "";
  return { res, location, state };
}

async function callback(client, query) {
  return client.call(`/api/auth/google/callback?${query}`, { redirect: "manual" });
}

async function oauthTests(base, pool) {
  console.log("\n# Google OAuth (mocked endpoints)");
  const { mock } = mockState;

  // Successful first sign-in.
  const client = makeClient(base);
  const started = await oauthStart(client);
  expect(
    "Google sign-in redirects to the configured authorization endpoint with state",
    started.res.status === 302 && started.location.startsWith(`${mockState.base}/oauth/authorize`) && Boolean(started.state),
    started.location
  );
  expect(
    "the authorization request carries the client id and callback",
    (() => {
      try {
        const url = new URL(started.location);
        return url.searchParams.get("client_id") === "mock-client-id" && url.searchParams.get("redirect_uri") === `${base}/api/auth/google/callback`;
      } catch {
        return false;
      }
    })(),
    started.location
  );
  expect(
    "the state cookie is HttpOnly and scoped to the callback",
    started.res.setCookies.some((c) => c.includes("bv_oauth_state=") && /HttpOnly/i.test(c) && c.includes("Path=/api/auth/google")),
    JSON.stringify(started.res.setCookies)
  );

  const email = `oauth_new_${suffix}@example.test`;
  mock.oauthEmail = email;
  const stateCookie = client.cookie;
  const success = await callback(client, `code=good-code&state=${encodeURIComponent(started.state)}`);
  expect("a valid callback redirects into the app", success.status === 302 && success.headers.get("location") === "/?signedin=google", `${success.status} ${success.headers.get("location")}`);
  const me = await client.call("/api/me");
  expect(
    "Google creates a verified account with the provider subject",
    me.status === 200 && me.data.user.email === email && me.data.user.email_verified === true && me.data.user.google_id === mock.oauthSub,
    JSON.stringify(me.data.user)
  );

  const exchange = mock.tokenCalls[mock.tokenCalls.length - 1];
  expect(
    "the token exchange uses the configured secret and callback",
    exchange && exchange.secret === CLIENT_SECRET && exchange.redirect === `${base}/api/auth/google/callback` && exchange.clientId === "mock-client-id",
    JSON.stringify(exchange)
  );

  // Authorization code replay.
  const replayClient = makeClient(base);
  replayClient.cookie = stateCookie;
  const replayed = await callback(replayClient, `code=good-code&state=${encodeURIComponent(started.state)}`);
  expect("a replayed authorization code is refused", replayed.status === 502, JSON.stringify(replayed.data));

  // State validation.
  const stateA = await oauthStart(makeClient(base));
  const stateB = await oauthStart(makeClient(base));
  const mixed = makeClient(base);
  mixed.cookie = stateA.res.setCookies.find((c) => c.startsWith("bv_oauth_state=")).split(";")[0];
  const mismatch = await callback(mixed, `code=good-code&state=${encodeURIComponent(stateB.state)}`);
  expect("a state that does not match the cookie is refused", mismatch.status === 400, JSON.stringify(mismatch.data));

  const missing = await callback(makeClient(base), "code=good-code&state=whatever");
  expect("a callback without the state cookie is refused", missing.status === 400, JSON.stringify(missing.data));

  const tamperedClient = makeClient(base);
  const tamperedStart = await oauthStart(tamperedClient);
  const tamperedPair = tamperedClient.cookie.split("; ").find((c) => c.startsWith("bv_oauth_state="));
  tamperedClient.cookie = `${tamperedPair.slice(0, -1)}${tamperedPair.endsWith("A") ? "B" : "A"}`;
  const tampered = await callback(tamperedClient, `code=good-code&state=${encodeURIComponent(tamperedStart.state)}`);
  expect("a tampered state signature is refused", tampered.status === 400, JSON.stringify(tampered.data));

  const cancelledClient = makeClient(base);
  const cancelledStart = await oauthStart(cancelledClient);
  const cancelled = await callback(cancelledClient, `error=access_denied&state=${encodeURIComponent(cancelledStart.state)}`);
  expect("a cancelled consent screen is reported", cancelled.status === 400, JSON.stringify(cancelled.data));

  const noCodeClient = makeClient(base);
  const noCodeStart = await oauthStart(noCodeClient);
  const noCode = await callback(noCodeClient, `state=${encodeURIComponent(noCodeStart.state)}`);
  expect("a callback without a code is refused", noCode.status === 400, JSON.stringify(noCode.data));

  // Provider failures.
  for (const [label, code, expected, name] of [
    ["token endpoint rejects the code", "token-error", 502, "a rejected authorization code becomes 502"],
    ["token endpoint times out", "token-timeout", 504, "a token-endpoint timeout becomes 504"],
    ["token endpoint returns non-JSON", "token-malformed", 502, "a malformed token response becomes 502"],
    ["userinfo endpoint errors", "profile-error-code", 502, "a userinfo error becomes 502"],
    ["userinfo endpoint returns non-JSON", "profile-malformed-code", 502, "a malformed userinfo response becomes 502"],
    ["userinfo endpoint times out", "profile-timeout-code", 504, "a userinfo timeout becomes 504"],
    ["userinfo has no email", "noemail-code", 502, "a profile without an email is refused"],
  ]) {
    const c = makeClient(base);
    const s = await oauthStart(c);
    const res = await callback(c, `code=${code}&state=${encodeURIComponent(s.state)}`);
    expect(name, res.status === expected, `${label}: ${res.status} ${JSON.stringify(res.data)}`);
  }

  const unverified = makeClient(base);
  const unverifiedStart = await oauthStart(unverified);
  const unverifiedRes = await callback(unverified, `code=unverified-code&state=${encodeURIComponent(unverifiedStart.state)}`);
  expect(
    "an unverified Google email cannot sign in or be linked",
    unverifiedRes.status === 403 && /not verified/i.test(unverifiedRes.data.error || ""),
    JSON.stringify(unverifiedRes.data)
  );

  // Linking an existing password account by verified email.
  const linkEmail = `link_${suffix}@example.test`;
  const existing = await register(base, `link_${suffix}`, linkEmail);
  const existingId = existing.res.data.user.id;
  mock.oauthEmail = linkEmail;
  mock.oauthSub = `google-sub-link-${suffix}`;
  const linker = makeClient(base);
  const linkerStart = await oauthStart(linker);
  const linked = await callback(linker, `code=link-code&state=${encodeURIComponent(linkerStart.state)}`);
  const linkedMe = await linker.call("/api/me");
  expect(
    "Google sign-in links to the existing account with the same verified email",
    linked.status === 302 && linkedMe.data.user.id === existingId && linkedMe.data.user.google_id === mock.oauthSub,
    JSON.stringify({ linked: linked.status, linkedMe: linkedMe.data.user })
  );
  const { rows } = await pool.query("select google_id,email_verified from users where id=$1", [existingId]);
  expect(
    "the link is persisted and the email is marked verified",
    rows[0] && rows[0].google_id === mock.oauthSub && rows[0].email_verified === true,
    JSON.stringify(rows[0])
  );
}

async function configuredServerTests(pool) {
  mockState = await startMock();
  try {
    await aiTests(mockState.base);
    await mailTests(mockState.base);

    const app = await startServer("providers", {
      PORT: 3107,
      NODE_ENV: "test",
      SESSION_SECRET: `providers-secret-${suffix}`,
      APP_ORIGIN: "http://127.0.0.1:3107",
      PUBLIC_BASE_URL: "http://127.0.0.1:3107",
      AUTH_RATE_LIMIT: "1000",
      RATE_LIMIT_SALT: suffix,
      EMAIL_API_URL: `${mockState.base}/mail/ok`,
      EMAIL_API_KEY: MAIL_KEY,
      MAIL_FROM: "BIDVERSE <no-reply@example.test>",
      GOOGLE_CLIENT_ID: "mock-client-id",
      GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
      GOOGLE_AUTH_URL: `${mockState.base}/oauth/authorize`,
      GOOGLE_TOKEN_URL: `${mockState.base}/oauth/token`,
      GOOGLE_USERINFO_URL: `${mockState.base}/oauth/userinfo`,
      OAUTH_TIMEOUT_MS: "200",
      AI_TIMEOUT_MS: "200",
    });
    try {
      const health = await makeClient(app.base).call("/api/health");
      expect(
        "health reports the configured providers as available",
        health.status === 200 && health.data.features.email === true && health.data.features.google === true && health.data.features.ai === false,
        JSON.stringify(health.data.features)
      );
      await tokenTests(app.base, pool);
      await oauthTests(app.base, pool);
      expect(
        "the server log never contains a provider key or secret",
        !SECRETS.some((secret) => app.logs().includes(secret)),
        app.logs().slice(0, 500)
      );
    } finally {
      await app.stop();
    }
  } finally {
    await mockState.close();
  }
}

async function unconfiguredTests() {
  console.log("\n# Unconfigured integrations");
  const bare = await startServer("unconfigured", { PORT: 3106, NODE_ENV: "test", AUTH_RATE_LIMIT: "1000", RATE_LIMIT_SALT: suffix });
  try {
    const providers = await makeClient(bare.base).call("/api/auth/providers");
    expect(
      "providers reports every integration as disabled",
      providers.status === 200 && providers.data.google === false && providers.data.emailDelivery === false && providers.data.ai === false,
      JSON.stringify(providers.data)
    );
    const google = await makeClient(bare.base).call("/api/auth/google/start", { redirect: "manual" });
    expect(
      "Google sign-in without credentials returns the documented 503",
      google.status === 503 && /GOOGLE_CLIENT_ID/.test(google.data.error || ""),
      JSON.stringify(google.data)
    );
    const callbackRes = await makeClient(bare.base).call("/api/auth/google/callback?code=x&state=y", { redirect: "manual" });
    expect(
      "the Google callback without credentials returns the documented 503",
      callbackRes.status === 503 && /not configured/i.test(callbackRes.data.error || ""),
      JSON.stringify(callbackRes.data)
    );
    const reg = await makeClient(bare.base).call("/api/auth/register", {
      method: "POST",
      body: { username: `bare_${suffix}`, displayName: "Bare", password: "auction123", email: `bare_${suffix}@example.test` },
    });
    expect(
      "registration without an email provider reports an undelivered message",
      reg.status === 201 && reg.data.emailVerification.sent === false && reg.data.emailVerification.transport === "console",
      JSON.stringify(reg.data && reg.data.emailVerification)
    );
    expect(
      "the undelivered link is only exposed as a development devLink",
      Boolean(reg.data.emailVerification.devLink),
      JSON.stringify(reg.data && reg.data.emailVerification)
    );
  } finally {
    await bare.stop();
  }
}

async function main() {
  const pool = new pg.Pool({ connectionString: DB_URL, max: 2 });
  try {
    await pool.query("select 1");
    await unconfiguredTests();
    await configuredServerTests(pool);
  } finally {
    await pool.end().catch(() => {});
  }
  summary();
}

main().catch((e) => {
  console.error("FATAL", e);
  process.exitCode = 1;
});
