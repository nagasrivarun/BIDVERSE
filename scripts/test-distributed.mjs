// BIDVERSE distributed security test.
//
// Starts two backend processes against one PostgreSQL database with tight,
// shared limits and proves that alternating between the two instances does not
// reset a counter, that concurrent uploads cannot overdraw the storage quota,
// and that a rejected upload does not consume it. Rates are real (PostgreSQL),
// not mocked; the only in-process check is the documented database-outage
// fallback, which is exercised with a failing pool on purpose.
//
// Usage: node scripts/test-distributed.mjs
import WebSocket from "ws";
import { Client } from "pg";
import { startServer, createReporter, sleep, randomSuffix } from "./lib/test-server.mjs";

const PORT_A = Number(process.env.DIST_PORT_A || 3121);
const PORT_B = Number(process.env.DIST_PORT_B || 3122);
const DATABASE_URL = process.env.DATABASE_URL || "postgres://bidverse:bidverse@127.0.0.1:54329/bidverse";
const { expect, summary } = createReporter();

const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const suffix = randomSuffix();

// The quota tables are shared server state, so the test derives its caps from the
// counters it finds instead of assuming an empty database. That keeps it
// repeatable without deleting real rows.
const startingUsage = await (async () => {
  const c = new Client({ connectionString: DATABASE_URL });
  await c.connect();
  try {
    const { rows } = await c.query("select files, bytes from upload_usage where scope='global'");
    return { files: Number(rows[0]?.files || 0), bytes: Number(rows[0]?.bytes || 0) };
  } finally {
    await c.end();
  }
})();
const GLOBAL_CAP = startingUsage.files + 6;

const settings = {
  DATABASE_URL,
  ALLOW_DEV_LINKS: "1",
  TRUST_PROXY: "1",
  // High enough that account creation and bidding are not the binding limit here.
  AUTH_RATE_LIMIT: "1000",
  // Both instances share the namespace, but it is fresh for this run.
  RATE_LIMIT_SALT: suffix,
  AUTH_ACCOUNT_LIMIT: "3",
  AUTH_ACCOUNT_WINDOW_MS: "1500",
  REGISTER_RATE_LIMIT: "3",
  REGISTER_WINDOW_MS: "600000",
  ROOM_CREATE_LIMIT: "3",
  ROOM_CREATE_WINDOW_MS: "600000",
  BID_RATE_LIMIT: "2",
  BID_WINDOW_MS: "600000",
  CHAT_RATE_LIMIT: "3",
  CHAT_WINDOW_MS: "600000",
  UPLOAD_RATE_LIMIT: "6",
  UPLOAD_WINDOW_MS: "600000",
  UPLOAD_IP_LIMIT: "1000",
  UPLOAD_USER_FILES: "4",
  UPLOAD_USER_BYTES: "1000000",
  UPLOAD_TOTAL_FILES: String(GLOBAL_CAP),
  UPLOAD_TOTAL_BYTES: String(startingUsage.bytes + 1000000),
  POST_RATE_LIMIT: "1000",
  COMMENT_RATE_LIMIT: "1000",
};

let A = null;
let B = null;

