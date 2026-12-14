import fs from "node:fs";
import WebSocket from "ws";

const BASE = process.env.BASE_URL || "http://127.0.0.1:3000";
const WS_BASE = BASE.replace(/^http/, "ws");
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
    async call(path, { method = "GET", body, expect: expected } = {}) {
      const headers = {};
      const mutation = method !== "GET" && method !== "HEAD";
      if (mutation) headers["content-type"] = "application/json";
      if (cookie) headers.cookie = cookie;
      const res = await fetch(BASE + path, {
        method,
        headers,
        body: mutation ? JSON.stringify(body || {}) : undefined,
      });
      const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      if (setCookies.length) cookie = setCookies.map((c) => c.split(";")[0]).join("; ");
      let data = null;
      try {
        data = await res.json();
      } catch {
        /* ignore */
      }
      if (expected != null && res.status !== expected) {
        throw new Error(`${method} ${path} -> ${res.status}, expected ${expected}: ${JSON.stringify(data)}`);
      }
      return { status: res.status, data };
    },
  };
}

async function waitFor(fn, timeout = 25000, interval = 250) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error("timed out waiting for condition");
}

function wsCollector(cookie, code) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/ws`, { headers: { cookie } });
    const messages = [];
    ws.on("open", () => ws.send(JSON.stringify({ type: "subscribe", code })));
    ws.on("message", (raw) => {
      try {
        messages.push(JSON.parse(String(raw)));
      } catch {
        /* ignore */
      }
    });
    ws.on("error", reject);
    resolve({ ws, messages });
  });
}

const suffix = Math.random().toString(36).slice(2, 8);
const host = makeClient("host");
const p1 = makeClient("p1");
const p2 = makeClient("p2");
const outsider = makeClient("outsider");

async function main() {
  const health = await host.call("/api/health");
  expect("health reports PostgreSQL", health.status === 200 && health.data.database === "postgresql", JSON.stringify(health.data));

  const badUser = await host.call("/api/auth/register", {
    method: "POST",
    body: { username: "no", displayName: "X", password: "longenough" },
  });
  expect("registration rejects invalid username", badUser.status === 422, JSON.stringify(badUser.data));
  const badPass = await host.call("/api/auth/register", {
    method: "POST",
    body: { username: `short${suffix}`, displayName: "Short", password: "123" },
  });
  expect("registration rejects short password", badPass.status === 422, JSON.stringify(badPass.data));

  const hostReg = await host.call("/api/auth/register", {
    method: "POST",
    body: { username: `host_${suffix}`, displayName: "Hostman", password: "auction123" },
  });
  expect("host registers", hostReg.status === 201 && hostReg.data.user.id > 0, JSON.stringify(hostReg.data));
  for (const [client, name] of [
    [p1, "Ravi"],
    [p2, "Asha"],
    [outsider, "Nevil"],
  ]) {
    const reg = await client.call("/api/auth/register", {
      method: "POST",
      body: { username: `${name.toLowerCase()}_${suffix}`, displayName: name, password: "auction123" },
    });
    expect(`${name} registers`, reg.status === 201, JSON.stringify(reg.data));
  }

  const dup = await makeClient("dup").call("/api/auth/register", {
    method: "POST",
    body: { username: `host_${suffix}`, displayName: "Copy", password: "auction123" },
  });
  expect("duplicate username is rejected", dup.status === 409, JSON.stringify(dup.data));

  const wrongLogin = await makeClient("wrong").call("/api/auth/login", {
    method: "POST",
    body: { username: `host_${suffix}`, password: "not-the-password" },
  });
  expect("wrong password is rejected", wrongLogin.status === 401, JSON.stringify(wrongLogin.data));

  const anonymous = await fetch(`${BASE}/api/home`);
  expect("home requires authentication", anonymous.status === 401);
  expect("session returns current user", (await host.call("/api/me")).data.user.username === `host_${suffix}`);

  const badRoom = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: "IPL 2027", auctionMode: "Mega Auction", team: "mumbai", visibility: "Public", bidTimer: 70, purse: 120 },
  });
  expect("server rejects invalid bid timer", badRoom.status === 422, JSON.stringify(badRoom.data));
  const badTeam = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: "IPL 2027", auctionMode: "Mega Auction", team: "pkl-patna", visibility: "Public", bidTimer: 5, purse: 120 },
  });
  expect("server rejects team from another sport", badTeam.status === 422, JSON.stringify(badTeam.data));
  const badPurse = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: "IPL 2027", auctionMode: "Mega Auction", team: "mumbai", visibility: "Public", bidTimer: 5, purse: 1 },
  });
  expect("server rejects an invalid purse", badPurse.status === 422, JSON.stringify(badPurse.data));

  /* ---------------- league-team membership and mode allowlist ---------------- */
  const crossLeagueTeam = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: "La Liga Draft 2027", auctionMode: "Mega Auction", team: "fc-cosmos", visibility: "Public", bidTimer: 5, purse: 120 },
  });
  expect("server rejects a team from another league of the same sport", crossLeagueTeam.status === 422, JSON.stringify(crossLeagueTeam.data));
  const crossSportTeam = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: "La Liga Draft 2027", auctionMode: "Mega Auction", team: "mumbai", visibility: "Public", bidTimer: 5, purse: 120 },
  });
  expect("server rejects a team from another sport in the selected league", crossSportTeam.status === 422, JSON.stringify(crossSportTeam.data));

  const modes = await host.call("/api/auction-modes");
  const modeIds = modes.data && modes.data.modes ? modes.data.modes.map((m) => m.id) : [];
  expect(
    "the server advertises exactly the four implemented auction modes",
    modes.status === 200 && modeIds.length === 4 && ["Mini Auction 2027", "Mega Auction", "Custom Auction", "Practice Auction"].every((m) => modeIds.includes(m)),
    JSON.stringify(modeIds)
  );
  const frontendSource = fs.readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const frontendModeMatch = frontendSource.match(/const modeList = (\[[^\]]*\]);/);
  const frontendModes = frontendModeMatch ? JSON.parse(frontendModeMatch[1]) : [];
  expect(
    "the frontend mode list exactly matches the server allowlist",
    frontendModes.length === 4 && [...frontendModes].sort().join("|") === [...modeIds].sort().join("|"),
    { frontendModes, modeIds }
  );
  const legends = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: "IPL 2027", auctionMode: "Legends Upgrade", team: "mumbai", visibility: "Public", bidTimer: 5, purse: 120 },
  });
  expect("server rejects an unimplemented auction mode", legends.status === 422, JSON.stringify(legends.data));
  const normalized = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: "IPL 2027", auctionMode: "  mega   auction ", team: "delhi", visibility: "Private", bidTimer: 5, purse: 120 },
  });
  const normalizedState = normalized.status === 201 ? await host.call(`/api/rooms/${normalized.data.code}`) : { data: null };
  expect(
    "a supported mode is normalised to its canonical label",
    normalized.status === 201 && normalizedState.data.room.auctionMode === "Mega Auction",
    JSON.stringify({ status: normalized.status, mode: normalizedState.data && normalizedState.data.room.auctionMode })
  );
  const hiddenLeague = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: "WPL 2027", auctionMode: "Mega Auction", team: "mumbai", visibility: "Public", bidTimer: 5, purse: 120 },
  });
  expect("a hidden demo league cannot be used for a new room", hiddenLeague.status === 422, JSON.stringify(hiddenLeague.data));

  const catalogue = await host.call("/api/leagues");
  const leagueNames = catalogue.data.leagues.map((l) => l.name);
  expect("the catalogue hides the mislabelled WPL demo", !leagueNames.includes("WPL 2027"), JSON.stringify(leagueNames));
  const laLiga = catalogue.data.leagues.find((l) => l.name === "La Liga Draft 2027");
  expect("fictional football competitions are marked as demos", Boolean(laLiga && laLiga.isDemo === true), JSON.stringify(laLiga));
  const footballPlayers = await host.call("/api/players?sport=football");
  expect(
    "every player statistic row is labelled as demo data",
    footballPlayers.data.rows.length > 0 && footballPlayers.data.rows.every((p) => p.source === "demo"),
    JSON.stringify(footballPlayers.data.rows.map((p) => p.source))
  );

  const room = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: "IPL 2027", auctionMode: "Mini Auction 2027", team: "mumbai", visibility: "Public", bidTimer: 5, purse: 100 },
  });
  const code = room.data.code;
  expect("host creates a room with a code", room.status === 201 && /^P[A-Z0-9]{5}$/.test(code), JSON.stringify(room.data));

  const preview = await outsider.call(`/api/rooms/preview?code=${code}`);
  expect("room preview exposes host and competition", preview.status === 200 && preview.data.hostName === "Hostman" && preview.data.competition === "IPL 2027", JSON.stringify(preview.data));

  expect("first player joins", (await p1.call("/api/rooms/join", { method: "POST", body: { code, team: "chennai" } })).status === 200);
  const sameTeam = await p2.call("/api/rooms/join", { method: "POST", body: { code, team: "chennai" } });
  expect("server rejects an already-selected team", sameTeam.status === 409, JSON.stringify(sameTeam.data));
  expect("second player joins with a free team", (await p2.call("/api/rooms/join", { method: "POST", body: { code, team: "bengaluru" } })).status === 200);

  expect("non-host cannot start the auction", (await p1.call(`/api/rooms/${code}/start`, { method: "POST" })).status === 403);
  expect("non-member cannot read the room", (await outsider.call(`/api/rooms/${code}`)).status === 403);
  expect("non-host cannot change settings", (await p1.call(`/api/rooms/${code}`, { method: "PATCH", body: { bidTimer: 10 } })).status === 403);
  const settings = await host.call(`/api/rooms/${code}`, { method: "PATCH", body: { bidTimer: 5 } });
  expect("host changes the bid timer", settings.status === 200 && settings.data.bidTimer === 5, JSON.stringify(settings.data));

  const watcher = await wsCollector(p1.cookie, code);
  const hostSocket = await wsCollector(host.cookie, code);
  await waitFor(() => hostSocket.messages.some((m) => m.type === "room"), 8000).catch(() => {});
  expect("websocket subscriber receives room state", hostSocket.messages.some((m) => m.type === "room" && m.state.room.code === code));

  const started = await host.call(`/api/rooms/${code}/start`, { method: "POST" });
  expect("host starts the auction", started.status === 200 && started.data.lots === 12, JSON.stringify(started.data));
  expect("auction cannot be started twice", (await host.call(`/api/rooms/${code}/start`, { method: "POST" })).status === 409);
  expect("room locks joins after start", (await outsider.call("/api/rooms/join", { method: "POST", body: { code, team: "delhi" } })).status === 409);

  const state1 = await p1.call(`/api/rooms/${code}`);
  const auction = state1.data.auction;
  expect("first lot is on the block", auction.phase === "bidding" && auction.player && auction.position === 1 && auction.total === 12, JSON.stringify(auction));
  expect("room shows all managers and host", state1.data.members.length === 3 && state1.data.isHost === false && state1.data.room.hostName === "Hostman");

  const base = auction.player.basePrice;
  const low = await p1.call(`/api/rooms/${code}/bid`, { method: "POST", body: { amount: base - 1 } });
  expect("bid below base price is rejected", low.status === 422, JSON.stringify(low.data));
  expect("non-member cannot bid", (await outsider.call(`/api/rooms/${code}/bid`, { method: "POST", body: { amount: base } })).status === 403);
  const bid1 = await p1.call(`/api/rooms/${code}/bid`, { method: "POST", body: { amount: base } });
  expect("valid bid is accepted", bid1.status === 200 && bid1.data.bid === base, JSON.stringify(bid1.data));
  expect("same bidder cannot outbid themselves", (await p1.call(`/api/rooms/${code}/bid`, { method: "POST", body: { amount: base + 0.25 } })).status === 409);
  const bid2 = await p2.call(`/api/rooms/${code}/bid`, { method: "POST", body: { amount: base + 0.25 } });
  expect("second bidder outbids", bid2.status === 200, JSON.stringify(bid2.data));
  const bid3 = await p1.call(`/api/rooms/${code}/bid`, { method: "POST", body: { amount: base + 0.5 } });
  expect("first bidder can bid again", bid3.status === 200, JSON.stringify(bid3.data));

  const bidMessage = await waitFor(
    () => watcher.messages.find((m) => m.type === "room" && m.state.auction.currentBid === base + 0.5),
    8000
  ).catch(() => null);
  expect("websocket pushes the highest bid", !!bidMessage);
  const p1User = (await p1.call("/api/me")).data.user;
  const bidderState = await p1.call(`/api/rooms/${code}`);
  expect(
    "room state exposes the highest bidder id, not only the display name",
    bidderState.data.auction.bidderId === p1User.id,
    JSON.stringify(bidderState.data.auction)
  );

  const sold = await waitFor(async () => {
    const s = await p1.call(`/api/rooms/${code}`);
    return s.data.auction.phase === "sold" ? s.data : null;
  }, 15000);
  expect("lot is sold to the highest bidder when the timer ends", sold.auction.soldTo === "Ravi" && sold.auction.soldPrice === base + 0.5, JSON.stringify(sold.auction));
  expect(
    "decided lots carry the buyer id so squads never rely on display names",
    sold.decided.some((d) => d.status === "sold" && d.buyerId === p1User.id && d.price === base + 0.5),
    JSON.stringify(sold.decided)
  );
  const nextLot = await waitFor(async () => {
    const s = await p1.call(`/api/rooms/${code}`);
    return s.data.auction.phase === "bidding" && s.data.auction.position === 2 ? s.data : null;
  }, 10000);
  expect("auction advances to the next player", !!nextLot);
  const ravi = (await p2.call("/api/me")).data.user;
  const myTeams = await p1.call("/api/my-teams");
  const unit = myTeams.data.teams.find((t) => t.code === code);
  expect("bought player appears in the manager squad", unit && unit.roster.length === 1 && unit.roster[0].price === base + 0.5, JSON.stringify(unit && unit.roster));
  expect("purse and remaining budget are server-computed", unit.spent === base + 0.5 && Math.abs(unit.remaining - (100 - base - 0.5)) < 0.001, JSON.stringify({ spent: unit.spent, remaining: unit.remaining }));
  expect("leaderboard shows the winning manager", (await p1.call("/api/leaderboard")).data.rows.some((r) => r.name === "Ravi" && r.value === base + 0.5));

  const chatFail = await outsider.call(`/api/rooms/${code}/chat`, { method: "POST", body: { body: "hello" } });
  expect("non-member cannot chat", chatFail.status === 403, JSON.stringify(chatFail.data));
  const chatLong = await p1.call(`/api/rooms/${code}/chat`, { method: "POST", body: { body: "x".repeat(201) } });
  expect("oversized chat is rejected", chatLong.status === 422, JSON.stringify(chatLong.data));
  const chat = await p1.call(`/api/rooms/${code}/chat`, { method: "POST", body: { body: "Good buy, Ravi!" } });
  expect("member can chat", chat.status === 201, JSON.stringify(chat.data));
  const roomAfterChat = await p2.call(`/api/rooms/${code}`);
  expect("chat is persisted in the room", roomAfterChat.data.chat.some((m) => m.body === "Good buy, Ravi!"));

  const liveRelease = await p1.call(`/api/rooms/${code}/release`, { method: "POST", body: { lotId: unit.roster[0].lotId } });
  expect("server blocks releasing a player during a live auction", liveRelease.status === 409, JSON.stringify(liveRelease.data));
  const liveNonBuyer = await p2.call(`/api/rooms/${code}/release`, { method: "POST", body: { lotId: 1 } });
  expect("non-buyer cannot release another manager's player", liveNonBuyer.status === 409 || liveNonBuyer.status === 404, JSON.stringify(liveNonBuyer.data));

  const analytics = await p1.call("/api/analytics");
  expect("analytics is built from the real squad", analytics.data.hasData === true && analytics.data.squadSize === 1 && analytics.data.roleBreakdown.length > 0, JSON.stringify(analytics.data));
  const notifications = await host.call("/api/notifications");
  expect("notifications list real auction results", notifications.data.notifications.some((n) => n.kind === "sold" && n.text.includes("Ravi")));
  const players = await p1.call("/api/players?sport=cricket&role=BAT&nation=India&price=Under%205%20Cr&sort=Lowest%20Value&page=1");
  expect("player catalogue pages from PostgreSQL", players.data.rows.length > 0 && players.data.rows.every((p) => p.role === "BAT" && p.nation === "Indian" && p.base_price < 5), JSON.stringify(players.data));

  const privateRoom = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: "La Liga Draft 2027", auctionMode: "Practice Auction", team: "fc-northstar", visibility: "Private", bidTimer: 5, purse: 120 },
  });
  const priv = privateRoom.data.code;
  const listed = await p1.call("/api/rooms?status=waiting");
  expect("private room is absent from public listings", !listed.data.rooms.some((r) => r.code === priv));
  const wrongLeagueJoin = await p2.call("/api/rooms/join", { method: "POST", body: { code: priv, team: "fc-cosmos" } });
  expect("join rejects a team from another league in the same sport", wrongLeagueJoin.status === 422, JSON.stringify(wrongLeagueJoin.data));
  const rightLeagueJoin = await p2.call("/api/rooms/join", { method: "POST", body: { code: priv, team: "fc-royal" } });
  expect("join accepts a team from the room's league", rightLeagueJoin.status === 200, JSON.stringify(rightLeagueJoin.data));
  const crossLeagueJoin = await p2.call("/api/rooms/join", { method: "POST", body: { code: priv, team: "mumbai" } });
  expect("join rejects a team from another sport", crossLeagueJoin.status === 422, JSON.stringify(crossLeagueJoin.data));
  expect("invite code still opens the private room", (await p2.call(`/api/rooms/preview?code=${priv}`)).data.visibility === "Private");

  const practice = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: "PKL Season 12", auctionMode: "Practice Auction", team: "pkl-patna", visibility: "Public", bidTimer: 5, purse: 60 },
  });
  const pcode = practice.data.code;
  await p1.call("/api/rooms/join", { method: "POST", body: { code: pcode, team: "pkl-jaipur" } });
  await host.call(`/api/rooms/${pcode}/start`, { method: "POST" });
  const pstate = await p1.call(`/api/rooms/${pcode}`);
  expect("practice auction uses six lots", pstate.data.auction.total === 6, JSON.stringify(pstate.data.auction));
  await p1.call(`/api/rooms/${pcode}/bid`, { method: "POST", body: { amount: pstate.data.auction.nextMin } });
  const done = await waitFor(async () => {
    const s = await host.call(`/api/rooms/${pcode}`);
    return s.data.room.status === "complete" ? s.data : null;
  }, 90000, 700);
  expect("auction completes all lots and ends", done.room.status === "complete" && done.decided.length === 6, JSON.stringify({ status: done.room.status, decided: done.decided.length }));
  const pteam = (await p1.call("/api/my-teams")).data.teams.find((t) => t.code === pcode);
  expect("completed auction squad is stored", pteam.roster.length === 1, JSON.stringify(pteam.roster));
  const foreignRelease = await host.call(`/api/rooms/${pcode}/release`, { method: "POST", body: { lotId: pteam.roster[0].lotId } });
  expect("non-buyer cannot release a player from someone else's squad", foreignRelease.status === 404, JSON.stringify(foreignRelease.data));
  const release = await p1.call(`/api/rooms/${pcode}/release`, { method: "POST", body: { lotId: pteam.roster[0].lotId } });
  expect("buyer releases their player after the auction", release.status === 200 && release.data.refund > 0, JSON.stringify(release.data));
  const afterRelease = (await p1.call("/api/my-teams")).data.teams.find((t) => t.code === pcode);
  expect("release removes the player from the squad", afterRelease.roster.length === 0);

  const emailUser = makeClient("email");
  const emailReg = await emailUser.call("/api/auth/register", {
    method: "POST",
    body: { username: `mail_${suffix}`, displayName: "Mailer", email: `mail_${suffix}@example.com`, password: "auction123" },
  });
  expect("registration accepts an email", emailReg.status === 201 && emailReg.data.user.email === `mail_${suffix}@example.com`, JSON.stringify(emailReg.data));
  const emailLogin = await makeClient("email2").call("/api/auth/login", {
    method: "POST",
    body: { email: `mail_${suffix}@example.com`, password: "auction123" },
  });
  expect("login works with the email address", emailLogin.status === 200);

  const league = await p1.call(`/api/leagues/${encodeURIComponent("IPL 2027")}`);
  expect("league detail includes its franchises", league.status === 200 && league.data.teams.length === 10 && league.data.rooms.total > 0, JSON.stringify(league.data && league.data.rooms));
  const playerRows = await p1.call("/api/players?sport=football&page=1");
  expect("players carry sport-specific stats", playerRows.data.rows.every((p) => p.stats && p.source === "demo"), JSON.stringify(playerRows.data.rows[0]));
  const sportBoard = await p1.call("/api/leaderboard?sport=kabaddi");
  expect("leaderboard filters by sport", Array.isArray(sportBoard.data.rows) && !sportBoard.data.rows.some((r) => r.name === "Ravi"), JSON.stringify(sportBoard.data.rows));
  const analyticsByRoom = await p1.call(`/api/analytics?code=${code}`);
  expect("analytics can be scoped to a room", analyticsByRoom.data.hasData === true && analyticsByRoom.data.room.code === code);

  const community = await p1.call("/api/community");
  expect("community loads from the database", community.status === 200 && Array.isArray(community.data.posts) && Array.isArray(community.data.events), JSON.stringify(community.data && Object.keys(community.data)));
  const post = await p1.call("/api/community/posts", {
    method: "POST",
    body: { category: "Auction Strategies", title: `Test post ${suffix}`, body: "Bid early on all-rounders." },
  });
  expect("members can create a community post", post.status === 201 && post.data.id > 0, JSON.stringify(post.data));
  const postId = post.data.id;
  const like1 = await outsider.call(`/api/community/posts/${postId}/like`, { method: "POST" });
  const like2 = await outsider.call(`/api/community/posts/${postId}/like`, { method: "POST" });
  expect("likes toggle per user", like1.data.liked === true && like2.data.liked === false, JSON.stringify({ like1: like1.data, like2: like2.data }));
  const comment = await outsider.call(`/api/community/posts/${postId}/comments`, { method: "POST", body: { body: "Agreed, all-rounders matter." } });
  expect("comments are stored", comment.status === 201 && comment.data.id > 0, JSON.stringify(comment.data));
  const detail = await p2.call(`/api/community/posts/${postId}`);
  expect("post detail returns comments", detail.data.post.id === postId && detail.data.comments.some((c) => c.body.includes("all-rounders")));
  const report = await outsider.call(`/api/community/posts/${postId}/report`, { method: "POST", body: { reason: "Spam test" } });
  expect("posts can be reported", report.status === 200, JSON.stringify(report.data));
  const reportAgain = await outsider.call(`/api/community/posts/${postId}/report`, { method: "POST", body: { reason: "Spam test" } });
  expect("duplicate reports are blocked", reportAgain.status === 409, JSON.stringify(reportAgain.data));
  const foreignDelete = await outsider.call(`/api/community/posts/${postId}`, { method: "DELETE" });
  expect("non-authors cannot delete posts", foreignDelete.status === 403, JSON.stringify(foreignDelete.data));
  const ownDelete = await p1.call(`/api/community/posts/${postId}`, { method: "DELETE" });
  expect("authors can delete their posts", ownDelete.status === 200);

  const group = await p1.call("/api/community/groups", { method: "POST", body: { name: `Traders ${suffix}`, sport: "cricket", description: "Cricket analytics group" } });
  expect("groups can be created", group.status === 201);
  const groupJoin = await outsider.call(`/api/community/groups/${group.data.id}/join`, { method: "POST" });
  expect("groups can be joined", groupJoin.status === 200 && groupJoin.data.joined === true, JSON.stringify(groupJoin.data));

  const poll = await p2.call("/api/community/polls", { method: "POST", body: { question: `Best sport ${suffix}?`, options: ["Cricket", "Kabaddi", "Football"] } });
  expect("polls can be created", poll.status === 201);
  const pollState = await p2.call("/api/community");
  const createdPoll = pollState.data.polls.find((p) => p.id === poll.data.id);
  const vote = await p1.call(`/api/community/polls/${poll.data.id}/vote`, { method: "POST", body: { optionId: createdPoll.options[0].id } });
  expect("poll votes are accepted", vote.status === 200, JSON.stringify(vote.data));
  const duplicateVote = await p1.call(`/api/community/polls/${poll.data.id}/vote`, { method: "POST", body: { optionId: createdPoll.options[1].id } });
  expect("one vote per user is enforced", duplicateVote.status === 409, JSON.stringify(duplicateVote.data));
  const close = await p2.call(`/api/community/polls/${poll.data.id}/close`, { method: "POST" });
  expect("poll creators can close polls", close.status === 200);
  const voteClosed = await outsider.call(`/api/community/polls/${poll.data.id}/vote`, { method: "POST", body: { optionId: createdPoll.options[2].id } });
  expect("closed polls reject votes", voteClosed.status === 409, JSON.stringify(voteClosed.data));

  const communityState = await outsider.call("/api/community");
  const event = communityState.data.events[0];
  const eventJoin = await outsider.call(`/api/community/events/${event.id}/register`, { method: "POST" });
  expect("event registration works", eventJoin.status === 200 && eventJoin.data.joined === true, JSON.stringify(eventJoin.data));

  const configured = await host.call("/api/rooms", {
    method: "POST",
    body: { competition: "IPL 2027", auctionMode: "Practice Auction", team: "kolkata", visibility: "Private", bidTimer: 5, purse: 60, squadLimit: 6, minIncrement: 0.5 },
  });
  expect("rooms accept custom squad and increment rules", configured.status === 201, JSON.stringify(configured.data));
  const cfgCode = configured.data.code;
  await p1.call("/api/rooms/join", { method: "POST", body: { code: cfgCode, team: "rajasthan" } });
  await host.call(`/api/rooms/${cfgCode}/start`, { method: "POST" });
  const cfgState = await p1.call(`/api/rooms/${cfgCode}`);
  expect("configured rules are exposed in room state", cfgState.data.room.squadLimit === 6 && cfgState.data.room.minIncrement === 0.5, JSON.stringify(cfgState.data.room));
  const baseCfg = cfgState.data.auction.nextMin;
  await p1.call(`/api/rooms/${cfgCode}/bid`, { method: "POST", body: { amount: baseCfg } });
  const cfgBid2 = await host.call(`/api/rooms/${cfgCode}/bid`, { method: "POST", body: { amount: baseCfg + 0.5 } });
  expect("custom increment is enforced server-side", cfgBid2.status === 200, JSON.stringify(cfgBid2.data));
  const staleIncrement = await p1.call(`/api/rooms/${cfgCode}/bid`, { method: "POST", body: { amount: baseCfg + 0.75 } });
  expect("bids below the custom increment are rejected", staleIncrement.status === 422, JSON.stringify(staleIncrement.data));

  await host.call("/api/auth/logout", { method: "POST" });
  expect("logout invalidates the session", (await host.call("/api/me")).status === 401);
  const relogin = await host.call("/api/auth/login", { method: "POST", body: { username: `host_${suffix}`, password: "auction123" } });
  expect("login after logout works", relogin.status === 200);

  watcher.ws.close();
  hostSocket.ws.close();
}

main()
  .catch((e) => {
    fail("test run", e.message);
  })
  .finally(() => {
    console.log(`\n${passed} passed · ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
