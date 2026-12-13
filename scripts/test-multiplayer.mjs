// BIDVERSE multiplayer test: two independent authenticated sessions over WebSocket + HTTP.
// Usage: node scripts/test-multiplayer.mjs  (server must be running on BASE)
import WebSocket from "ws";

const BASE = process.env.BASE_URL || "http://127.0.0.1:3000";
let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log("ok  ", name);
  } else {
    failed += 1;
    console.log("FAIL", name, detail === undefined ? "" : JSON.stringify(detail).slice(0, 400));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function client() {
  let cookie = "";
  return {
    get cookie() {
      return cookie;
    },
    async call(path, { method = "GET", body } = {}) {
      const headers = {};
      if (method !== "GET") headers["content-type"] = "application/json";
      if (cookie) headers.cookie = cookie;
      const res = await fetch(BASE + path, { method, headers, body: method !== "GET" ? JSON.stringify(body || {}) : undefined });
      const setCookie = res.headers.getSetCookie?.() || [];
      if (setCookie.length) cookie = setCookie.map((c) => c.split(";")[0]).join("; ");
      return { status: res.status, data: await res.json().catch(() => null) };
    },
  };
}

function connectWs(cli) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(BASE.replace("http", "ws") + "/ws", { headers: { cookie: cli.cookie } });
    const messages = [];
    ws.on("message", (raw) => {
      try {
        messages.push(JSON.parse(String(raw)));
      } catch {
        /* ignore */
      }
    });
    ws.on("open", () => resolve({ ws, messages }));
    ws.on("error", reject);
  });
}
const roomStates = (messages) => messages.filter((m) => m.type === "room").map((m) => m.state);

// Resolves as soon as a matching frame arrives; the timeout is only a safety net.
function waitForMessage(messages, predicate, ms = 4000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      const found = messages.find(predicate);
      if (found) return resolve(found);
      if (Date.now() - started > ms) return resolve(null);
      return setTimeout(tick, 25);
    };
    tick();
  });
}

const suffix = Math.random().toString(36).slice(2, 7);
const host = client();
const guest = client();
const spectator = client();

const regHost = await host.call("/api/auth/register", { method: "POST", body: { username: "mp_host_" + suffix, displayName: "MP Host", password: "auction123" } });
check("host registers a real account", regHost.status === 201);
const regGuest = await guest.call("/api/auth/register", { method: "POST", body: { username: "mp_guest_" + suffix, displayName: "MP Guest", password: "auction123" } });
check("second user registers a real account", regGuest.status === 201);
await spectator.call("/api/auth/register", { method: "POST", body: { username: "mp_spec_" + suffix, displayName: "MP Spectator", password: "auction123" } });

const created = await host.call("/api/rooms", {
  method: "POST",
  body: { competition: "IPL 2027", auctionMode: "Practice Auction", team: "mumbai", visibility: "Private", bidTimer: 5, purse: 80, squadLimit: 6, minIncrement: 0.5 },
});
check("host creates a private practice room", created.status === 201, created.data);
const code = created.data.code;

const join = await guest.call("/api/rooms/join", { method: "POST", body: { code, team: "chennai" } });
check("guest joins with the invite code", join.status === 200 || join.status === 201, join.data);
const spectatorJoin = await spectator.call("/api/rooms/join", { method: "POST", body: { code, team: "kolkata" } });
check("third participant joins", spectatorJoin.status === 200 || spectatorJoin.status === 201, spectatorJoin.data);

const hostWs = await connectWs(host);
const guestWs = await connectWs(guest);
hostWs.ws.send(JSON.stringify({ type: "subscribe", code }));
guestWs.ws.send(JSON.stringify({ type: "subscribe", code }));
await sleep(600);
check("host receives an authenticated room snapshot over WebSocket", roomStates(hostWs.messages).length > 0);
const initial = roomStates(hostWs.messages).at(-1);
check("room state lists both managers", initial && initial.members.length === 3);

const earlyStart = await guest.call(`/api/rooms/${code}/start`, { method: "POST", body: {} });
check("non-host cannot start the auction", earlyStart.status === 403, earlyStart.data);

