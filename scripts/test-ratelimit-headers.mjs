// BIDVERSE rate-limit header suite.
//
// Runs two independent backend processes against one PostgreSQL database and
// proves that:
//   - RateLimit-* describes the single most restrictive applicable rule,
//   - the counters and the headers are shared between instances,
//   - an account rule cannot be reset by rotating the address,
//   - an IP rule is reported when it is the stricter of the two,
//   - Retry-After and RateLimit-Reset come from the rule that refused,
//   - headers never contain a username, e-mail, IP address or bucket name.
//
// Usage: DATABASE_URL=... node scripts/test-ratelimit-headers.mjs
import { startServer, makeClient, createReporter, randomSuffix, TINY_PNG } from "./lib/test-server.mjs";

const PORT_A = Number(process.env.RL_PORT_A || 3141);
const PORT_B = Number(process.env.RL_PORT_B || 3142);
const DATABASE_URL = process.env.DATABASE_URL || "postgres://bidverse:bidverse@127.0.0.1:54329/bidverse";
const { expect, summary } = createReporter();
const suffix = randomSuffix();
const WINDOW_MS = 600000;

const settings = {
  DATABASE_URL,
  TRUST_PROXY: "1",
  RATE_LIMIT_SALT: `rlh-${suffix}`,
  AUTH_RATE_LIMIT: "1000",
  AUTH_ACCOUNT_LIMIT: "2",
  AUTH_ACCOUNT_WINDOW_MS: String(WINDOW_MS),
  REGISTER_RATE_LIMIT: "1000",
  REGISTER_WINDOW_MS: String(WINDOW_MS),
  UPLOAD_RATE_LIMIT: "1000",
  UPLOAD_IP_LIMIT: "2",
  UPLOAD_IP_WINDOW_MS: String(WINDOW_MS),
  UPLOAD_USER_FILES: "10",
  LOG_LEVEL: "error",
};

let A = null;
let B = null;
let ipCounter = 0;
const ipBlock = 1 + Math.floor(Math.random() * 200);
const freshIp = () => `198.51.${ipBlock}.${++ipCounter}`;

const headersOf = (res) => ({
  limit: res.headers.get("ratelimit-limit"),
  remaining: res.headers.get("ratelimit-remaining"),
  reset: res.headers.get("ratelimit-reset"),
  policy: res.headers.get("ratelimit-policy"),
  retryAfter: res.headers.get("retry-after"),
});

// Same session cookie, different backend process.
function clientAt(base, cookie, label) {
  const client = makeClient(base, label);
  client.cookie = cookie;
  return client;
}

const headerText = (res) =>
  ["ratelimit-limit", "ratelimit-remaining", "ratelimit-reset", "ratelimit-policy", "retry-after"]
    .map((name) => res.headers.get(name) || "")
    .join(" ");