function makeClient(label) {
  let cookie = "";
  return {
    label,
    get cookie() {
      return cookie;
    },
    async call(base, path, { method = "GET", body, headers: extra } = {}) {
      const headers = { ...(extra || {}) };
      const mutation = method !== "GET" && method !== "HEAD";
      if (mutation && !("content-type" in headers)) headers["content-type"] = "application/json";
      if (cookie) headers.cookie = cookie;
      const res = await fetch(base + path, {
        method,
        headers,
        body: mutation ? JSON.stringify(body || {}) : undefined,
      });
      const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      if (set.length) {
        const merged = cookie ? cookie.split("; ") : [];
        for (const value of set) {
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
        /* image or text */
      }
      return { status: res.status, data, headers: res.headers, retryAfter: res.headers.get("retry-after") };
    },
  };
}

// Counter windows outlive one run, so each run uses its own address block.
let ipCounter = 0;
const ipBlock = 1 + Math.floor(Math.random() * 250);
const freshIp = () => `198.51.${ipBlock}.${++ipCounter}`;

async function register(client, name, ip = freshIp()) {
  const res = await client.call(A.base, "/api/auth/register", {
    method: "POST",
    headers: { "x-forwarded-for": ip },
    body: { username: name, displayName: `Dist ${name}`, password: "auction123" },
  });
  return { ...res, ip };
}

const db = new Client({ connectionString: DATABASE_URL });
await db.connect().catch((e) => {
  console.error(`cannot reach PostgreSQL: ${e.message}`);
  process.exit(1);
});

try {
  [A, B] = await Promise.all([
    startServer("dist-a", { ...settings, PORT: PORT_A }),
    startServer("dist-b", { ...settings, PORT: PORT_B }),
  ]);

  /* ---------------- shared account limit, IP rotation does not help ---------------- */
  const victimName = `dist_v_${suffix}`;
  const victim = makeClient("victim");
  expect("a test account is created", (await register(victim, victimName)).status === 201);

  const attempts = [];
  for (let i = 0; i < 4; i += 1) {
    const base = i % 2 === 0 ? A.base : B.base;
    // A different forwarded address each time: rotating the IP must not reset the budget.
    attempts.push(
      await victim.call(base, "/api/auth/login", {
        method: "POST",
        headers: { "x-forwarded-for": freshIp() },
        body: { username: victimName, password: "definitely-wrong" },
      })
    );
  }
  expect(
    "wrong passwords are refused across both instances",
    attempts.slice(0, 3).every((r) => r.status === 401),
    attempts.map((r) => r.status)
  );
  expect("the fourth attempt is throttled on the other instance", attempts[3].status === 429, attempts[3].status);
  expect("the throttle sends Retry-After", Number(attempts[3].retryAfter) > 0, attempts[3].retryAfter);
  expect("the throttle body carries the retry delay", Number(attempts[3].data?.retryAfter) > 0, attempts[3].data);

  await sleep(1700);
  const rightPassword = await victim.call(B.base, "/api/auth/login", {
    method: "POST",
    headers: { "x-forwarded-for": freshIp() },
    body: { username: victimName, password: "auction123" },
  });
  expect(
    "the correct password works after the window",
    rightPassword.status === 200,
    `${rightPassword.status} retry-after=${rightPassword.retryAfter}`
  );
  const otherAccount = makeClient("other");
  expect("a different account is not blocked by that limit", (await register(otherAccount, `dist_o_${suffix}`)).status === 201);

  /* ---------------- shared registration limit ---------------- */
  const regIp = freshIp();
  const regStatuses = [];
  for (let i = 0; i < 4; i += 1) {
    const client = makeClient(`reg${i}`);
    const res = await client.call(i % 2 === 0 ? A.base : B.base, "/api/auth/register", {
      method: "POST",
      headers: { "x-forwarded-for": regIp },
      body: { username: `dist_r${i}_${suffix}`, displayName: `Reg ${i}`, password: "auction123" },
    });
    regStatuses.push(res.status);
  }
  expect("registration is allowed up to the shared limit", regStatuses.slice(0, 3).every((s) => s === 201), regStatuses);
  expect("the account created on the other instance counts too", regStatuses[3] === 429, regStatuses);
  const regElsewhere = await makeClient("regx").call(A.base, "/api/auth/register", {
    method: "POST",
    headers: { "x-forwarded-for": freshIp() },
    body: { username: `dist_rx_${suffix}`, displayName: "Reg x", password: "auction123" },
  });
  expect("another address can still register", regElsewhere.status === 201, regElsewhere.status);

  /* ---------------- shared room-creation limit ---------------- */
  const host = makeClient("host");
  const guest = makeClient("guest");
  expect("host registers", (await register(host, `dist_h_${suffix}`)).status === 201);
  expect("guest registers", (await register(guest, `dist_g_${suffix}`)).status === 201);
  const roomBody = {
    competition: "IPL 2027",
    auctionMode: "Practice Auction",
    team: "mumbai",
    visibility: "Private",
    bidTimer: 25,
    purse: 90,
    squadLimit: 6,
    minIncrement: 0.5,
  };
  const roomCodes = [];
  for (let i = 0; i < 3; i += 1) {
    const res = await host.call(i % 2 === 0 ? A.base : B.base, "/api/rooms", { method: "POST", body: roomBody });
    if (res.status === 201) roomCodes.push(res.data.code);
  }
  expect("three rooms are created across both instances", roomCodes.length === 3, roomCodes);
  const fourthRoom = await host.call(B.base, "/api/rooms", { method: "POST", body: roomBody });
  expect("the fourth room is refused by the shared limit", fourthRoom.status === 429, fourthRoom.status);

  /* ---------------- shared bid limit, room scoped ---------------- */
  const code = roomCodes[0];
  expect("guest joins the first room", (await guest.call(B.base, "/api/rooms/join", { method: "POST", body: { code, team: "chennai" } })).status === 200);
  expect("the host starts the auction", (await host.call(A.base, `/api/rooms/${code}/start`, { method: "POST", body: {} })).status === 200);

  const wsHost = new WebSocket(A.base.replace(/^http/, "ws") + "/ws", { headers: { cookie: host.cookie } });
  const hostFrames = [];
  wsHost.on("message", (raw) => {
    try {
      hostFrames.push(JSON.parse(String(raw)));
    } catch {
      /* ignore */
    }
  });
  await new Promise((resolve) => wsHost.on("open", resolve));
  wsHost.send(JSON.stringify({ type: "subscribe", code }));
  await sleep(500);

  const state1 = (await host.call(A.base, `/api/rooms/${code}`)).data;
  const bidAmount = (from) => from.auction.nextMin;
  const bids = [];
  let current = state1;
  for (let i = 0; i < 4; i += 1) {
    const bidder = i % 2 === 0 ? host : guest;
    const base = i % 2 === 0 ? A.base : B.base;
    const res = await bidder.call(base, `/api/rooms/${code}/bid`, { method: "POST", body: { amount: bidAmount(current) } });
    bids.push(res.status);
    current = (await host.call(A.base, `/api/rooms/${code}`)).data;
  }
  expect("four valid bids are accepted across both instances", bids.every((s) => s === 200), bids);
  const throttled = await host.call(B.base, `/api/rooms/${code}/bid`, {
    method: "POST",
    body: { amount: bidAmount((await host.call(A.base, `/api/rooms/${code}`)).data) },
  });
  expect("the bid beyond the per-user limit is refused", throttled.status === 429, throttled.status);
  expect("a throttled bid does not change the room", (await host.call(A.base, `/api/rooms/${code}`)).data.auction.currentBid === current.auction.currentBid);

  const otherRoom = roomCodes[1];
  await guest.call(B.base, "/api/rooms/join", { method: "POST", body: { code: otherRoom, team: "kolkata" } });
  await host.call(A.base, `/api/rooms/${otherRoom}/start`, { method: "POST", body: {} });
  const otherState = (await host.call(A.base, `/api/rooms/${otherRoom}`)).data;
  const otherBid = await host.call(B.base, `/api/rooms/${otherRoom}/bid`, { method: "POST", body: { amount: otherState.auction.nextMin } });
  expect("a bid in another room is not blocked by the first room's limit", otherBid.status === 200, otherBid.status);

  /* ---------------- shared chat limit ---------------- */
  const chatStatuses = [];
  for (let i = 0; i < 4; i += 1) {
    const res = await guest.call(i % 2 === 0 ? B.base : A.base, `/api/rooms/${code}/chat`, {
      method: "POST",
      body: { body: `distributed chat ${i}` },
    });
    chatStatuses.push(res.status);
  }
  expect("chat is allowed up to the shared limit", chatStatuses.slice(0, 3).every((s) => s === 201), chatStatuses);
  expect("the chat beyond the limit is throttled", chatStatuses[3] === 429, chatStatuses);
  const pushedChat = await (async () => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (hostFrames.some((f) => f.type === "room" && f.state.chat.filter((c) => c.body.startsWith("distributed chat")).length === 3)) return true;
      await sleep(50);
    }
    return false;
  })();
  expect("the three accepted messages were pushed and the fourth was not", pushedChat);
  wsHost.close();

  /* ---------------- shared upload frequency ---------------- */
  const uploader = makeClient("uploader");
  expect("uploader registers", (await register(uploader, `dist_u_${suffix}`)).status === 201);
  const uploadStatuses = [];
  for (let i = 0; i < 7; i += 1) {
    const res = await uploader.call(i % 2 === 0 ? A.base : B.base, "/api/me/avatar", { method: "POST", body: { dataUrl: TINY_PNG } });
    uploadStatuses.push(res.status);
  }
  expect("six uploads are accepted across both instances", uploadStatuses.slice(0, 6).every((s) => s === 200), uploadStatuses);
  expect("the seventh upload is throttled by the shared counter", uploadStatuses[6] === 429, uploadStatuses);
  expect("the upload throttle sends Retry-After", Number((await uploader.call(A.base, "/api/me/avatar", { method: "POST", body: { dataUrl: TINY_PNG } })).retryAfter) > 0);

  /* ---------------- a rejected image consumes no storage ---------------- */
  const rejecter = makeClient("rejecter");
  expect("rejecter registers", (await register(rejecter, `dist_rej_${suffix}`)).status === 201);
  const badUpload = await rejecter.call(A.base, "/api/me/avatar", { method: "POST", body: { dataUrl: "data:image/png;base64,bm90LWFuLWltYWdl" } });
  expect("a non-image payload is rejected", badUpload.status === 422, badUpload.status);
  const afterBad = await db.query("select files, bytes from upload_usage where scope like 'user:%' order by files desc limit 1");
  const badUserRow = await db.query(
    "select u.files, u.bytes from upload_usage u join users x on u.scope = concat('user:', x.id) where x.username = $1",
    [`dist_rej_${suffix}`]
  );
  expect("a rejected upload leaves no reservation behind", !badUserRow.rows.length || (badUserRow.rows[0].files === 0 && Number(badUserRow.rows[0].bytes) === 0), badUserRow.rows[0]);
  const goodUpload = await rejecter.call(B.base, "/api/me/avatar", { method: "POST", body: { dataUrl: TINY_PNG } });
  expect("the same account can still upload a valid image", goodUpload.status === 200, goodUpload.status);
  expect("quota rows exist for reserved uploads", afterBad.rows.length >= 1);

  /* ---------------- concurrent uploads across both instances ---------------- */
  const concurrent = makeClient("concurrent");
  expect("concurrent account registers", (await register(concurrent, `dist_cc_${suffix}`)).status === 201);
  const post = (base, i) =>
    concurrent.call(base, "/api/community/posts", {
      method: "POST",
      body: { category: "Discussions", title: `Concurrent ${suffix} ${i}`, body: "body", imageDataUrl: TINY_PNG },
    });
  const concurrentResults = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => post(i % 2 === 0 ? A.base : B.base, i)));
  const acceptedUploads = concurrentResults.filter((r) => r.status === 201).length;
  const refusedUploads = concurrentResults.filter((r) => r.status === 413 || r.status === 503).length;
  expect("exactly the per-account file limit is accepted under concurrency", acceptedUploads === 4, concurrentResults.map((r) => r.status));
  expect("the remaining concurrent uploads are refused", refusedUploads === 2, concurrentResults.map((r) => r.status));
  const ccRow = await db.query(
    "select u.files, u.bytes from upload_usage u join users x on u.scope = concat('user:', x.id) where x.username = $1",
    [`dist_cc_${suffix}`]
  );
  expect("the stored counter equals the accepted files", ccRow.rows[0] && ccRow.rows[0].files === 4, ccRow.rows[0]);
  const ccFiles = await db.query(
    "select count(*)::int n from uploads u join users x on x.id=u.user_id where x.username = $1",
    [`dist_cc_${suffix}`]
  );
  expect("the same number of files exists on disk records", ccFiles.rows[0].n === 4, ccFiles.rows[0]);

  /* ---------------- global storage cap ---------------- */
  // Top the global budget up to the cap with single files from fresh accounts,
  // then prove the next upload from another account is refused.
  const cap = GLOBAL_CAP;
  let globalFiles = Number((await db.query("select files from upload_usage where scope='global'")).rows[0].files);
  let fillerIndex = 0;
  while (globalFiles < cap && fillerIndex < 10) {
    const filler = makeClient(`filler${fillerIndex}`);
    await register(filler, `dist_f${fillerIndex}_${suffix}`);
    const res = await filler.call(fillerIndex % 2 === 0 ? A.base : B.base, "/api/community/posts", {
      method: "POST",
      body: { category: "Discussions", title: `Fill ${suffix} ${fillerIndex}`, body: "body", imageDataUrl: TINY_PNG },
    });
    if (res.status === 201) globalFiles += 1;
    fillerIndex += 1;
  }
  expect("the global storage counter reaches its cap", globalFiles === cap, globalFiles);
  const lastUser = makeClient("lastUser");
  expect("a fresh account registers", (await register(lastUser, `dist_l_${suffix}`)).status === 201);
  const overflow = await lastUser.call(A.base, "/api/community/posts", {
    method: "POST",
    body: { category: "Discussions", title: `Overflow ${suffix}`, body: "body", imageDataUrl: TINY_PNG },
  });
  expect("an upload beyond the global storage cap is refused", overflow.status === 503, `${overflow.status} ${JSON.stringify(overflow.data)}`);
  const globalAfter = await db.query("select files from upload_usage where scope='global'");
  expect("the refused global upload did not change the counter", Number(globalAfter.rows[0].files) === cap, globalAfter.rows[0]);

  /* ---------------- ownership and path safety ---------------- */
  const storedPath = goodUpload.data.avatarPath;
  const anonymous = await fetch(B.base + storedPath);
  expect("an avatar is public and loads for anonymous visitors", anonymous.status === 200, anonymous.status);
  const signedIn = await guest.call(A.base, storedPath);
  expect("a signed-in user can load an image used in the app", signedIn.status === 200, signedIn.status);
  const traversal = await fetch(`${A.base}/uploads/../server/db.js`);
  expect("path traversal is still refused", traversal.status === 404, traversal.status);

  /* ---------------- database outage fallback ---------------- */
  const rate = await import("../server/ratelimit.js");
  const brokenPool = { query: async () => { throw new Error("connection refused"); } };
  const first = await rate.consume(brokenPool, "offline", "subject", 2, 60000);
  const second = await rate.consume(brokenPool, "offline", "subject", 2, 60000);
  const third = await rate.consume(brokenPool, "offline", "subject", 2, 60000);
  expect("the limiter does not fail open when the database is down", first.allowed && second.allowed && !third.allowed, [first.allowed, second.allowed, third.allowed]);
  expect("the fallback is reported as local", first.source === "local", first.source);
} catch (e) {
  console.error("distributed test crashed:", e);
  process.exitCode = 1;
} finally {
  await db.end().catch(() => {});
  if (B) await B.stop().catch(() => {});
  if (A) await A.stop().catch(() => {});
  summary();
}
