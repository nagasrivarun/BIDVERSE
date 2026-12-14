/**
 * Feature tests for the production additions:
 * email verification, password reset, room passwords, spectators, pause/resume/next,
 * trading, custom leagues, uploads, AI gating, leadership lock and security guards.
 *
 * Requires a running server (BASE_URL, default http://127.0.0.1:3000).
 */
import WebSocket from "ws";
import pg from "pg";

const BASE = process.env.BASE_URL || "http://127.0.0.1:3000";
const DB_URL = process.env.DATABASE_URL || "postgres://bidverse:bidverse@127.0.0.1:54329/bidverse";
let passed = 0;
let failed = 0;

function ok(name) {
  passed++;
  console.log(`ok   ${name}`);
}
function fail(name, detail) {
  failed++;
  console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
}
function expect(name, condition, detail) {
  if (condition) ok(name);
  else fail(name, detail);
}

function makeClient(label) {
  let cookie = "";
  return {
    label,
    get cookie() {
      return cookie;
    },
    set cookie(value) {
      cookie = value;
    },
    async call(path, { method = "GET", body, expect: expected, headers: extra } = {}) {
      const headers = { ...(extra || {}) };
      const mutation = method !== "GET" && method !== "HEAD";
      if (mutation && !("content-type" in headers)) headers["content-type"] = "application/json";
      if (cookie) headers.cookie = cookie;
      const res = await fetch(BASE + path, {
        method,
        headers,
        body: mutation ? (typeof body === "string" ? body : JSON.stringify(body || {})) : undefined,
      });
      const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      if (setCookies.length) cookie = setCookies.map((c) => c.split(";")[0]).join("; ");
      let data = null;
      try {
        data = await res.json();
      } catch {
        /* non-JSON response */
      }
      if (expected != null && res.status !== expected) {
        throw new Error(`${method} ${path} -> ${res.status}, expected ${expected}: ${JSON.stringify(data)}`);
      }
      return { status: res.status, data, headers: res.headers };
    },
  };
}

const tokenFrom = (link, key) => {
  if (!link) return "";
  try {
    return new URL(link).searchParams.get(key) || "";
  } catch {
    return "";
  }
};

const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const suffix = Math.random().toString(36).slice(2, 8);
const host = makeClient("host");
const p1 = makeClient("p1");
const p2 = makeClient("p2");
const watcher = makeClient("watcher");

let hostEmail = `host_${suffix}@example.test`;
let roomCode = null;
let hostSquadPlayer = null;
let customLeagueName = `Test League ${suffix}`;

async function register(client, username, displayName, email) {
  const body = { username, displayName, password: "auction123" };
  if (email) body.email = email;
  const res = await client.call("/api/auth/register", { method: "POST", body });
  if (res.status !== 201) throw new Error(`registration failed for ${username}: ${JSON.stringify(res.data)}`);
  return res;
}

async function auctionRoom(owner, code, team, opts = {}) {
  await owner.call("/api/rooms/join", { method: "POST", body: { code, team, password: opts.password } });
}