try {
  [A, B] = await Promise.all([
    startServer("rl-a", { ...settings, PORT: PORT_A }),
    startServer("rl-b", { ...settings, PORT: PORT_B }),
  ]);

  const victimName = `rl_v_${suffix}`;
  const victim = makeClient(A.base, "victim");
  const reg = await victim.call("/api/auth/register", {
    method: "POST",
    headers: { "x-forwarded-for": freshIp() },
    body: { username: victimName, displayName: "RL Victim", password: "auction123" },
  });
  expect("the test account is created", reg.status === 201, JSON.stringify(reg.data));
  const regHeaders = headersOf(reg);
  expect("a successful response carries the RateLimit headers", regHeaders.limit === "1000" && regHeaders.remaining === "999", regHeaders);
  expect("the policy field has the IETF shape", /^\d+;w=\d+$/.test(regHeaders.policy || ""), regHeaders.policy);
  expect("RateLimit-Reset is a positive number of seconds", Number(regHeaders.reset) > 0 && Number(regHeaders.reset) <= 3600, regHeaders.reset);

  /* ---------------- the stricter account rule is the one reported ---------------- */
  const first = await victim.call("/api/auth/login", {
    method: "POST",
    headers: { "x-forwarded-for": freshIp() },
    body: { username: victimName, password: "wrong-password" },
  });
  expect("the first wrong password is a normal refusal", first.status === 401, first.status);
  const firstHeaders = headersOf(first);
  expect(
    "the account rule (2) is reported instead of the looser IP rule (1000)",
    firstHeaders.limit === "2" && firstHeaders.remaining === "1",
    firstHeaders
  );
  expect("the reported window is the account rule's window", firstHeaders.policy === `2;w=${WINDOW_MS / 1000}`, firstHeaders.policy);

  const second = await clientAt(B.base, victim.cookie, "victim-b").call("/api/auth/login", {
    method: "POST",
    headers: { "x-forwarded-for": freshIp() },
    body: { username: victimName, password: "wrong-password" },
  });
  expect("the second attempt on the other instance still gets a normal refusal", second.status === 401, second.status);
  expect("the shared counter is visible in remaining", headersOf(second).remaining === "0", headersOf(second));

  const refusal = await victim.call("/api/auth/login", {
    method: "POST",
    headers: { "x-forwarded-for": freshIp() },
    body: { username: victimName, password: "wrong-password" },
  });
  const refusalHeaders = headersOf(refusal);
  expect("the third attempt is refused with 429", refusal.status === 429, refusal.status);
  expect("the 429 still reports the governing rule", refusalHeaders.limit === "2" && refusalHeaders.remaining === "0", refusalHeaders);
  expect("the 429 sends Retry-After", Number(refusalHeaders.retryAfter) > 0, refusalHeaders.retryAfter);
  expect(
    "RateLimit-Reset and Retry-After describe the same window",
    Math.abs(Number(refusalHeaders.reset) - Number(refusalHeaders.retryAfter)) <= 1,
    refusalHeaders
  );
  expect("the JSON body repeats the retry delay", Number(refusal.data?.retryAfter) > 0, refusal.data);
  expect(
    "the refusal does not leak the account, address or rule name",
    !headerText(refusal).includes(victimName) && !headerText(refusal).includes("127.0.0.1") && !/authAccount|authIp/.test(headerText(refusal)),
    headerText(refusal)
  );

  // A fresh address does not reset an account-scoped budget: the header must
  // still describe the account rule.
  const rotated = await clientAt(B.base, victim.cookie, "victim-b2").call("/api/auth/login", {
    method: "POST",
    headers: { "x-forwarded-for": freshIp() },
    body: { username: victimName, password: "auction123" },
  });
  expect("rotating the address does not bypass the account rule", rotated.status === 429, rotated.status);
  expect("the account rule is still the reported one", headersOf(rotated).limit === "2", headersOf(rotated));

  /* ---------------- an IP rule can be the governing one ---------------- */
  const uploader = makeClient(A.base, "uploader");
  const fixedIp = freshIp();
  const uploaderReg = await uploader.call("/api/auth/register", {
    method: "POST",
    headers: { "x-forwarded-for": fixedIp },
    body: { username: `rl_u_${suffix}`, displayName: "RL Uploader", password: "auction123" },
  });
  expect("the uploader account is created", uploaderReg.status === 201, uploaderReg.status);
  const uploadOne = await uploader.call("/api/me/avatar", {
    method: "POST",
    headers: { "x-forwarded-for": fixedIp },
    body: { dataUrl: TINY_PNG },
  });
  expect("the first upload is accepted", uploadOne.status === 200, uploadOne.status);
  const uploadOneHeaders = headersOf(uploadOne);
  expect(
    "the IP rule (2) is reported when it is stricter than the account rule (1000)",
    uploadOneHeaders.limit === "2" && uploadOneHeaders.remaining === "1",
    uploadOneHeaders
  );

  const uploadTwo = await clientAt(B.base, uploader.cookie, "uploader-b").call("/api/me/avatar", {
    method: "POST",
    headers: { "x-forwarded-for": fixedIp },
    body: { dataUrl: TINY_PNG },
  });
  expect("the second upload on the other instance is accepted", uploadTwo.status === 200, uploadTwo.status);
  expect("its remaining count reaches zero on the other instance", headersOf(uploadTwo).remaining === "0", headersOf(uploadTwo));

  const uploadThree = await uploader.call("/api/me/avatar", {
    method: "POST",
    headers: { "x-forwarded-for": fixedIp },
    body: { dataUrl: TINY_PNG },
  });
  const uploadRefusal = headersOf(uploadThree);
  expect("the third upload is refused across instances", uploadThree.status === 429, uploadThree.status);
  expect("the refusal reports the IP rule", uploadRefusal.limit === "2" && uploadRefusal.remaining === "0", uploadRefusal);
  expect("the refusal carries a positive Retry-After", Number(uploadRefusal.retryAfter) > 0, uploadRefusal.retryAfter);

  // A different address is unaffected by the exhausted IP bucket, but because
  // that new IP bucket is fresh (1 of 2 used) it is still the most restrictive
  // rule by remaining ratio, and the headers say so instead of reporting the
  // account's much larger allowance.
  const elsewhere = await clientAt(B.base, uploader.cookie, "uploader-b2").call("/api/me/avatar", {
    method: "POST",
    headers: { "x-forwarded-for": freshIp() },
    body: { dataUrl: TINY_PNG },
  });
  expect("another address from the same account is not blocked by the exhausted IP rule", elsewhere.status === 200, elsewhere.status);
  const elsewhereHeaders = headersOf(elsewhere);
  expect(
    "its headers report the fresh IP rule, not the looser account allowance",
    elsewhereHeaders.limit === "2" && elsewhereHeaders.remaining === "1",
    JSON.stringify(elsewhereHeaders)
  );

  /* ---------------- headers stay bounded and parseable ---------------- */
  for (const header of [regHeaders, firstHeaders, refusalHeaders, uploadOneHeaders, uploadRefusal, elsewhereHeaders]) {
    expect(
      "every rate-limit header is numeric or the documented policy form",
      /^\d+$/.test(header.limit) &&
        /^\d+$/.test(header.remaining) &&
        /^\d+$/.test(header.reset) &&
        /^\d+;w=\d+$/.test(header.policy) &&
        (!header.retryAfter || /^\d+$/.test(header.retryAfter)),
      header
    );
  }
  expect("the first refusal is still a JSON error response", /application\/json/.test(refusal.headers.get("content-type") || ""), refusal.headers.get("content-type"));
} catch (e) {
  console.error("rate-limit header suite crashed:", e);
  process.exitCode = 1;
} finally {
  if (B) await B.stop().catch(() => {});
  if (A) await A.stop().catch(() => {});
  summary();
}