const started = await host.call(`/api/rooms/${code}/start`, { method: "POST", body: {} });
check("host starts the auction", started.status === 200, started.data);
await sleep(900);
const live = roomStates(guestWs.messages).at(-1);
check("guest is pushed the live auction over WebSocket", live && live.room.status === "live" && live.auction.phase === "bidding", live && live.auction);

const before = roomStates(hostWs.messages).length;
const first = await host.call(`/api/rooms/${code}/bid`, { method: "POST", body: { amount: live.auction.nextMin } });
check("host places the opening bid", first.status === 200, first.data);
await sleep(500);
const selfBid = await host.call(`/api/rooms/${code}/bid`, { method: "POST", body: { amount: live.auction.nextMin + 0.5 } });
check("the same manager cannot outbid themselves", selfBid.status === 409, selfBid.data);
const lowBid = await guest.call(`/api/rooms/${code}/bid`, { method: "POST", body: { amount: live.auction.nextMin } });
check("a bid below the next minimum is rejected", lowBid.status === 422, lowBid.data);
const guestBid = await guest.call(`/api/rooms/${code}/bid`, { method: "POST", body: { amount: live.auction.nextMin + 0.5 } });
check("guest outbids over HTTP", guestBid.status === 200, guestBid.data);
await sleep(800);
const afterBid = roomStates(hostWs.messages).at(-1);
check("host sees the guest's bid live without polling", afterBid && afterBid.auction.bidderName === "MP Guest", afterBid && afterBid.auction);
check("the bid extended the server timer", afterBid && afterBid.auction.endsAt && new Date(afterBid.auction.endsAt).getTime() > Date.now());

const guestChat = await guest.call(`/api/rooms/${code}/chat`, { method: "POST", body: { body: "Good luck, host!" } });
check("guest sends chat", guestChat.status === 201, guestChat.data);
await sleep(600);
const chatState = roomStates(hostWs.messages).at(-1);
check("chat arrives on the host socket", chatState && chatState.chat.some((m) => m.body === "Good luck, host!"));

// wait out the 5s lot timer
await sleep(6000);
const settled = await host.call(`/api/rooms/${code}`);
const sold = settled.data.decided.find((d) => d.id === live.auction.lotId);
check("lot is sold exactly once to the highest bidder", sold && sold.status === "sold" && sold.buyer === "MP Guest", sold);
check("only one lot was decided (no duplicate sale)", settled.data.decided.length === 1, settled.data.decided);
const guestState = await guest.call(`/api/rooms/${code}`);
const guestMe = guestState.data.members.find((m) => m.name === "MP Guest");
check("winner purse and squad update from the server", guestMe && guestMe.squad === 1 && guestMe.remaining < 80, guestMe);

// reconnection: drop the guest socket, reconnect, and resubscribe
guestWs.ws.close();
await sleep(400);
const reconnected = await connectWs(guest);
reconnected.ws.send(JSON.stringify({ type: "subscribe", code }));
await sleep(700);
const reState = roomStates(reconnected.messages).at(-1);
check("a disconnected client can reconnect and resubscribe", reState && reState.room.code === code && reState.members.length === 3);
check("reconnected client receives the settled lot state", reState && reState.decided.some((d) => d.status === "sold"), reState && reState.decided);

/* ---------------- subscription protocol, heartbeat, isolation and unsubscribe ---------------- */
const protocol = await connectWs(guest);
protocol.ws.send(JSON.stringify({ type: "subscribe", code }));
const ack = await waitForMessage(protocol.messages, (m) => m.type === "subscribed" && m.code === code, 4000);
check("a subscription is confirmed explicitly", Boolean(ack), protocol.messages.map((m) => m.type));
// Wait for the snapshot too: the ack is sent first, but asserting its position
// before the snapshot has arrived made this test depend on network timing.
const firstSnapshot = await waitForMessage(protocol.messages, (m) => m.type === "room", 4000);
check(
  "the confirmation arrives before the first room snapshot",
  Boolean(firstSnapshot) &&
    protocol.messages.findIndex((m) => m.type === "subscribed") > -1 &&
    protocol.messages.findIndex((m) => m.type === "subscribed") < protocol.messages.findIndex((m) => m.type === "room")
);