async function main() {
  const providers = await host.call("/api/auth/providers");
  expect(
    "providers endpoint reports feature availability",
    providers.status === 200 && typeof providers.data.google === "boolean" && typeof providers.data.emailDelivery === "boolean",
    JSON.stringify(providers.data)
  );

  /* ---------------- accounts ---------------- */
  const reg = await register(host, `feat_host_${suffix}`, "Feature Host", hostEmail);
  const devLink = reg.data.emailVerification && reg.data.emailVerification.devLink;
  expect("registration returns a labelled verification link in development", Boolean(devLink), JSON.stringify(reg.data.emailVerification));
  expect("unverified account reports email_verified false", reg.data.user.email_verified === false, JSON.stringify(reg.data.user));

  const verifyToken = tokenFrom(devLink, "verify");
  const verified = await host.call("/api/auth/verify-email", { method: "POST", body: { token: verifyToken } });
  expect("verification token verifies the email", verified.status === 200 && verified.data.verified === true, JSON.stringify(verified.data));
  const meAfterVerify = await host.call("/api/me");
  expect("verified state is persisted", meAfterVerify.data.user.email_verified === true, JSON.stringify(meAfterVerify.data.user));

  const reused = await host.call("/api/auth/verify-email", { method: "POST", body: { token: verifyToken } });
  expect("verification tokens are single use", reused.status === 400, JSON.stringify(reused.data));

  await register(p1, `feat_p1_${suffix}`, "P1 Manager");
  await register(p2, `feat_p2_${suffix}`, "P2 Manager");
  await register(watcher, `feat_watch_${suffix}`, "Watcher");

  const unknownReset = await host.call("/api/auth/request-password-reset", { method: "POST", body: { email: `nobody_${suffix}@example.test` } });
  expect(
    "reset request does not reveal unknown accounts",
    unknownReset.status === 200 && !unknownReset.data.devLink,
    JSON.stringify(unknownReset.data)
  );

  const resetReq = await host.call("/api/auth/request-password-reset", { method: "POST", body: { email: hostEmail } });
  const resetLink = resetReq.data.devLink;
  expect("reset link is issued for a known address", Boolean(resetLink), JSON.stringify(resetReq.data));
  const resetToken = tokenFrom(resetLink, "reset");

  const weakReset = await host.call("/api/auth/reset-password", { method: "POST", body: { token: resetToken, password: "short" } });
  expect("reset rejects a weak password", weakReset.status === 422, JSON.stringify(weakReset.data));

  const badReset = await host.call("/api/auth/reset-password", { method: "POST", body: { token: "not-a-token", password: "newpassword123" } });
  expect("reset rejects an invalid token", badReset.status === 400, JSON.stringify(badReset.data));

  const oldCookie = host.cookie;
  const goodReset = await host.call("/api/auth/reset-password", { method: "POST", body: { token: resetToken, password: "newpassword123" } });
  expect("valid reset token changes the password", goodReset.status === 200 && goodReset.data.reset === true, JSON.stringify(goodReset.data));

  const staleSession = makeClient("stale");
  staleSession.cookie = oldCookie;
  const staleMe = await staleSession.call("/api/me");
  expect("password reset invalidates existing sessions", staleMe.status === 401, JSON.stringify(staleMe.data));

  const oldLogin = await makeClient("old").call("/api/auth/login", {
    method: "POST",
    body: { username: `feat_host_${suffix}`, password: "auction123" },
  });
  expect("the old password no longer works", oldLogin.status === 401, JSON.stringify(oldLogin.data));
  const newLogin = await host.call("/api/auth/login", {
    method: "POST",
    body: { username: `feat_host_${suffix}`, password: "newpassword123" },
  });
  expect("the new password works", newLogin.status === 200, JSON.stringify(newLogin.data));

  /* ---------------- room passwords ---------------- */
  const created = await host.call("/api/rooms", {
    method: "POST",
    body: {
      competition: "IPL 2027",
      auctionMode: "Practice Auction",
      team: "mumbai",
      visibility: "Public",
      bidTimer: 5,
      purse: 120,
      squadLimit: 25,
      minIncrement: 0.25,
      roomPassword: "kickoff99",
    },
  });
  roomCode = created.data.code;
  expect("password-protected room is created", created.status === 201 && Boolean(roomCode), JSON.stringify(created.data));

  const preview = await host.call(`/api/rooms/preview?code=${roomCode}`);
  expect(
    "preview flags the password without leaking its hash",
    preview.data.passwordProtected === true && !("password_hash" in preview.data) && !("passwordHash" in preview.data),
    JSON.stringify(preview.data)
  );

  const noPassword = await p1.call("/api/rooms/join", { method: "POST", body: { code: roomCode, team: "chennai" } });
  expect("joining without the password is refused", noPassword.status === 403, JSON.stringify(noPassword.data));
  const wrongPassword = await p1.call("/api/rooms/join", { method: "POST", body: { code: roomCode, team: "chennai", password: "nope" } });
  expect("joining with a wrong password is refused", wrongPassword.status === 403, JSON.stringify(wrongPassword.data));
  const rightPassword = await p1.call("/api/rooms/join", { method: "POST", body: { code: roomCode, team: "chennai", password: "kickoff99" } });
  expect("joining with the right password succeeds", rightPassword.status === 200, JSON.stringify(rightPassword.data));
  await p2.call("/api/rooms/join", { method: "POST", body: { code: roomCode, team: "bengaluru", password: "kickoff99" } });

  /* ---------------- spectators ---------------- */
  const spectate = await watcher.call("/api/rooms/join", { method: "POST", body: { code: roomCode, spectate: true, password: "kickoff99" } });
  expect("a manager can join as a spectator without a team", spectate.status === 200 && spectate.data.spectating === true, JSON.stringify(spectate.data));

  const watcherView = await watcher.call(`/api/rooms/${roomCode}`);
  expect("spectator sees the room state", watcherView.status === 200 && watcherView.data.viewerRole === "spectator", JSON.stringify(watcherView.data.viewerRole));
  expect(
    "spectators are counted separately from managers",
    watcherView.data.room.memberCount === 3 && watcherView.data.room.spectatorCount === 1,
    JSON.stringify({ members: watcherView.data.room.memberCount, spectators: watcherView.data.room.spectatorCount })
  );

  const started = await host.call(`/api/rooms/${roomCode}/start`, { method: "POST", body: {} });
  expect("host starts the practice auction", started.status === 200 && started.data.started === true, JSON.stringify(started.data));

  const liveView = await host.call(`/api/rooms/${roomCode}`);
  const firstLot = liveView.data.auction;
  expect("a lot is on the block", firstLot.phase === "bidding" && Boolean(firstLot.player), JSON.stringify(firstLot));

  const spectatorBid = await watcher.call(`/api/rooms/${roomCode}/bid`, { method: "POST", body: { amount: firstLot.nextMin } });
  expect("spectators cannot bid", spectatorBid.status === 403, JSON.stringify(spectatorBid.data));

  const bid = await p1.call(`/api/rooms/${roomCode}/bid`, { method: "POST", body: { amount: firstLot.nextMin } });
  expect("a manager can bid", bid.status === 200, JSON.stringify(bid.data));

  /* ---------------- pause / resume ---------------- */
  const notHostPause = await p1.call(`/api/rooms/${roomCode}/pause`, { method: "POST", body: {} });
  expect("only the host can pause", notHostPause.status === 403, JSON.stringify(notHostPause.data));

  const paused = await host.call(`/api/rooms/${roomCode}/pause`, { method: "POST", body: {} });
  expect("host pauses the auction", paused.status === 200 && paused.data.paused === true, JSON.stringify(paused.data));

  const pausedView = await host.call(`/api/rooms/${roomCode}`);
  expect(
    "paused state freezes the clock",
    pausedView.data.room.status === "paused" && pausedView.data.auction.endsAt === null && pausedView.data.auction.paused === true,
    JSON.stringify({ status: pausedView.data.room.status, endsAt: pausedView.data.auction.endsAt })
  );

  const pausedBid = await p1.call(`/api/rooms/${roomCode}/bid`, { method: "POST", body: { amount: firstLot.nextMin + 1 } });
  expect("bids are refused while paused", pausedBid.status === 409, JSON.stringify(pausedBid.data));

  await new Promise((r) => setTimeout(r, 6000));
  const stillPaused = await host.call(`/api/rooms/${roomCode}`);
  expect(
    "the lot is not resolved while paused",
    stillPaused.data.room.status === "paused" && stillPaused.data.auction.player && stillPaused.data.auction.player.name === firstLot.player.name,
    JSON.stringify({ status: stillPaused.data.room.status })
  );

  const resumed = await host.call(`/api/rooms/${roomCode}/resume`, { method: "POST", body: {} });
  expect("host resumes the auction", resumed.status === 200 && resumed.data.resumed === true, JSON.stringify(resumed.data));

  /* ---------------- manual next-player ---------------- */
  const notHostNext = await p1.call(`/api/rooms/${roomCode}/next`, { method: "POST", body: {} });
  expect("only the host can skip a lot", notHostNext.status === 403, JSON.stringify(notHostNext.data));

  let finalState = null;
  for (let i = 0; i < 12; i++) {
    const state = await host.call(`/api/rooms/${roomCode}`);
    if (state.data.room.status === "complete") {
      finalState = state.data;
      break;
    }
    const moved = await host.call(`/api/rooms/${roomCode}/next`, { method: "POST", body: {} });
    if (moved.status !== 200) {
      fail("host can advance lots", JSON.stringify(moved.data));
      break;
    }
    if (moved.data.complete) {
      finalState = (await host.call(`/api/rooms/${roomCode}`)).data;
      break;
    }
  }
  expect("manual next advanced through every lot", Boolean(finalState) && finalState.room.status === "complete", JSON.stringify(finalState && finalState.room.status));

  const soldLots = finalState ? finalState.decided.filter((l) => l.status === "sold") : [];
  expect("the bid lot was sold exactly once", soldLots.length === 1, JSON.stringify(soldLots.map((l) => l.status)));
  hostSquadPlayer = soldLots[0];

  /* ---------------- trading ---------------- */
  const tradeOffer = await p1.call(`/api/rooms/${roomCode}/trades`, {
    method: "POST",
    body: { lotId: hostSquadPlayer.id, toUserId: (await p2.call("/api/me")).data.user.id, price: 0.5 },
  });
  expect("a manager can offer a player to another manager", tradeOffer.status === 201, JSON.stringify(tradeOffer.data));

  const duplicate = await p1.call(`/api/rooms/${roomCode}/trades`, {
    method: "POST",
    body: { lotId: hostSquadPlayer.id, toUserId: (await host.call("/api/me")).data.user.id, price: 0.5 },
  });
  expect("a second open offer for the same player is refused", duplicate.status === 409, JSON.stringify(duplicate.data));

  const p2Id = (await p2.call("/api/me")).data.user.id;
  const wrongResponder = await host.call(`/api/rooms/${roomCode}/trades/${tradeOffer.data.id}/respond`, { method: "POST", body: { accept: true } });
  expect("only the receiver can answer an offer", wrongResponder.status === 403, JSON.stringify(wrongResponder.data));

  const accepted = await p2.call(`/api/rooms/${roomCode}/trades/${tradeOffer.data.id}/respond`, { method: "POST", body: { accept: true } });
  expect("the receiver can accept the trade", accepted.status === 200 && accepted.data.status === "accepted", JSON.stringify(accepted.data));

  const p1Teams = await p1.call("/api/my-teams");
  const p1SquadCodes = p1Teams.data.teams.flatMap((t) => t.roster.map((r) => r.name));
  expect("the traded player left the seller's squad", hostSquadPlayer && !p1SquadCodes.includes(hostSquadPlayer.player.name), JSON.stringify(p1SquadCodes));
  const p2Teams = await p2.call("/api/my-teams");
  const p2SquadCodes = p2Teams.data.teams.flatMap((t) => t.roster.map((r) => r.name));
  expect("the traded player joined the receiver's squad", hostSquadPlayer && p2SquadCodes.includes(hostSquadPlayer.player.name), JSON.stringify(p2SquadCodes));

  const p1Id = (await p1.call("/api/me")).data.user.id;
  const unaffordable = await p2.call(`/api/rooms/${roomCode}/trades`, {
    method: "POST",
    body: { lotId: hostSquadPlayer.id, toUserId: p1Id, price: 999 },
  });
  expect(
    "a trade fee beyond the receiver's purse is refused",
    unaffordable.status === 409,
    JSON.stringify(unaffordable.data)
  );

  /* ---------------- trading is closed while live ---------------- */
  const liveRoom = await host.call("/api/rooms", {
    method: "POST",
    body: {
      competition: "PKL Season 12",
      auctionMode: "Practice Auction",
      team: "pkl-patna",
      visibility: "Public",
      bidTimer: 5,
      purse: 60,
      squadLimit: 25,
      minIncrement: 0.25,
    },
  });
  await p1.call("/api/rooms/join", { method: "POST", body: { code: liveRoom.data.code, team: "pkl-jaipur" } });
  await host.call(`/api/rooms/${liveRoom.data.code}/start`, { method: "POST", body: {} });
  const liveTrade = await p1.call(`/api/rooms/${liveRoom.data.code}/trades`, { method: "POST", body: { lotId: 1, toUserId: 1, price: 1 } });
  expect("trades are refused while the auction is live", liveTrade.status === 409, JSON.stringify(liveTrade.data));

  /* ---------------- custom leagues ---------------- */
  const league = await host.call("/api/leagues", {
    method: "POST",
    body: { name: customLeagueName, sport: "cricket", category: "Community", maxSquad: 12, maxOverseas: 2, minSquad: 5, description: "Feature test league" },
  });
  expect("a custom league can be created", league.status === 201 && league.data.league.isCustom === true, JSON.stringify(league.data));

  const dupLeague = await host.call("/api/leagues", {
    method: "POST",
    body: { name: customLeagueName, sport: "cricket", category: "Community" },
  });
  expect("duplicate league names are refused", dupLeague.status === 409, JSON.stringify(dupLeague.data));

  const detail = await host.call(`/api/leagues/${encodeURIComponent(customLeagueName)}`);
  expect(
    "custom league exposes its rules and franchises",
    detail.status === 200 && detail.data.league.maxSquad === 12 && detail.data.league.maxOverseas === 2 && detail.data.teams.length > 0,
    JSON.stringify(detail.data.league)
  );

  const tooBig = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: customLeagueName, auctionMode: "Practice Auction", team: "mumbai", visibility: "Public", bidTimer: 5, purse: 100, squadLimit: 18 },
  });
  expect("league squad limits are enforced when creating a room", tooBig.status === 422, JSON.stringify(tooBig.data));

  const customRoom = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: customLeagueName, auctionMode: "Practice Auction", team: "chennai", visibility: "Public", bidTimer: 5, purse: 100, squadLimit: 10 },
  });
  expect("a room can be created from a custom league", customRoom.status === 201, JSON.stringify(customRoom.data));
  const customView = await host.call(`/api/rooms/${customRoom.data.code}`);
  expect(
    "the room carries the league rules",
    customView.data.room.league && customView.data.room.league.maxOverseas === 2,
    JSON.stringify(customView.data.room.league)
  );

  /* ---------------- legacy room compatibility ---------------- */
  const legacyRoom = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: "PKL Season 12", auctionMode: "Practice Auction", team: "pkl-patna", visibility: "Private", bidTimer: 5, purse: 60 },
  });
  const legacyDb = new pg.Client({ connectionString: DB_URL });
  await legacyDb.connect();
  try {
    await legacyDb.query("update rooms set league_id=null, auction_mode='Mini Auction (legacy)' where code=$1", [legacyRoom.data.code]);
  } finally {
    await legacyDb.end();
  }
  const legacyJoin = await p2.call("/api/rooms/join", { method: "POST", body: { code: legacyRoom.data.code, team: "pkl-jaipur" } });
  expect("a legacy room without a league row still accepts a valid-sport team", legacyJoin.status === 200, JSON.stringify(legacyJoin.data));
  const legacyStart = await host.call(`/api/rooms/${legacyRoom.data.code}/start`, { method: "POST", body: {} });
  const legacyView = await host.call(`/api/rooms/${legacyRoom.data.code}`);
  expect(
    "a legacy room keeps its stored mode behaviour",
    legacyStart.status === 200 && legacyView.data.auction.total === 12,
    JSON.stringify({ start: legacyStart.data, total: legacyView.data.auction.total })
  );
  const legacyWrongSport = await p1.call("/api/rooms/join", { method: "POST", body: { code: legacyRoom.data.code, team: "mumbai" } });
  expect("a started legacy room still refuses late manager joins", legacyWrongSport.status === 409, JSON.stringify(legacyWrongSport.data));

  /* ---------------- minimum squad at auction completion ---------------- */
  const blockLeagueName = `Min Block ${suffix}`;
  const blockLeague = await host.call("/api/leagues", {
    method: "POST",
    body: { name: blockLeagueName, sport: "cricket", category: "Community", maxSquad: 25, minSquad: 5, description: "Minimum squad completion test" },
  });
  expect("a league with a minimum squad can be created", blockLeague.status === 201, JSON.stringify(blockLeague.data));
  const blockRoom = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: blockLeagueName, auctionMode: "Practice Auction", team: "mumbai", visibility: "Private", bidTimer: 5, purse: 100 },
  });
  await p1.call("/api/rooms/join", { method: "POST", body: { code: blockRoom.data.code, team: "chennai" } });
  await host.call(`/api/rooms/${blockRoom.data.code}/start`, { method: "POST", body: {} });
  let blockedNext = null;
  for (let i = 0; i < 5; i += 1) {
    blockedNext = await host.call(`/api/rooms/${blockRoom.data.code}/next`, { method: "POST", body: {} });
  }
  const lastLotView = await host.call(`/api/rooms/${blockRoom.data.code}`);
  expect(
    "the final lot is not reported as blocked while it is still open",
    lastLotView.data.completion.atEnd === false && lastLotView.data.completion.blocked === false && lastLotView.data.auction.phase === "bidding",
    JSON.stringify({ completion: lastLotView.data.completion, phase: lastLotView.data.auction.phase })
  );
  blockedNext = await host.call(`/api/rooms/${blockRoom.data.code}/next`, { method: "POST", body: {} });
  expect(
    "completion is refused when a manager is below the league minimum",
    blockedNext.status === 409 && /at least 5 players/.test(blockedNext.data.error || "") && /Feature Host/.test(blockedNext.data.error || ""),
    JSON.stringify(blockedNext.data)
  );
  const blockedView = await host.call(`/api/rooms/${blockRoom.data.code}`);
  expect(
    "a refused completion leaves the room live and reports the shortfall",
    blockedView.data.room.status === "live" && blockedView.data.completion.atEnd === true && blockedView.data.completion.blocked === true && blockedView.data.completion.shortfalls.length === 2,
    JSON.stringify(blockedView.data.completion)
  );
  const retry = await host.call(`/api/rooms/${blockRoom.data.code}/next`, { method: "POST", body: {} });
  expect("a refused completion is not written later by a retry", retry.status === 409 && (await host.call(`/api/rooms/${blockRoom.data.code}`)).data.room.status === "live", JSON.stringify(retry.data));

  const validLeagueName = `Min Valid ${suffix}`;
  await host.call("/api/leagues", {
    method: "POST",
    body: { name: validLeagueName, sport: "cricket", category: "Community", maxSquad: 25, minSquad: 1, description: "Valid completion test" },
  });
  const validRoom = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: validLeagueName, auctionMode: "Practice Auction", team: "mumbai", visibility: "Private", bidTimer: 5, purse: 100 },
  });
  await host.call(`/api/rooms/${validRoom.data.code}/start`, { method: "POST", body: {} });
  const validLot = (await host.call(`/api/rooms/${validRoom.data.code}`)).data.auction;
  await host.call(`/api/rooms/${validRoom.data.code}/bid`, { method: "POST", body: { amount: validLot.nextMin } });
  let validNext = null;
  for (let i = 0; i < 6; i += 1) {
    validNext = await host.call(`/api/rooms/${validRoom.data.code}/next`, { method: "POST", body: {} });
  }
  const validView = await host.call(`/api/rooms/${validRoom.data.code}`);
  expect("a valid auction still completes after the minimum is met", validNext.status === 200 && validView.data.room.status === "complete", JSON.stringify({ next: validNext.data, status: validView.data.room.status }));

  /* ---------------- uploads ---------------- */
  const avatar = await host.call("/api/me/avatar", { method: "POST", body: { dataUrl: TINY_PNG } });
  expect("a valid PNG avatar is accepted", avatar.status === 200 && /^\/uploads\/[a-z0-9-]+\.png$/.test(avatar.data.avatarPath || ""), JSON.stringify(avatar.data));
  // Stored images are only served to a signed-in session.
  const served = await host.call(avatar.data.avatarPath);
  expect(
    "the stored avatar is served as an image to its signed-in owner",
    served.status === 200 && served.headers.get("content-type") === "image/png",
    served.status
  );
  const anonImage = await fetch(BASE + avatar.data.avatarPath);
  expect("an avatar is a public image and loads for anonymous visitors", anonImage.status === 200, anonImage.status);
  const meWithAvatar = await host.call("/api/me");
  expect("the avatar path is saved on the account", meWithAvatar.data.user.avatar_path === avatar.data.avatarPath, JSON.stringify(meWithAvatar.data.user));

  const badType = await host.call("/api/me/avatar", { method: "POST", body: { dataUrl: "data:image/png;base64,R0lGODlhAQABAAAAACw=" } });
  expect("a disguised non-PNG is rejected", badType.status === 422, JSON.stringify(badType.data));
  const notImage = await host.call("/api/me/avatar", { method: "POST", body: { dataUrl: "data:text/plain;base64,aGVsbG8=" } });
  expect("a non-image data URL is rejected", notImage.status === 422, JSON.stringify(notImage.data));

  const traversal = await fetch(`${BASE}/uploads/../server/db.js`);
  expect("upload paths cannot escape the upload directory", traversal.status === 404, String(traversal.status));

  const removed = await host.call("/api/me/avatar", { method: "DELETE" });
  expect("the avatar can be removed", removed.status === 200 && removed.data.avatarPath === null, JSON.stringify(removed.data));

  /* ---------------- community images ---------------- */
  const post = await host.call("/api/community/posts", {
    method: "POST",
    body: { category: "Discussions", title: `Image post ${suffix}`, body: "Testing uploads", imageDataUrl: TINY_PNG },
  });
  expect("a community post with an image is created", post.status === 201, JSON.stringify(post.data));
  const feed = await host.call("/api/community");
  const withImage = feed.data.posts.find((p) => p.id === post.data.id);
  expect("the post image is stored and returned", Boolean(withImage && withImage.image_path), JSON.stringify(withImage));

  /* ---------------- AI gating ---------------- */
  const ai = await host.call("/api/analytics/insights", { method: "POST", body: { code: roomCode } });
  expect(
    "AI insights report that no provider is configured instead of faking a result",
    ai.status === 503 && /OPENAI_API_KEY/.test(ai.data.error || ""),
    JSON.stringify(ai.data)
  );

  /* ---------------- leadership lock ---------------- */
  const pool = new pg.Pool({ connectionString: DB_URL, max: 1 });
  const lock = await pool.query("select pg_try_advisory_lock(728114533) as ok");
  expect("the running server holds the auction tick leadership lock", lock.rows[0].ok === false, JSON.stringify(lock.rows[0]));
  await pool.query("select pg_advisory_unlock(728114533)").catch(() => {});
  await pool.end();

  /* ---------------- security guards ---------------- */
  const crossOrigin = await host.call("/api/me", {
    method: "PATCH",
    headers: { origin: "https://evil.example" },
    body: { displayName: "Hacked" },
  });
  expect("cross-origin mutations are blocked", crossOrigin.status === 403, JSON.stringify(crossOrigin.data));

  const forgedImage = await host.call("/api/community/posts", {
    method: "POST",
    body: { category: "Discussions", title: `Forged image ${suffix}`, body: "No upload behind this path", imagePath: "https://evil.example/x.png" },
  });
  expect("community posts reject client-supplied image paths", forgedImage.status === 422, JSON.stringify(forgedImage.data));

  const [publicAsset, dockerfile, envFile, serverSource] = await Promise.all([
    fetch(`${BASE}/app.js`),
    fetch(`${BASE}/Dockerfile`),
    fetch(`${BASE}/.env`),
    fetch(`${BASE}/server/api.js`),
  ]);
  expect(
    "static hosting serves the SPA bundle",
    publicAsset.status === 200 && /javascript/.test(publicAsset.headers.get("content-type") || ""),
    String(publicAsset.status)
  );
  expect(
    "static hosting never serves deployment config, .env or server source",
    dockerfile.status === 404 && envFile.status === 404 && serverSource.status === 404,
    `${dockerfile.status}/${envFile.status}/${serverSource.status}`
  );

  const badContentType = await host.call("/api/me", {
    method: "PATCH",
    headers: { "content-type": "text/plain" },
    body: JSON.stringify({ displayName: "Nope" }),
  });
  expect("mutations require a JSON content type", badContentType.status === 415, JSON.stringify(badContentType.data));

  const anonymous = await makeClient("anon").call(`/api/rooms/${roomCode}`);
  expect("anonymous room reads are rejected", anonymous.status === 401, JSON.stringify(anonymous.data));

  const outsider = makeClient("outsider");
  await register(outsider, `feat_out_${suffix}`, "Outsider");
  const outsiderRoom = await outsider.call(`/api/rooms/${roomCode}`);
  expect("non-members cannot read a private room state", outsiderRoom.status === 403, JSON.stringify(outsiderRoom.data));

  const outsiderTrade = await outsider.call(`/api/rooms/${roomCode}/trades`, { method: "POST", body: { lotId: 1, toUserId: 1, price: 1 } });
  expect("non-members cannot create trades", outsiderTrade.status === 403, JSON.stringify(outsiderTrade.data));

  /* ---------------- websocket still works ---------------- */
  const wsDelivered = await new Promise((resolve) => {
    const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/ws`, { headers: { cookie: p1.cookie } });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve(value);
    };
    ws.on("open", () => ws.send(JSON.stringify({ type: "subscribe", code: roomCode })));
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.type === "room" && msg.state.room.code === roomCode) finish(true);
      } catch {
        /* ignore */
      }
    });
    ws.on("error", () => finish(false));
    setTimeout(() => finish(false), 5000);
  });
  expect("websocket still delivers room state after the new routes", wsDelivered === true, String(wsDelivered));

  /* ---------------- late spectators ---------------- */
  const lateRoom = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: "PKL Season 12", auctionMode: "Practice Auction", team: "pkl-patna", visibility: "Public", bidTimer: 5, purse: 60, squadLimit: 25, minIncrement: 0.25 },
  });
  const lateCode = lateRoom.data.code;
  await p1.call("/api/rooms/join", { method: "POST", body: { code: lateCode, team: "pkl-jaipur" } });

  const early = makeClient("early");
  await register(early, `feat_early_${suffix}`, "Early Watcher");
  const earlyJoin = await early.call("/api/rooms/join", { method: "POST", body: { code: lateCode, spectate: true } });
  expect(
    "a spectator can join while the room is still waiting",
    earlyJoin.status === 200 && earlyJoin.data.spectating === true && earlyJoin.data.late === false,
    JSON.stringify(earlyJoin.data)
  );

  const startedRoom = await host.call(`/api/rooms/${lateCode}/start`, { method: "POST", body: {} });
  expect("the auction starts", startedRoom.status === 200, JSON.stringify(startedRoom.data));

  const late = makeClient("late");
  const lateUsername = `feat_late_${suffix}`;
  await register(late, lateUsername, "Late Watcher");
  const lateJoin = await late.call("/api/rooms/join", { method: "POST", body: { code: lateCode, spectate: true } });
  expect(
    "a late arrival joins as a spectator",
    lateJoin.status === 200 && lateJoin.data.spectating === true && lateJoin.data.late === true,
    JSON.stringify(lateJoin.data)
  );

  const lateState = await late.call(`/api/rooms/${lateCode}`);
  expect(
    "late spectators watch the live room and current lot",
    lateState.status === 200 && lateState.data.room.status === "live" && lateState.data.viewerRole === "spectator" && Boolean(lateState.data.auction.player),
    JSON.stringify({ status: lateState.status, role: lateState.data.viewerRole, phase: lateState.data.auction && lateState.data.auction.phase })
  );
  expect(
    "late spectators get no team and no purse",
    Boolean(lateState.data.me) &&
      lateState.data.me.spectator === true &&
      lateState.data.me.team === "Spectator" &&
      lateState.data.me.purse === null &&
      lateState.data.me.remaining === null,
    JSON.stringify(lateState.data.me)
  );
  const lateMember = lateState.data.members.find((m) => m.name === "Late Watcher");
  expect(
    "the spectator is listed as a spectator without a purse",
    Boolean(lateMember) && lateMember.spectator === true && lateMember.remaining === null && lateMember.squad === 0,
    JSON.stringify(lateMember)
  );
  expect("spectators do not count as managers", lateState.data.room.memberCount === 2, JSON.stringify(lateState.data.room));

  const hostView = await host.call(`/api/rooms/${lateCode}`);
  expect(
    "the room creator remains the host",
    hostView.data.isHost === true && hostView.data.viewerRole === "manager" && hostView.data.room.hostName === "Feature Host",
    JSON.stringify({ isHost: hostView.data.isHost, role: hostView.data.viewerRole })
  );

  const lateManager = makeClient("lateManager");
  const lateManagerUsername = `feat_lateman_${suffix}`;
  await register(lateManager, lateManagerUsername, "Late Manager");
  const lateManagerJoin = await lateManager.call("/api/rooms/join", { method: "POST", body: { code: lateCode, team: "pkl-delhi" } });
  expect(
    "manager joins are still rejected after the start",
    lateManagerJoin.status === 409 && /spectator/i.test(lateManagerJoin.data.error || ""),
    JSON.stringify(lateManagerJoin.data)
  );

  const selfPromote = await late.call("/api/rooms/join", { method: "POST", body: { code: lateCode, team: "pkl-delhi" } });
  expect("a late spectator cannot promote itself to manager", selfPromote.status === 409, JSON.stringify(selfPromote.data));

  const lateBid = await late.call(`/api/rooms/${lateCode}/bid`, { method: "POST", body: { amount: 1 } });
  expect("spectators cannot bid", lateBid.status === 403, JSON.stringify(lateBid.data));
  const latePause = await late.call(`/api/rooms/${lateCode}/pause`, { method: "POST", body: {} });
  expect("spectators cannot pause the auction", latePause.status === 403, JSON.stringify(latePause.data));
  const lateNext = await late.call(`/api/rooms/${lateCode}/next`, { method: "POST", body: {} });
  expect("spectators cannot skip lots", lateNext.status === 403, JSON.stringify(lateNext.data));
  const lateSettings = await late.call(`/api/rooms/${lateCode}`, { method: "PATCH", body: { bidTimer: 20 } });
  const afterSettings = await host.call(`/api/rooms/${lateCode}`);
  expect(
    "spectators cannot change room settings",
    lateSettings.status === 403 && afterSettings.data.room.bidTimer === 5,
    JSON.stringify(lateSettings.data)
  );

  /* a waiting room isolates the manager-only rules from the live-room rules */
  const waitRoom = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: "PKL Season 12", auctionMode: "Practice Auction", team: "pkl-patna", visibility: "Public", bidTimer: 5, purse: 60, squadLimit: 25 },
  });
  const waitCode = waitRoom.data.code;
  const waitSpec = makeClient("waitSpec");
  await register(waitSpec, `feat_waitspec_${suffix}`, "Waiting Spectator");
  await waitSpec.call("/api/rooms/join", { method: "POST", body: { code: waitCode, spectate: true } });
  const specStart = await waitSpec.call(`/api/rooms/${waitCode}/start`, { method: "POST", body: {} });
  expect("a spectator cannot start the auction", specStart.status === 403, JSON.stringify(specStart.data));
  const specTrade = await waitSpec.call(`/api/rooms/${waitCode}/trades`, { method: "POST", body: { lotId: 1, toUserId: 1, price: 1 } });
  expect("a spectator cannot create trades", specTrade.status === 403, JSON.stringify(specTrade.data));
  const specRelease = await waitSpec.call(`/api/rooms/${waitCode}/release`, { method: "POST", body: { lotId: 1 } });
  expect("a spectator cannot release players", specRelease.status === 403 || specRelease.status === 404, JSON.stringify(specRelease.data));
  const specChat = await waitSpec.call(`/api/rooms/${waitCode}/chat`, { method: "POST", body: { body: "Good luck everyone" } });
  expect("spectators may use the room chat", specChat.status === 201 || specChat.status === 200, JSON.stringify(specChat.data));

  const db = new pg.Pool({ connectionString: DB_URL });
  try {
    const row = (
      await db.query(
        "select m.member_role, m.team_id from room_members m join rooms r on r.id=m.room_id join users u on u.id=m.user_id where r.code=$1 and u.username=$2",
        [lateCode, lateUsername]
      )
    ).rows[0];
    expect("the spectator row has no team in the database", Boolean(row) && row.member_role === "spectator" && row.team_id === null, JSON.stringify(row));
    let checkViolation = null;
    try {
      await db.query(
        "insert into room_members (room_id,user_id,team_id,member_role) select r.id, u.id, t.id, 'spectator' from rooms r, users u, teams t where r.code=$1 and u.username=$2 and t.key=$3",
        [waitCode, lateManagerUsername, "pkl-patna"]
      );
    } catch (e) {
      checkViolation = e.code;
    }
    expect("the database refuses a spectator holding a team", checkViolation === "23514", String(checkViolation));
  } finally {
    await db.end();
  }

  /* a spectator sees a live bid pushed over the websocket */
  const spectatorLive = await new Promise((resolve) => {
    const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/ws`, { headers: { cookie: late.cookie } });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve(value);
    };
    ws.on("open", () => ws.send(JSON.stringify({ type: "subscribe", code: lateCode })));
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.type === "room" && msg.state.room.code === lateCode && msg.state.viewerRole === "spectator" && msg.state.auction.currentBid != null) finish(true);
      } catch {
        /* ignore */
      }
    });
    ws.on("error", () => finish(false));
    setTimeout(() => {
      p1.call(`/api/rooms/${lateCode}/bid`, { method: "POST", body: { amount: lateState.data.auction.nextMin } }).catch(() => {});
    }, 300);
    setTimeout(() => finish(false), 7000);
  });
  expect("a spectator receives live bid updates", spectatorLive === true, String(spectatorLive));

  const lateAgain = await late.call(`/api/rooms/${lateCode}`);
  expect(
    "a reconnecting spectator stays a spectator",
    lateAgain.data.viewerRole === "spectator" && lateAgain.data.me.spectator === true && lateAgain.data.me.purse === null,
    JSON.stringify(lateAgain.data.me)
  );

  /* ---------------- join and start races ---------------- */
  const pklTeams = (await host.call(`/api/teams?league=${encodeURIComponent("PKL Season 12")}`)).data.teams.map((t) => t.key);
  for (let i = 0; i < 2; i++) {
    const raceRoom = await host.call("/api/rooms", {
      method: "POST",
      body: { competition: "PKL Season 12", auctionMode: "Practice Auction", team: pklTeams[i], visibility: "Public", bidTimer: 5, purse: 60, squadLimit: 25 },
    });
    const racer = makeClient(`racer${i}`);
    await register(racer, `frc${i}_${suffix}`, `Race Manager ${i}`);
    const freeTeam = pklTeams.find((key) => key !== pklTeams[i]);
    const [raceJoin, raceStart] = await Promise.all([
      racer.call("/api/rooms/join", { method: "POST", body: { code: raceRoom.data.code, team: freeTeam } }),
      host.call(`/api/rooms/${raceRoom.data.code}/start`, { method: "POST", body: {} }),
    ]);
    const raceView = await host.call(`/api/rooms/${raceRoom.data.code}`);
    const racerRow = raceView.data.members.find((m) => m.name === `Race Manager ${i}`);
    const settledCleanly = raceJoin.status === 200 ? Boolean(racerRow) && racerRow.spectator === false : raceJoin.status === 409 && !racerRow;
    expect(
      `a manager join racing the start (${i + 1}) settles without a half-joined manager`,
      raceStart.status === 200 && raceView.data.room.status === "live" && settledCleanly,
      JSON.stringify({ join: raceJoin.status, start: raceStart.status, row: racerRow })
    );

    const specRoom = await host.call("/api/rooms", {
      method: "POST",
      body: { competition: "PKL Season 12", auctionMode: "Practice Auction", team: pklTeams[i], visibility: "Public", bidTimer: 5, purse: 60, squadLimit: 25 },
    });
    const specRacer = makeClient(`specracer${i}`);
    await register(specRacer, `fsr${i}_${suffix}`, `Race Watcher ${i}`);
    const [specJoin, specStartRace] = await Promise.all([
      specRacer.call("/api/rooms/join", { method: "POST", body: { code: specRoom.data.code, spectate: true } }),
      host.call(`/api/rooms/${specRoom.data.code}/start`, { method: "POST", body: {} }),
    ]);
    const specView = await specRacer.call(`/api/rooms/${specRoom.data.code}`);
    expect(
      `a spectator join racing the start (${i + 1}) always ends as a spectator`,
      specJoin.status === 200 && specJoin.data.spectating === true && specStartRace.status === 200 && specView.data.viewerRole === "spectator" && specView.data.me.purse === null,
      JSON.stringify({ join: specJoin.status, start: specStartRace.status, role: specView.data.viewerRole })
    );
  }

  /* ---------------- revoked membership over the live feed ---------------- */
  const revokeDb = new pg.Client({ connectionString: DB_URL });
  await revokeDb.connect();
  try {
    const revoked = await new Promise((resolve) => {
      const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/ws`, { headers: { cookie: late.cookie } });
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        resolve(value);
      };
      ws.on("open", () => ws.send(JSON.stringify({ type: "subscribe", code: lateCode })));
      ws.on("message", async (raw) => {
        let msg;
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (msg.type === "room" && msg.state.room.code === lateCode && msg.state.viewerRole === "spectator") {
          // Removing the membership triggers the next broadcast's revalidation.
          await revokeDb.query(
            "delete from room_members m using rooms r, users u where m.room_id=r.id and m.user_id=u.id and r.code=$1 and u.username=$2",
            [lateCode, lateUsername]
          );
          await host.call(`/api/rooms/${lateCode}/chat`, { method: "POST", body: { body: "membership recheck" } });
        }
        if (msg.type === "revoked") finish(true);
      });
      ws.on("error", () => finish(false));
      setTimeout(() => finish(false), 6000);
    });
    expect("a removed member is told the feed ended instead of going silent", revoked === true, String(revoked));
  } finally {
    await revokeDb.end();
  }

  console.log(`\n${passed} passed · ${failed} failed`);
  if (failed) process.exitCode = 1;
}

main().catch((e) => {
  console.error("FATAL", e);
  process.exitCode = 1;
});