protocol.ws.send(JSON.stringify({ type: "ping" }));
const pong = await waitForMessage(protocol.messages, (m) => m.type === "pong", 2000);
check("the application heartbeat is answered with pong", Boolean(pong) && typeof pong.t === "number");

const pauseBase = reconnected.messages.length;
await host.call(`/api/rooms/${code}/pause`, { method: "POST", body: {} });
const pausedPush = await waitForMessage(reconnected.messages.slice(pauseBase), (m) => m.type === "room" && m.state.room.status === "paused", 3000);
check("a host pause is pushed to the other manager", Boolean(pausedPush));
const resumeBase = reconnected.messages.length;
await host.call(`/api/rooms/${code}/resume`, { method: "POST", body: {} });
const resumedPush = await waitForMessage(reconnected.messages.slice(resumeBase), (m) => m.type === "room" && m.state.room.status === "live", 3000);
check("a host resume is pushed to the other manager", Boolean(resumedPush));

const outsider = client();
await outsider.call("/api/auth/register", { method: "POST", body: { username: "mp_out_" + suffix, displayName: "MP Outsider", password: "auction123" } });
const outsiderWs = await connectWs(outsider);
outsiderWs.ws.send(JSON.stringify({ type: "subscribe", code }));
const denied = await waitForMessage(outsiderWs.messages, (m) => m.type === "error", 3000);
check("a non-member subscription is refused with an error", Boolean(denied) && /join this room/i.test(denied.message), denied);
outsiderWs.ws.close();

const other = await host.call("/api/rooms", {
  method: "POST",
  body: { competition: "IPL 2027", auctionMode: "Practice Auction", team: "rajasthan", visibility: "Private", bidTimer: 5, purse: 80 },
});
const isolatedBase = protocol.messages.length;
await host.call(`/api/rooms/${other.data.code}/chat`, { method: "POST", body: { body: "other room only" } });
await sleep(700);
check("another room's chat never reaches this subscription", protocol.messages.length === isolatedBase, protocol.messages.slice(isolatedBase));

protocol.ws.send(JSON.stringify({ type: "unsubscribe" }));
const unsubscribed = await waitForMessage(protocol.messages, (m) => m.type === "unsubscribed", 2000);
check("unsubscribe is acknowledged", Boolean(unsubscribed));
const quietBase = protocol.messages.length;
await host.call(`/api/rooms/${code}/chat`, { method: "POST", body: { body: "after unsubscribe" } });
const delivered = await waitForMessage(hostWs.messages, (m) => m.type === "room" && m.state.chat.some((c) => c.body === "after unsubscribe"), 3000);
check("the still-subscribed manager receives the chat", Boolean(delivered));
await sleep(700);
check("the unsubscribed socket receives nothing further", protocol.messages.length === quietBase, protocol.messages.slice(quietBase));
protocol.ws.close();

// separate no-bid room: the first lot must be resolved as unsold by the server tick
const unsoldRoom = await host.call("/api/rooms", {
  method: "POST",
  body: { competition: "IPL 2027", auctionMode: "Practice Auction", team: "rajasthan", visibility: "Private", bidTimer: 5, purse: 80 },
});
await host.call(`/api/rooms/${unsoldRoom.data.code}/start`, { method: "POST", body: {} });
let unsoldLot = null;
for (let i = 0; i < 20; i += 1) {
  const polled = await host.call(`/api/rooms/${unsoldRoom.data.code}`);
  unsoldLot = polled.data.decided[0] || null;
  if (unsoldLot) break;
  await sleep(800);
}
check("unbid lot is marked unsold by the server", unsoldLot && unsoldLot.status === "unsold", unsoldLot);

reconnected.ws.close();
hostWs.ws.close();
console.log(`\n${passed} passed · ${failed} failed`);
process.exit(failed ? 1 : 0);
