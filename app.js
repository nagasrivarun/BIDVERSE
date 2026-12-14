"use strict";

const app = document.getElementById("app");
const API_BASE = (document.querySelector('meta[name="bidverse-api"]')?.getAttribute("content") || "").replace(/\/+$/, "");
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n) => "₹ " + Number(n || 0).toFixed(2) + " Cr";
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const mediaUrl = (p) => (p ? esc(/^https?:/.test(p) ? p : API_BASE + p) : "");
const avatarHtml = (user, cls = "avatar") =>
  user && user.avatar_path
    ? `<span class="${cls}"><img src="${mediaUrl(user.avatar_path)}" alt=""></span>`
    : `<span class="${cls}">${esc(((user && user.display_name) || "?")[0])}</span>`;
function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Could not read that file"));
    reader.readAsDataURL(file);
  });
}
const sportLabels = { cricket: "Cricket", kabaddi: "Kabaddi", football: "Football" };
const roleOptions = { Cricket: ["All Roles", "BAT", "BOWL", "AR", "WK"], Kabaddi: ["All Roles", "RAIDER", "DEFENDER", "ALL-ROUNDER"], Football: ["All Roles", "GK", "DEF", "MID", "FWD"] };
const sportIcons = { Cricket: "🏏", Kabaddi: "🤼", Football: "⚽" };
// Only modes with real, distinct behaviour are offered. "Legends Upgrade" and
// "Challenge Auction" had no separate rule set in the engine, so they were
// removed from the picker rather than advertised as playable (see docs/limitations.md).
const modeList = ["Mini Auction 2027", "Mega Auction", "Custom Auction", "Practice Auction"];
// Fictional competitions carry an unmistakable label wherever they appear.
const demoTag = (on) => (on ? `<span class="tag demo-tag">DEMO</span>` : "");
const demoNote = (on, text) => (on ? `<p class="muted small-note">${demoTag(true)} ${esc(text)}</p>` : "");

const S = {
  user: null,
  page: "auth",
  authTab: "login",
  leagues: [],
  leaguesQuery: "",
  sportTab: "Cricket",
  leagueFilter: "All Leagues",
  myTeams: [],
  myTeamIdx: 0,
  teamTab: "Squad",
  squadCode: null,
  analytics: null,
  board: null,
  boardSport: "All",
  analyticsCode: null,
  community: null,
  communityTab: "Feed",
  leagueName: null,
  players: { rows: [], page: 1, pages: 1, total: 0, role: "All Roles", nation: "All Nations", price: "Any Price", sort: "Highest Value", selected: null },
  setup: { name: "", competition: "IPL 2027", sport: "cricket", team: null, teams: [], teamsLeague: "", auctionMode: "Mini Auction 2027", visibility: "Public", bidTimer: 10, purse: 120, squadLimit: 25, minIncrement: 0.25, code: "", teamsPreview: null, preview: null, roomPassword: "", password: "" },
  roomTarget: null,
  roomCode: null,
  wantRoom: null,
  room: null,
  roomTeams: [],
  roomTab: "Players",
  roomShellCode: null,
  roomRegionHtml: {},
  roomSeq: 0,
  clock: null,
  poll: null,
  ws: null,
  wsRetry: null,
  wsReady: false,
  wsSubscribed: false,
  wsSynced: false,
  wsRoom: null,
  wsHeartbeat: null,
  wsAttempts: 0,
  realtimeState: "offline",
  lastPongAt: 0,
  lastPushAt: 0,
  lastSyncAt: 0,
  lastSocketAt: 0,
  // Server-side room version from the last applied snapshot. Used to detect a
  // missed notification (a jump) or a stale snapshot (a lower version).
  roomRev: null,
  // The host action that is in flight (start, pause, resume or next), as
  // { name, code }. A second click is ignored while it is set.
  roomAction: null,
  resyncAt: 0,
  realtimeResyncs: 0,
  joinCodeParam: null,
  providers: null,
  resetToken: null,
  devLink: null,
  aiText: null,
  aiBusy: false,
  ai: {
    mode: "general",
    roomCode: "",
    playerIds: [],
    question: "",
    result: null,
    status: null,
    players: null,
    error: null,
    busy: false,
  },
  avatarBusy: false,
};

function toast(message) {
  const t = $("toast");
  if (!t) return;
  t.textContent = message;
  t.classList.add("show");
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => t.classList.remove("show"), 3200);
}
function loading(text) {
  return `<div class="panel page-loading"><span class="spinner" aria-hidden="true"></span><p class="muted">${esc(text)}</p></div>`;
}
function errorPanel(err) {
  return `<div class="panel empty-panel"><b>Could not load this screen</b><p class="muted">${esc(err && err.message ? err.message : "Unexpected error")}</p><button class="btn" onclick="render()">Retry</button></div>`;
}
function emptyPanel(title, copy, action) {
  return `<div class="panel empty-panel"><b>${esc(title)}</b><p class="muted">${esc(copy)}</p>${action || ""}</div>`;
}

async function request(path, { method = "GET", body } = {}) {
  const res = await fetch(API_BASE + path, {
    method,
    credentials: "same-origin",
    headers: method === "GET" ? undefined : { "content-type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(body || {}),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* empty response */
  }
  if (!res.ok) {
    const err = new Error(data.error || "Request failed");
    err.status = res.status;
    throw err;
  }
  return data;
}

function syncShell() {
  document.querySelectorAll(".nav-item").forEach((n) => n.classList.toggle("active", n.dataset.page === S.page));
  const back = $("backBtn");
  if (back) back.style.display = S.user && S.page !== "home" && S.page !== "auth" ? "grid" : "none";
  const su = $("sideUser");
  if (!su) return;
  su.innerHTML = S.user
    ? `<div class="su-row">${avatarHtml(S.user)}<div><b>${esc(S.user.display_name)}</b><small>@${esc(S.user.username)}</small></div></div><button class="btn small secondary wide" onclick="go('profile')">Account</button>`
    : `<p class="muted" style="font-size:10px;margin:0 0 6px">Sign in to join auctions</p><button class="btn small wide" onclick="renderAuth('login')">Sign in</button>`;
}

function clearRoomRuntime() {
  clearInterval(S.clock);
  S.clock = null;
  // Also stops fallback polling, the heartbeat, the reconnect timer and the socket,
  // so navigating away, switching rooms or signing out leaves nothing running.
  closeWS();
  S.room = null;
  S.roomCode = null;
  S.wantRoom = null;
  S.lastAnnounce = null;
  S.roomShellCode = null;
  S.roomRegionHtml = {};
  S.roomSeq = 0;
  S.lastPongAt = 0;
  S.lastSyncAt = 0;
  S.lastSocketAt = 0;
  S.roomRev = null;
  S.roomAction = null;
  S.resyncAt = 0;
  S.realtimeResyncs = 0;
  S.realtimeState = "offline";
}

async function go(page, opts = {}) {
  if (!S.user && page !== "auth") {
    S.authTab = "login";
    S.page = "auth";
    return renderAuth("login");
  }
  clearRoomRuntime();
  S.page = page;
  if (opts.code) S.roomTarget = String(opts.code).toUpperCase();
  const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  window.scrollTo({ top: 0, behavior: reduceMotion ? "auto" : "smooth" });
  await render();
}

function goBack() {
  const parent = { room: "auctions", squad: "myteams", setup: "home", mode: "setup", profile: "home", auctions: "home", myteams: "home", leagues: "home", players: "home", analytics: "home", ai: "home", leaderboard: "home" };
  go(parent[S.page] || "home");
}

async function render() {
  syncShell();
  if (!S.user) return renderAuth(S.authTab || "login");
  const routes = {
    home: renderHome,
    auctions: renderAuctions,
    myteams: renderMyTeams,
    squad: renderSquad,
    leagues: renderLeagues,
    players: renderPlayers,
    analytics: renderAnalytics,
    ai: renderAI,
    leaderboard: renderLeaderboard,
    community: renderCommunity,
    league: () => renderLeague(S.leagueName),
    setup: renderSetup,
    mode: renderModePage,
    room: () => renderRoom(S.roomTarget),
    profile: renderProfile,
  };
  const fn = routes[S.page] || renderHome;
  try {
    await fn();
  } catch (e) {
    if (e.status === 401) {
      S.user = null;
      return renderAuth("login");
    }
    app.innerHTML = errorPanel(e);
  }
}

function pageHero(icon, title, sub, image) {
  return `<section class="page-hero" style="background-image:url(images/${image || "hero.jpg"})"><div class="ph-copy"><span class="ph-icon" aria-hidden="true">${icon}</span><div><h1>${esc(title)}</h1><p>${esc(sub)}</p></div></div></section>`;
}
function sportTabs() {
  return `<div class="sport-tabs">${Object.keys(sportIcons).map((s) => `<button class="sport-tab ${S.sportTab === s ? "active" : ""}" onclick="S.sportTab='${s}';render()"><span aria-hidden="true">${sportIcons[s]}</span>${s}</button>`).join("")}</div>`;
}
const sportOfTab = () => S.sportTab.toLowerCase();
const sportForLeague = (name) => (S.leagues.find((l) => l.name === name) || {}).sport || "cricket";

/* ---------------- authentication ---------------- */
function renderAuth(tab) {
  S.page = "auth";
  S.authTab = tab || "login";
  const mode = S.authTab;
  const login = mode === "login";
  const google = Boolean(S.providers && S.providers.google);
  let form = "";
  if (mode === "forgot") {
    form = `<form id="forgotForm" onsubmit="requestPasswordReset(event)" novalidate>
      <p class="muted small-note">Enter the email on your account and we will send a reset link.</p>
      <div class="field"><label for="forgotEmail">Email</label><input id="forgotEmail" type="email" autocomplete="email" required placeholder="you@example.com"></div>
      <p class="form-error" id="authError" role="alert"></p>
      <button class="btn wide" id="authSubmit">Send reset link</button>
    </form>
    ${S.devLink ? `<div class="panel" style="margin-top:12px"><b>Email delivery is not configured</b><p class="muted small-note">In development the reset link is shown here instead of being emailed.</p><a class="link" href="${esc(S.devLink)}">Open the reset link</a></div>` : ""}
    <button class="btn secondary wide" style="margin-top:10px" onclick="renderAuth('login')">‹ Back to sign in</button>`;
  } else if (mode === "reset") {
    form = `<form id="resetForm" onsubmit="submitPasswordReset(event)" novalidate>
      <p class="muted small-note">Choose a new password. Every existing session will be signed out.</p>
      <div class="field"><label for="resetPassword">New password</label><input id="resetPassword" type="password" autocomplete="new-password" minlength="8" required placeholder="At least 8 characters"></div>
      <div class="field"><label for="resetConfirm">Confirm new password</label><input id="resetConfirm" type="password" minlength="8" required></div>
      <p class="form-error" id="authError" role="alert"></p>
      <button class="btn wide" id="authSubmit">Set new password</button>
    </form>`;
  } else {
    form = `<form id="authForm" onsubmit="submitAuth(event,'${S.authTab}')" novalidate>
      <div class="field"><label for="authUsername">Username</label><input id="authUsername" name="username" autocomplete="username" maxlength="20" required placeholder="e.g. auction_king"></div>
      ${login ? "" : `<div class="field"><label for="authDisplay">Display name</label><input id="authDisplay" name="displayName" maxlength="24" placeholder="Name shown in rooms"></div>
      <div class="field"><label for="authEmail">Email (optional, used for verification and password reset)</label><input id="authEmail" name="email" type="email" autocomplete="email" placeholder="you@example.com"></div>`}
      <div class="field"><label for="authPassword">Password</label><input id="authPassword" name="password" type="password" autocomplete="${login ? "current-password" : "new-password"}" minlength="8" required placeholder="At least 8 characters"></div>
      ${login ? "" : `<div class="field"><label for="authConfirm">Confirm password</label><input id="authConfirm" name="confirm" type="password" minlength="8" required></div>`}
      <p class="form-error" id="authError" role="alert"></p>
      <button class="btn wide" id="authSubmit">${login ? "Sign in" : "Create account"}</button>
      ${login ? `<p class="muted small-note" style="margin-top:10px;text-align:center"><button class="link" type="button" onclick="renderAuth('forgot')">Forgot your password?</button></p>` : ""}
    </form>`;
  }
  const switchTabs =
    mode === "login" || mode === "register"
      ? `<div class="tabs auth-tabs">
      <button class="tab ${login ? "active" : ""}" onclick="renderAuth('login')">Sign in</button>
      <button class="tab ${!login ? "active" : ""}" onclick="renderAuth('register')">Register</button>
    </div>`
      : "";
  app.innerHTML = `<div class="auth-wrap">
  <div class="auth-card">
    <div class="auth-head"><span class="brand-mark">B</span><div><h1>${login ? "Sign in to BIDVERSE" : mode === "register" ? "Create your manager account" : mode === "forgot" ? "Reset your password" : "Choose a new password"}</h1><p class="muted">${login ? "Use the account you registered with." : mode === "register" ? "Your display name appears in every auction room." : "Password reset uses a single-use link."}</p></div></div>
    ${switchTabs}
    ${form}
    ${mode === "login" || mode === "register" ? `<div class="auth-divider"><span>or</span></div><button class="btn secondary wide" ${google ? `onclick="location.href='${API_BASE}/api/auth/google/start'"` : "disabled"} title="${google ? "Continue with your Google account" : "Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to enable this"}">Continue with Google${google ? "" : " (not configured)"}</button>` : ""}
    <p class="muted small-note">Passwords are hashed with scrypt and sessions are stored on the server.</p>
  </div></div>`;
}

async function submitAuth(event, mode) {
  event.preventDefault();
  const form = event.target;
  const err = $("authError");
  err.textContent = "";
  const username = form.username.value.trim().toLowerCase();
  const password = form.password.value;
  if (!/^[a-z0-9_]{3,20}$/.test(username)) return (err.textContent = "Username must be 3-20 letters, numbers or underscores.");
  if (password.length < 8) return (err.textContent = "Password must be at least 8 characters.");
  const payload = { username, password };
  if (mode === "register") {
    const displayName = form.displayName.value.trim();
    const email = (form.email?.value || "").trim();
    if (displayName.length < 2) return (err.textContent = "Enter a display name of at least 2 characters.");
    if (password !== form.confirm.value) return (err.textContent = "Passwords do not match.");
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return (err.textContent = "Enter a valid email address or leave it blank.");
    payload.displayName = displayName;
    if (email) payload.email = email;
  }
  const btn = $("authSubmit");
  btn.disabled = true;
  try {
    const data = await request(`/api/auth/${mode === "login" ? "login" : "register"}`, { method: "POST", body: payload });
    S.user = data.user;
    if (data.emailVerification && !data.emailVerification.sent) {
      S.devLink = data.emailVerification.devLink || null;
      toast(data.emailVerification.devLink ? "Account created — open the verification link shown on the account page" : "Account created. Email verification could not be sent.");
    } else if (data.emailVerification && data.emailVerification.sent) {
      toast("Account created — check your email to verify it");
    } else {
      toast(mode === "login" ? "Signed in" : "Account created");
    }
    if (S.joinCodeParam) {
      S.setup.code = S.joinCodeParam;
      S.joinCodeParam = null;
      await go("setup");
    } else {
      await go("home");
    }
  } catch (e) {
    err.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

async function requestPasswordReset(event) {
  event.preventDefault();
  const err = $("authError");
  err.textContent = "";
  const email = ($("forgotEmail").value || "").trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return (err.textContent = "Enter a valid email address.");
  const btn = $("authSubmit");
  btn.disabled = true;
  try {
    const data = await request("/api/auth/request-password-reset", { method: "POST", body: { email } });
    S.devLink = data.devLink || null;
    if (data.devLink) renderAuth("forgot");
    else toast(data.emailDelivery ? "If that email is registered, a reset link is on its way" : "No email transport is configured on this server");
  } catch (e) {
    err.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

async function submitPasswordReset(event) {
  event.preventDefault();
  const err = $("authError");
  err.textContent = "";
  const password = $("resetPassword").value;
  if (password.length < 8) return (err.textContent = "Password must be at least 8 characters.");
  if (password !== $("resetConfirm").value) return (err.textContent = "Passwords do not match.");
  const btn = $("authSubmit");
  btn.disabled = true;
  try {
    await request("/api/auth/reset-password", { method: "POST", body: { token: S.resetToken, password } });
    S.resetToken = null;
    history.replaceState({}, "", location.pathname);
    toast("Password updated — sign in with the new password");
    renderAuth("login");
  } catch (e) {
    err.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

async function resendVerification() {
  try {
    const data = await request("/api/auth/request-verification", { method: "POST", body: {} });
    if (data.alreadyVerified) return toast("Your email is already verified");
    S.devLink = data.devLink || null;
    if (data.devLink) {
      const token = decodeURIComponent(data.devLink.split("verify=")[1] || "");
      await request("/api/auth/verify-email", { method: "POST", body: { token } });
      const me = await request("/api/me");
      S.user = me.user;
      await go("profile");
      return toast("Email verified");
    }
    toast(data.sent ? `Verification email sent to ${S.user.email}` : "Could not send the verification email — no mail transport configured");
  } catch (e) {
    toast(e.message);
  }
}

async function signOut() {
  try {
    await request("/api/auth/logout", { method: "POST", body: {} });
  } catch {
    /* ignore */
  }
  S.user = null;
  S.myTeams = [];
  S.room = null;
  clearRoomRuntime();
  renderAuth("login");
  toast("Signed out");
}

/* ---------------- realtime room channel ---------------- */
/*
 * One socket per open room, and it is the primary update channel. HTTP polling is
 * only a fallback while the socket is missing, reconnecting, offline or not yet
 * confirmed. Polling stops only when the socket is open, authenticated, subscribed
 * to the *current* room and has delivered one authoritative snapshot; it restarts
 * the moment any of that stops being true.
 */
const REALTIME = {
  pollMs: 3000,
  heartbeatMs: 20000,
  staleAfterMs: 45000,
  reconnectBaseMs: 1000,
  reconnectMaxMs: 30000,
};

const REALTIME_LABELS = {
  offline: "",
  connecting: "⟳ Connecting",
  live: "● Live",
  reconnecting: "⟳ Reconnecting",
  polling: "● Polling",
};

const REALTIME_TITLES = {
  offline: "",
  connecting: "Connecting to the live room feed",
  live: "Live updates stream over WebSocket; polling is stopped",
  reconnecting: "Live feed lost — updates continue by polling while reconnecting",
  polling: "Live feed unavailable — updating by polling",
};

// Exposed as window.bidverseRealtime(). Contains no names, tokens or room data.
function realtimeDiagnostics() {
  const now = Date.now();
  return {
    state: S.realtimeState,
    polling: Boolean(S.poll),
    socket: S.ws ? S.ws.readyState : null,
    subscribedRoom: S.wsRoom,
    attempts: S.wsAttempts,
    lastHeartbeatAgoMs: S.lastPongAt ? now - S.lastPongAt : null,
    lastSnapshotAgoMs: S.lastSyncAt ? now - S.lastSyncAt : null,
    lastSocketMessageAgoMs: S.lastSocketAt ? now - S.lastSocketAt : null,
    roomSeq: S.roomSeq,
    roomRev: S.roomRev,
    resyncs: S.realtimeResyncs || 0,
  };
}

function wsUrl() {
  if (API_BASE) return API_BASE.replace(/^http/, "ws") + "/ws";
  if (typeof location === "undefined") return "/ws";
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
}

function paintRealtimePill() {
  const el = $("roomConn");
  if (!el) return;
  const label = REALTIME_LABELS[S.realtimeState] || "";
  el.dataset.state = S.realtimeState;
  el.textContent = label;
  el.title = REALTIME_TITLES[S.realtimeState] || "";
  el.hidden = !label;
}

function setRealtimeState(next) {
  if (S.realtimeState === next) return;
  const previous = S.realtimeState;
  S.realtimeState = next;
  paintRealtimePill();
  if (next === "polling" && previous === "live") toast("Live feed lost — updating by polling until it reconnects");
  else if (next === "live" && (previous === "polling" || previous === "reconnecting" || previous === "connecting")) toast("Live updates restored");
}

/*
 * A socket only counts as live when all of this is true. Anything less keeps or
 * starts fallback polling, so a socket that merely exists can never suppress it.
 */
// A push this fresh already carries the state an action verification would ask for.
function recentlyPushed(ms = 2500) {
  return Boolean(S.lastPushAt) && Date.now() - S.lastPushAt < ms;
}

function socketLive() {
  return Boolean(S.ws && S.ws.readyState === 1 && S.wsSubscribed && S.wsSynced && S.page === "room" && S.roomCode && S.wsRoom === S.roomCode);
}

function startPolling() {
  if (S.poll || S.page !== "room" || !S.roomCode || socketLive()) return;
  S.poll = setInterval(() => refreshRoom(true), REALTIME.pollMs);
  if (S.realtimeState !== "live") setRealtimeState("polling");
}

function stopPolling() {
  if (S.poll) clearInterval(S.poll);
  S.poll = null;
}

function noteSocketMessage() {
  const now = Date.now();
  S.lastSocketAt = now;
  S.lastPongAt = now;
}

function markSocketLive() {
  if (!socketLive()) return;
  if (S.poll) stopPolling();
  setRealtimeState("live");
}

// One authoritative snapshot after (re)subscribing, applied through the same
// targeted renderer. Polling is stopped only once that snapshot landed.
async function resyncRoom() {
  if (S.page !== "room" || !S.roomCode) return false;
  let applied = false;
  try {
    applied = await refreshRoom(true);
  } catch {
    applied = false;
  }
  if (!applied) return false;
  S.wsSynced = true;
  markSocketLive();
  return true;
}

/*
 * One authoritative HTTP snapshot after a detected gap or when the server
 * reports a version we do not hold. Bounded to one request per five seconds so
 * a burst of out-of-order notifications can never turn into polling.
 */
function requestResync() {
  if (S.page !== "room" || !S.roomCode) return false;
  const now = Date.now();
  if (S.resyncAt && now - S.resyncAt < 5000) return false;
  S.resyncAt = now;
  S.realtimeResyncs = (S.realtimeResyncs || 0) + 1;
  resyncRoom();
  return true;
}

/*
 * Applies the server's room version. "gap" means at least one notification was
 * missed (or arrived out of order) and the caller fetches one snapshot; "stale"
 * means an older snapshot arrived late and must not overwrite the panel.
 */
function noteRoomVersion(rev) {
  const value = Number(rev);
  if (!Number.isFinite(value)) return "unknown";
  const previous = S.roomRev;
  if (previous != null && value < previous) return "stale";
  S.roomRev = value;
  return previous != null && value > previous + 1 ? "gap" : "ok";
}

// Single reconnect timer. Repeated close/error events for the same socket cannot
// create a second one because an existing timer short-circuits the schedule.
function socketDown() {
  S.wsSubscribed = false;
  S.wsSynced = false;
  S.wsRoom = null;
  if (!S.roomCode || S.page !== "room") {
    setRealtimeState("offline");
    return;
  }
  startPolling();
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    // Offline: do not burn attempts on a socket that cannot open. The online
    // listener starts a fresh connection immediately.
    clearTimeout(S.wsRetry);
    S.wsRetry = null;
    setRealtimeState("polling");
    return;
  }
  if (S.wsRetry) return;
  scheduleReconnect();
}

function scheduleReconnect() {
  if (!S.roomCode || S.page !== "room" || !S.user) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    setRealtimeState("polling");
    return;
  }
  const base = Math.min(REALTIME.reconnectMaxMs, REALTIME.reconnectBaseMs * Math.pow(2, Math.min(S.wsAttempts, 5)));
  const delay = Math.round(base * (0.75 + Math.random() * 0.5)); // jitter avoids a reconnect stampede
  S.wsAttempts += 1;
  setRealtimeState("reconnecting");
  S.wsRetry = setTimeout(() => {
    S.wsRetry = null;
    connectWS();
  }, delay);
}

function sendSubscribe() {
  if (!S.ws || S.ws.readyState !== 1 || !S.roomCode) return;
  S.wantRoom = S.roomCode;
  try {
    S.ws.send(JSON.stringify({ type: "subscribe", code: S.roomCode }));
  } catch {
    forceReconnect();
  }
}

function subscribeRoom(code) {
  S.wantRoom = code;
  if (!S.ws || S.ws.readyState !== 1) return;
  try {
    S.ws.send(JSON.stringify({ type: "subscribe", code }));
  } catch {
    socketDown();
  }
}

function connectWS() {
  if (!S.user || !S.roomCode || S.page !== "room") return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    startPolling();
    setRealtimeState("polling");
    return;
  }
  if (S.ws) {
    if (S.ws.readyState === 0) return;
    if (S.ws.readyState === 1) {
      if (!S.wsSubscribed) sendSubscribe();
      return;
    }
  }
  clearTimeout(S.wsRetry);
  S.wsRetry = null;
  let ws = null;
  try {
    ws = new WebSocket(wsUrl());
  } catch {
    socketDown();
    return;
  }
  S.ws = ws;
  S.wsReady = false;
  S.wsSubscribed = false;
  S.wsSynced = false;
  S.wsRoom = null;
  setRealtimeState(S.wsAttempts ? "reconnecting" : "connecting");
  ws.onopen = () => {
    if (S.ws !== ws) return;
    S.wsReady = true;
    noteSocketMessage();
    sendSubscribe();
    clearInterval(S.wsHeartbeat);
    S.wsHeartbeat = setInterval(heartbeatTick, REALTIME.heartbeatMs);
  };
  ws.onmessage = (event) => handleSocketMessage(event);
  ws.onclose = () => {
    if (S.ws !== ws) return;
    S.ws = null;
    S.wsReady = false;
    S.wsSubscribed = false;
    S.wsSynced = false;
    S.wsRoom = null;
    clearInterval(S.wsHeartbeat);
    S.wsHeartbeat = null;
    if (!S.roomCode || S.page !== "room") {
      setRealtimeState("offline");
      return;
    }
    socketDown();
  };
  ws.onerror = () => {
    if (S.ws !== ws) return;
    // onclose follows, but start the fallback immediately so a slow close cannot
    // leave the room without updates.
    if (!S.wsSubscribed) socketDown();
  };
}

function forceReconnect() {
  const ws = S.ws;
  S.ws = null;
  S.wsReady = false;
  S.wsSubscribed = false;
  S.wsSynced = false;
  S.wsRoom = null;
  clearInterval(S.wsHeartbeat);
  S.wsHeartbeat = null;
  if (ws) {
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }
  socketDown();
}

function closeWS() {
  const ws = S.ws;
  S.ws = null;
  S.wsReady = false;
  S.wsSubscribed = false;
  S.wsSynced = false;
  S.wsRoom = null;
  S.wsAttempts = 0;
  clearTimeout(S.wsRetry);
  S.wsRetry = null;
  clearInterval(S.wsHeartbeat);
  S.wsHeartbeat = null;
  stopPolling();
  if (ws) {
    try {
      ws.close(1000, "leaving room");
    } catch {
      /* already closed */
    }
  }
  setRealtimeState("offline");
}

// An application heartbeat. It only proves the connection is still answering; it
// never carries auction input, and the payload holds no session data.
function heartbeatTick() {
  if (!S.ws || S.ws.readyState !== 1) return;
  const now = Date.now();
  if (S.wsSubscribed && (!S.lastPongAt || now - S.lastPongAt > REALTIME.staleAfterMs)) {
    forceReconnect();
    return;
  }
  try {
    S.ws.send(JSON.stringify({ type: "ping", t: now }));
  } catch {
    forceReconnect();
  }
}

function onRoomAccessLost() {
  if (S.page !== "room") return;
  const code = S.roomCode;
  toast("You no longer have access to this room");
  S.setup.code = code || S.setup.code;
  S.setup.name = S.user ? S.user.display_name : "";
  S.setup.team = null;
  go("setup");
}

function handleSocketMessage(event) {
  let msg;
  try {
    msg = JSON.parse(event.data);
  } catch {
    return "ignored";
  }
  if (!msg || typeof msg.type !== "string") return "ignored";
  noteSocketMessage();
  if (msg.type === "pong") {
    // The server reports the version it holds. A mismatch means this client
    // missed a notification, so it fetches one authoritative snapshot.
    if (S.wsSubscribed && typeof msg.rev === "number" && S.roomRev != null && msg.rev !== S.roomRev) requestResync();
    markSocketLive();
    return "pong";
  }
  if (msg.type === "subscribed") {
    if (!S.roomCode || S.page !== "room" || msg.code !== S.roomCode) {
      // A confirmation for a room we already left must not stop polling.
      if (S.roomCode) sendSubscribe();
      return "ignored";
    }
    S.wsSubscribed = true;
    S.wsRoom = msg.code;
    S.wsAttempts = 0; // a confirmed subscription resets the backoff
    resyncRoom();
    return "subscribed";
  }
  if (msg.type === "revoked") {
    onRoomAccessLost();
    return "revoked";
  }
  if (msg.type === "error") {
    if (/join this room|access/i.test(msg.message || "")) onRoomAccessLost();
    return "error";
  }
  if (msg.type === "room") {
    if (!S.wsSubscribed || S.page !== "room" || !S.roomCode) return "ignored";
    if (!msg.state || !msg.state.room) return "ignored";
    if (msg.state.room.code !== S.roomCode) return "ignored";
    const version = noteRoomVersion(msg.rev != null ? msg.rev : msg.state.rev);
    if (version === "stale") return "ignored";
    if (version === "gap") requestResync();
    // A socket push is newer than any HTTP response already in flight.
    S.roomSeq = (S.roomSeq || 0) + 1;
    S.room = msg.state;
    S.wsSynced = true;
    S.lastPushAt = Date.now();
    S.lastSyncAt = S.lastPushAt;
    renderRoomState();
    markSocketLive();
    return "room";
  }
  return "ignored";
}

function enterRoomChannel(code) {
  S.roomCode = code;
  S.wantRoom = code;
  S.wsSynced = false;
  S.wsAttempts = 0;
  // A new room has its own version line; keep the previous one from being
  // compared against the new room's pushes.
  S.roomRev = null;
  S.resyncAt = 0;
  startPolling(); // fallback until the socket is confirmed and synced
  connectWS();
}

function installRealtimeListeners() {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  window.addEventListener("offline", () => {
    if (!S.roomCode || S.page !== "room") return;
    forceReconnect();
    startPolling();
    setRealtimeState("polling");
  });
  window.addEventListener("online", () => {
    if (!S.roomCode || S.page !== "room" || !S.user) return;
    S.wsAttempts = 0;
    clearTimeout(S.wsRetry);
    S.wsRetry = null;
    connectWS();
    startPolling();
  });
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  document.addEventListener("visibilitychange", () => {
    if (typeof document.visibilityState === "string" && document.visibilityState !== "visible") return;
    if (!S.roomCode || S.page !== "room" || !S.user) return;
    const stale = S.wsSubscribed && Date.now() - (S.lastPongAt || 0) > REALTIME.staleAfterMs;
    if (!S.ws || S.ws.readyState > 1 || stale) {
      if (S.ws) forceReconnect();
      else {
        S.wsAttempts = 0;
        connectWS();
      }
      startPolling();
    }
  });
}

/* ---------------- home ---------------- */
async function renderHome() {
  app.innerHTML = loading("Loading the arena...");
  const [home, board] = await Promise.all([request("/api/home"), request("/api/leaderboard")]);
  const rooms = home.rooms || [];
  app.innerHTML = `<div class="dash">
  <div class="dash-main">
    <section class="hero-card" style="background-image:url(images/hero.jpg)">
      <div class="hero-copy"><span class="eyebrow">PLAY · BID · BUILD</span><h1>The Ultimate<br><span>Sports Auction</span> Arena</h1>
      <p>Welcome back, ${esc(S.user.display_name)}. Create a room, bid against friends and build your squad.</p>
      <div class="hero-actions"><button class="btn" onclick="go('setup')">⚡ Start Auction</button><button class="btn ghost" onclick="go('leagues')">▶ &nbsp;Explore Leagues</button></div></div>
    </section>
    <section class="sport-grid">
      ${[["Cricket", "IPL · International · Domestic", "cricket.jpg", "auctions"], ["Kabaddi", "PKL · National · State", "kabaddi.jpg", "auctions"], ["Football", "Premier League · La Liga · UCL", "football.jpg", "auctions"]].map(([name, sub, img, page]) => `<button class="sport-card" onclick="${name === "Cricket" ? "" : `S.sportTab='${name}';`}go('${page}')" style="background-image:url(images/${img})"><span class="sport-name">${name}</span><span class="sport-sub">${sub}</span><span class="chev" aria-hidden="true">›</span></button>`).join("")}
    </section>
    <div class="sec-head"><h2>🏆 Leagues</h2><button class="link" onclick="go('leagues')">View All →</button></div>
    <section class="league-tiles">${home.leagues.map((l) => `<button class="league-tile" onclick="openLeague('${esc(l.name)}')" style="--c1:${esc(l.c1)};--c2:${esc(l.c2)}"><span class="lt-mark">${esc(l.mark)}</span><span class="lt-cup" aria-hidden="true">🏆</span><span class="lt-name">${esc(l.name)} ${demoTag(l.isDemo)}</span><span class="lt-sub">${esc(sportLabels[l.sport])} · ${l.teams} teams${l.isDemo ? " · Demo competition" : ""}</span></button>`).join("")}</section>
    <div class="sec-head"><h2>👑 Top Managers</h2><button class="link" onclick="go('leaderboard')">Full Leaderboard →</button></div>
    <section class="panel">${board.rows.length ? `<table class="dt compact"><thead><tr><th>#</th><th>Manager</th><th class="num">Squad Value</th><th class="num">Players</th></tr></thead><tbody>${board.rows.slice(0, 5).map((r) => `<tr><td>${r.rank}</td><td><b>${esc(r.name)}</b></td><td class="num gold-t">${money(r.value)}</td><td class="num">${r.won}</td></tr>`).join("")}</tbody></table>` : `<p class="muted">No managers have bought players yet. Be the first.</p>`}</section>
    <section class="section"><h2>How to Play</h2><div class="how"><p><b>① &nbsp;Create or join a room</b><br><span class="muted">Pick a league and a team, then invite friends with the room link.</span></p><p><b>② &nbsp;Wait for the host</b><br><span class="muted">Only the host can start the auction after managers have joined.</span></p><p><b>③ &nbsp;Bid within your purse</b><br><span class="muted">The server enforces increments, purse limits and squad size.</span></p></div></section>
    <section class="cta-band"><h2>Ready to build your dream team?</h2><p>Rooms, bids and squads are saved on the server.</p><button class="btn" onclick="go('setup')">Start Playing Now</button></section>
    <p class="muted disclaimer">BIDVERSE is an independent fan-made platform concept. It is not affiliated with any league, board or team. Player prices are illustrative.</p>
  </div>
  <aside class="rail">
    <section class="rail-card"><div class="rail-head"><span class="live-dot" aria-hidden="true"></span><b>Live &amp; waiting rooms</b><button class="link" onclick="go('auctions')">View All →</button></div>
      <div class="rail-rows">${rooms.length ? rooms.map((r) => `<button class="rail-row" onclick="openRoom('${r.code}')"><span class="emblemsq" style="background:linear-gradient(140deg,#1d4c9c,#0b2440)">${esc(r.competition.slice(0, 2).toUpperCase())}</span><span class="rr-main"><b>${esc(r.competition)} ${demoTag(r.demo)}</b><small>${r.members} managers · ${esc(r.hostName)} · ${money(r.purse)}</small></span><span class="live-badge">${r.status === "live" ? "LIVE" : "OPEN"}</span></button>`).join("") : `<p class="muted small-note">No public rooms yet. Create the first one.</p>`}</div>
    </section>
    <section class="rail-card"><div class="rail-head"><b>📊 Arena stats</b></div><div class="stats-tiles"><div class="stat-tile"><span class="st-ico">👥</span><b>${home.stats.managers}</b><small>Managers</small></div><div class="stat-tile"><span class="st-ico">🏟️</span><b>${home.stats.franchises}</b><small>Teams</small></div><div class="stat-tile"><span class="st-ico">👤</span><b>${home.stats.players}</b><small>Players</small></div></div></section>
    <section class="rail-card"><div class="rail-head"><b>🔴 Live now</b></div>${home.stats.live ? `<p class="muted">${home.stats.live} live auction${home.stats.live > 1 ? "s" : ""} running.</p>` : `<p class="muted">No live auctions right now. Start one with your friends.</p>`}<button class="btn small wide" onclick="go('setup')">Create a room</button></section>
  </aside>
</div>`;
}

/* ---------------- auctions ---------------- */
async function renderAuctions() {
  app.innerHTML = loading("Loading auctions...");
  const [{ rooms }, completed] = await Promise.all([request(`/api/rooms?sport=${sportOfTab()}`), request(`/api/rooms?sport=${sportOfTab()}&status=complete`)]);
  const createModes = [["⚡", "Mini Auction 2027", "12-player pool with host settings", "Mini Auction 2027"], ["🚀", "Mega Auction", "Every player in the pool", "Mega Auction"], ["🛠️", "Custom Auction", "Host purse, squad and timer", "Custom Auction"], ["🎯", "Practice Auction", "Six-player quick auction", "Practice Auction"]];
  app.innerHTML = `${pageHero("🔨", "Auctions", "Create a room or join a public auction. Everything here is live data from the server.", "auctions.jpg")}
  ${sportTabs()}
  <div class="board-bar"><select class="select" disabled aria-label="Auction type"><option>All Auction Types</option></select><span class="muted board-note">${rooms.length} room${rooms.length === 1 ? "" : "s"} · ${esc(S.sportTab)}</span></div>
  <div class="sec-head"><h2><span class="red-dot" aria-hidden="true"></span>Rooms</h2></div>
  <section class="auction-grid">${rooms.length ? rooms.map((r) => `<article class="auction-card"><div class="ac-banner" style="background:linear-gradient(140deg,#1d4c9c,#0b2440)"><span class="ac-mark">${esc(r.competition.slice(0, 2).toUpperCase())}</span><span class="pill ${r.status === "live" ? "live" : "active"}">${r.status === "live" ? "Live" : r.status === "paused" ? "Paused" : "Waiting"}</span></div><div class="ac-body"><b>${esc(r.competition)} ${demoTag(r.demo)}</b><div class="ac-meta"><span>👥 ${r.members}/10</span><span>💰 ${money(r.purse)}</span></div><p class="muted small-note">Host: ${esc(r.hostName)} · ${esc(r.auctionMode)} · ${r.bidTimer}s timer</p><button class="btn small" onclick="openRoom('${r.code}')">${r.status === "live" ? "Open room →" : "Join now →"}</button></div></article>`).join("") : `<div class="panel empty-panel"><b>No public rooms in ${esc(S.sportTab)}</b><p class="muted">Create one and share the invite link.</p></div>`}</section>
  <div class="sec-head"><h2>✅ Completed auctions</h2></div>
  <section class="auction-grid">${completed.rooms.length ? completed.rooms.map((r) => `<article class="auction-card"><div class="ac-banner" style="background:linear-gradient(140deg,#24453a,#0c1a15)"><span class="ac-mark">${esc(r.competition.slice(0, 2).toUpperCase())}</span><span class="pill draft">Completed</span></div><div class="ac-body"><b>${esc(r.competition)} ${demoTag(r.demo)}</b><div class="ac-meta"><span>👥 ${r.members}</span><span>💰 ${money(r.purse)}</span></div><p class="muted small-note">Host: ${esc(r.hostName)} · ${esc(r.auctionMode)}</p><button class="btn small secondary" onclick="openRoom('${r.code}')">View results</button></div></article>`).join("") : `<div class="panel empty-panel"><b>No completed auctions in ${esc(S.sportTab)}</b><p class="muted">Finish an auction to see its results here.</p></div>`}</section>
  <div class="sec-head"><h2>🚀 Create Your Auction</h2></div>
  <section class="mode-row">${createModes.map((m) => `<button class="mode-card ${m[1] === "Mega Auction" ? "featured" : ""}" onclick="startSetup(null,'${m[3]}')"><span class="mc-ico" aria-hidden="true">${m[0]}</span><b>${m[1]}</b><small>${m[2]}</small></button>`).join("")}<button class="btn create-btn" onclick="go('setup')">＋ Create Auction</button></section>`;
}

/* ---------------- leagues ---------------- */
async function openLeague(name) {
  S.leagueName = name;
  await go("league");
}

async function renderLeague(name) {
  app.innerHTML = loading("Loading league...");
  const data = await request(`/api/leagues/${encodeURIComponent(name)}`);
  const l = data.league;
  app.innerHTML = `<section class="page-hero" style="background-image:url(images/${l.sport}.jpg)"><div class="ph-copy"><span class="ph-icon">${esc(l.mark)}</span><div><h1>${esc(l.name)} ${demoTag(l.isDemo)}</h1><p>${esc(l.description)}</p></div></div></section>
  <div class="board-bar"><span class="muted">${esc(sportLabels[l.sport])} · ${esc(l.category)} · ${data.teams.length} franchises${l.isDemo ? " · Demo competition with fictional clubs" : ""}</span><button class="btn small" onclick="startSetup('${esc(l.name)}')">🔨 Join auction</button></div>
  <div class="teams-layout"><div class="team-main"><section class="panel"><div class="rail-head"><b>👥 Franchises</b></div><div class="team-grid">${data.teams.map((t) => `<div class="team"><span class="team-initials" aria-hidden="true">${esc(t.short)}</span><b>${esc(t.name)}</b></div>`).join("")}</div></section>
  <section class="panel"><div class="rail-head"><b>🏆 Top managers in this league</b></div><table class="dt compact"><thead><tr><th>#</th><th>Manager</th><th class="num">Squad value</th><th class="num">Players</th></tr></thead><tbody>${data.managers.length ? data.managers.map((m, i) => `<tr><td>${i + 1}</td><td><b>${esc(m.name)}</b></td><td class="num gold-t">${money(m.value)}</td><td class="num">${m.won}</td></tr>`).join("") : `<tr><td colspan="4" class="empty">No auction results in this league yet.</td></tr>`}</tbody></table></section></div>
  <aside class="rail"><section class="rail-card"><div class="rail-head"><b>ℹ️ Auction info</b></div>${infoRow("Sport", sportLabels[l.sport])}${infoRow("Category", l.category)}${infoRow("Max squad", l.maxSquad == null ? "No limit" : l.maxSquad)}${infoRow("Max overseas", l.maxOverseas == null ? "No limit" : l.maxOverseas)}${infoRow("Min squad", l.minSquad == null ? "None" : l.minSquad)}${infoRow("Rooms created", data.rooms.total)}${infoRow("Live rooms", data.rooms.live)}${infoRow("Completed", data.rooms.complete)}<button class="btn small wide" onclick="startSetup('${esc(l.name)}')">Create room</button></section></aside></div>`;
}

async function renderLeagues() {
  app.innerHTML = loading("Loading leagues...");
  const { leagues } = await request("/api/leagues");
  S.leagues = leagues;
  const list = leagues.filter((l) => (!S.leaguesQuery || l.name.toLowerCase().includes(S.leaguesQuery.toLowerCase())) && (S.leagueFilter === "All Leagues" || l.category === S.leagueFilter));
  app.innerHTML = `${pageHero("🏆", "Leagues", "Every league below is stored in PostgreSQL with its franchises. Join one to start an auction.", "leagues.jpg")}
  ${sportTabs()}
  <div class="leagues-layout"><div class="leagues-main">
    <div class="sec-head"><h2>All Leagues</h2></div>
    <div class="chip-row">${["All Leagues", "Domestic", "International", "Women's"].map((f) => `<button class="chip ${S.leagueFilter === f ? "active" : ""}" onclick="S.leagueFilter='${f}';render()">${f}</button>`).join("")}</div>
    <section class="league-tile-grid">${list.length ? list.map((l) => `<button class="league-tile tall" data-league-tile="${esc(l.name.toLowerCase())}" onclick="openLeague('${esc(l.name)}')" style="--c1:${esc(l.c1)};--c2:${esc(l.c2)}"><span class="lt-mark">${esc(l.mark)}</span><span class="lt-name">${esc(l.name)} ${demoTag(l.isDemo)}</span><span class="lt-sub">${esc(sportLabels[l.sport])} · ${l.teams} teams${l.isDemo ? " · Demo competition" : ""}</span><span class="lt-sub">${esc(l.category)}${l.isCustom ? " · Custom" : ""}${l.isDemo ? " · Demo" : ""}</span>${l.isCustom ? `<span class="tag">Your league</span>` : ""}</button>`).join("") : `<p class="muted">No leagues match that search.</p>`}</section>
  </div>
  <aside class="rail"><section class="rail-card"><div class="rail-head"><b>➕ Create a custom league</b></div><form onsubmit="createCustomLeague(event)"><div class="field"><label for="leagueName">League name</label><input id="leagueName" maxlength="60" required placeholder="e.g. Office Premier League"></div><div class="field"><label for="leagueSport">Sport</label><select id="leagueSport" class="select">${["cricket", "kabaddi", "football"].map((s) => `<option value="${s}">${sportLabels[s]}</option>`).join("")}</select></div><div class="field"><label for="leagueCategory">Category</label><select id="leagueCategory" class="select">${["Community", "Domestic", "International", "Women's"].map((c) => `<option>${c}</option>`).join("")}</select></div><div class="field"><label for="leagueMaxSquad">Max squad</label><input id="leagueMaxSquad" type="number" min="5" max="25" value="25"></div><div class="field"><label for="leagueMaxOverseas">Max overseas (blank = no limit)</label><input id="leagueMaxOverseas" type="number" min="0" max="25" placeholder="e.g. 8"></div><div class="field"><label for="leagueMinSquad">Min squad (blank = none)</label><input id="leagueMinSquad" type="number" min="0" max="25" placeholder="e.g. 12"></div><div class="field"><label for="leagueDesc">Description</label><input id="leagueDesc" maxlength="200" placeholder="Optional"></div><button class="btn small wide">Create league</button></form><p class="muted small-note">Your league uses every seeded franchise for the chosen sport. Its squad and overseas limits are enforced during bidding and trading.</p></section>
  <section class="rail-card"><div class="rail-head"><b>ℹ️ How leagues work</b></div><p class="muted small-note">Each league has its own franchises. When you start an auction you pick a league, a team and an auction mode; the server enforces the rules.</p></section>
  <section class="rail-card"><div class="rail-head"><b>👥 Your rooms</b></div><button class="btn small wide" onclick="go('myteams')">My Teams</button><button class="btn small wide secondary" onclick="go('setup')">Create auction</button></section></aside></div>`;
  if (S.leaguesQuery) searchLeagues(S.leaguesQuery);
}

function searchLeagues(query) {
  S.leaguesQuery = query || "";
  const q = S.leaguesQuery.trim().toLowerCase();
  document.querySelectorAll("[data-league-tile]").forEach((tile) => {
    tile.hidden = !!q && !tile.dataset.leagueTile.includes(q);
  });
}

/* ---------------- players ---------------- */
async function createCustomLeague(event) {
  event.preventDefault();
  const payload = {
    name: $("leagueName").value.trim(),
    sport: $("leagueSport").value,
    category: $("leagueCategory").value,
    maxSquad: $("leagueMaxSquad").value,
    maxOverseas: $("leagueMaxOverseas").value,
    minSquad: $("leagueMinSquad").value,
    description: $("leagueDesc").value.trim(),
  };
  if (payload.name.length < 3) return toast("League name must be at least 3 characters");
  try {
    const data = await request("/api/leagues", { method: "POST", body: payload });
    S.leagues = [];
    toast(`League “${data.league.name}” created`);
    S.leagueName = data.league.name;
    await go("league");
  } catch (e) {
    toast(e.message);
  }
}

async function renderPlayers() {
  app.innerHTML = loading("Loading player database...");
  const P = S.players;
  const params = new URLSearchParams({ sport: sportOfTab(), role: P.role, nation: P.nation, price: P.price, sort: P.sort, page: String(P.page) });
  const data = await request(`/api/players?${params}`);
  P.rows = data.rows;
  P.pages = data.pages;
  P.page = data.page;
  P.total = data.total;
  // Row and card handlers assign a bare id, so resolve it to the row object here.
  const chosen = typeof P.selected === "number" ? P.rows.find((r) => String(r.id) === String(P.selected)) : P.selected;
  P.selected = chosen && P.rows.some((r) => r.id === chosen.id) ? chosen : P.rows[0] || null;
  const p = P.selected;
  app.innerHTML = `${pageHero("👤", "Players", "The auction pool is stored in PostgreSQL. Filter it, inspect players, and bid on the live lot.", "players.jpg")}
  ${sportTabs()}
  <div class="players-layout"><div class="players-main">
    <div class="filter-row">
      <select class="select" aria-label="Filter by role" onchange="S.players.role=this.value;S.players.page=1;render()">${roleOptions[S.sportTab].map((o) => `<option ${P.role === o ? "selected" : ""}>${o}</option>`).join("")}</select>
      <select class="select" aria-label="Filter by nation" onchange="S.players.nation=this.value;S.players.page=1;render()">${["All Nations", "India", "Overseas"].map((o) => `<option ${P.nation === o ? "selected" : ""}>${o}</option>`).join("")}</select>
      <select class="select" aria-label="Filter by base price" onchange="S.players.price=this.value;S.players.page=1;render()">${["Any Price", "Under 5 Cr", "5 – 15 Cr", "Above 15 Cr"].map((o) => `<option ${P.price === o ? "selected" : ""}>${o}</option>`).join("")}</select>
      <select class="select" aria-label="Sort players" onchange="S.players.sort=this.value;render()">${["Highest Value", "Lowest Value", "Name (A–Z)"].map((o) => `<option ${P.sort === o ? "selected" : ""}>${o}</option>`).join("")}</select>
    </div>
    <div class="panel"><div class="dt-wrap"><table class="dt"><thead><tr><th>#</th><th>Player</th><th>Role</th><th>Nation</th><th class="num">Base Price</th></tr></thead><tbody>
    ${P.rows.length ? P.rows.map((r, i) => `<tr class="clickable ${p && p.id === r.id ? "sel" : ""}" onclick="S.players.selected=${r.id};render()"><td>${(P.page - 1) * data.perPage + i + 1}</td><td><b>${esc(r.name)}</b></td><td>${esc(r.role)}</td><td><span class="flag">${esc(r.country)}</span></td><td class="num">${money(r.base_price)}</td></tr>`).join("") : `<tr><td colspan="5" class="empty">No players match these filters.</td></tr>`}
    </tbody></table></div>
    <ul class="card-list" aria-label="Player results">${playerCards(P.rows, data.perPage, P.page, p && p.id)}</ul>
    <div class="pagination"><button class="page-btn" onclick="S.players.page=Math.max(1,S.players.page-1);render()">‹ Prev</button><span class="muted small-note">Page ${P.page} of ${P.pages} · ${P.total} players</span><button class="page-btn" onclick="S.players.page=Math.min(${P.pages},S.players.page+1);render()">Next ›</button></div></div>
  </div>
  <aside class="rail"><section class="rail-card profile">
    ${p ? `<div class="profile-head"><div><h3>${esc(p.name)} <span class="verified" title="Stored in PostgreSQL">✓</span></h3><small>${esc(p.country)} · ${esc(p.nation)} · ${esc(p.role)}</small></div></div>
    <div class="pf-stats"><div><b>${esc(p.role)}</b><small>Role</small></div><div><b>${money(p.base_price)}</b><small>Base price</small></div><div><b>DEMO</b><small>Sample stats</small></div></div>
    <div class="pf-info"><div class="rail-head"><b>🪪 Player Info</b></div>${infoRow("Full name", p.name)}${infoRow("Role", p.role)}${infoRow("Nationality", p.country + " · " + p.nation)}${infoRow("Base price", money(p.base_price))}</div>
    <div class="pf-info"><div class="rail-head"><b>📈 ${esc(sportLabels[p.sport])} statistics <span class="tag demo-tag">DEMO</span></b></div>${playerStatRows(p)}<p class="muted small-note">Sample values. The same statistics are stored for every player in this sport; they are not real match records.</p></div>
    <button class="btn wide" onclick="bidFromPlayer(${p.id})">🔨 Bid on this player</button><p class="muted small-note">Bids go to the live lot in your room, if this player is on the block. Stats are clearly-labelled demo data.</p>` : `<p class="muted">No player selected.</p>`}
  </section></aside></div>`;
}
/*
 * Below 720px the tables are replaced by these cards. They carry the same
 * values as the table row, with explicit labels, and the same selection action.
 */
function playerCards(rows, perPage, page, selectedId) {
  if (!rows.length) {
    return `<li class="data-card empty-card"><b>No players match these filters.</b><p class="muted small-note">Change a filter to widen the search.</p></li>`;
  }
  return rows
    .map((r, i) => {
      const rank = (page - 1) * perPage + i + 1;
      return `<li class="data-card ${selectedId === r.id ? "sel" : ""}">
      <div class="dc-head"><span class="dc-index">#${rank}</span><button class="dc-title" onclick="S.players.selected=${r.id};render()" aria-label="Show player details for ${esc(r.name)}" ${selectedId === r.id ? 'aria-current="true"' : ""}>${esc(r.name)}</button></div>
      <dl class="dc-fields"><div><dt>Role</dt><dd>${esc(r.role)}</dd></div><div><dt>Nation</dt><dd><span class="flag">${esc(r.country)}</span></dd></div><div><dt>Base price</dt><dd>${money(r.base_price)}</dd></div><div><dt>Status</dt><dd>${selectedId === r.id ? "Selected" : "In the pool"}</dd></div></dl>
    </li>`;
    })
    .join("");
}
function infoRow(k, v) {
  return `<div class="kv"><span>${esc(k)}</span><b>${esc(v)}</b></div>`;
}
function playerStatRows(p) {
  const s = p.stats || {};
  const rows = p.sport === "cricket" ? [["Matches", s.matches], ["Runs", s.runs], ["Wickets", s.wickets], ["Strike rate", s.strikeRate]] : p.sport === "kabaddi" ? [["Matches", s.matches], ["Raid points", s.raidPoints], ["Tackle points", s.tacklePoints], ["Super raids", s.superRaids]] : [["Appearances", s.appearances], ["Goals", s.goals], ["Assists", s.assists], ["Clean sheets", s.cleanSheets]];
  return rows.filter((r) => r[1] != null).map((r) => infoRow(r[0], r[1])).join("") || `<p class="muted small-note">No statistics recorded.</p>`;
}

async function bidFromPlayer(playerId) {
  try {
    const { teams } = await request("/api/my-teams");
    const live = teams.find((t) => t.status === "live") || teams.find((t) => t.status === "paused");
    if (!live) throw new Error("You have no live auction. Join or create a room first.");
    const state = await request(`/api/rooms/${live.code}`);
    const onBlock = state.auction.player;
    if (!onBlock || onBlock.id !== playerId) {
      throw new Error(`${onBlock ? onBlock.name : "No player"} is on the block in room ${live.code}. Open that room to bid.`);
    }
    if (state.me && state.me.isSpectator) throw new Error("You are watching this room as a spectator, so you cannot bid.");
    if (state.auction.phase !== "bidding") throw new Error("Bidding is paused while the lot is settled.");
    if (state.me && state.auction.currentBid != null && state.auction.bidderId === state.me.userId) throw new Error("You already hold the highest bid.");
    if (state.me && state.me.remaining < state.auction.nextMin) throw new Error("Not enough purse left for the next bid.");
    await request(`/api/rooms/${live.code}/bid`, { method: "POST", body: { amount: state.auction.nextMin } });
    toast(`Bid ${money(state.auction.nextMin)} accepted`);
    await go("room", { code: live.code });
  } catch (e) {
    toast(e.message);
  }
}

/* ---------------- setup ---------------- */
async function startSetup(leagueName, mode) {
  if (!S.user) return renderAuth("login");
  if (leagueName) S.setup.competition = leagueName;
  if (mode) S.setup.auctionMode = mode;
  S.setup.code = "";
  S.setup.team = null;
  S.setup.name = S.user.display_name;
  await go("setup");
}

async function renderSetup() {
  app.innerHTML = loading("Loading competition...");
  if (!S.leagues.length) S.leagues = (await request("/api/leagues")).leagues;
  const league = S.leagues.find((l) => l.name === S.setup.competition) || S.leagues[0];
  S.setup.competition = league.name;
  S.setup.sport = league.sport;
  if (S.setup.teamsLeague !== league.name) {
    S.setup.teams = (await request(`/api/teams?league=${encodeURIComponent(league.name)}`)).teams;
    S.setup.teamsLeague = league.name;
  }
  if (S.setup.code) {
    try {
      S.setup.preview = await request(`/api/rooms/preview?code=${encodeURIComponent(S.setup.code)}`);
    } catch {
      S.setup.preview = null;
    }
  }
  S.setup.name = S.setup.name || S.user.display_name;
  const preview = S.setup.preview;
  const started = !!preview && !!preview.status && preview.status !== "waiting";
  const passwordField =
    S.setup.code && preview && preview.passwordProtected
      ? `<div class="field"><label for="joinPassword">Room password</label><input id="joinPassword" type="password" autocomplete="off" value="${esc(S.setup.password)}" placeholder="This room is password protected" oninput="S.setup.password=this.value"></div>`
      : "";
  if (started) {
    // Late arrivals get a spectator-only screen: no team picker, no manager join.
    app.innerHTML = `<div class="form-card">
    <div class="room-head"><button class="back-inline" onclick="goBack()">‹ Back</button><span class="muted">${esc(S.user.display_name)}</span></div>
    <section class="started-panel" aria-labelledby="startedTitle">
      <h2 id="startedTitle">This auction has already started</h2>
      <p class="join-note">🔗 Room <b>${esc(preview.code)}</b> · Host: <b>${esc(preview.hostName)}</b> · ${esc(preview.competition)} · ${esc(preview.status)}</p>
      <p>You can watch the rest of the auction live: the current player, every bid, the timer and each sold or unsold result. Spectators can also use the room chat.</p>
      <p class="muted small-note">Late arrivals join without a team and without a purse. Bidding, trading and room controls are limited to the managers, and new managers cannot be added once the auction is live.</p>
      ${passwordField}
      <button class="btn wide" onclick="joinAsSpectator('${esc(preview.code)}')">👁 Watch as spectator</button>
    </section>
    <button class="btn secondary wide" onclick="go('auctions')">See live rooms</button>
  </div>`;
    return;
  }
  app.innerHTML = `<div class="form-card">
    <div class="room-head"><button class="back-inline" onclick="goBack()">‹ Back</button><span class="muted">${esc(S.user.display_name)} · ${esc(sportLabels[league.sport])}</span></div>
    ${preview ? `<p class="join-note">🔗 Joining room <b>${esc(preview.code)}</b> · Host: <b>${esc(preview.hostName)}</b> · ${esc(preview.competition)} (${preview.memberCount} managers)</p>` : ""}
    <div class="field"><label for="setupName">Your name</label><input id="setupName" value="${esc(S.setup.name)}" maxlength="24" placeholder="Type your name" oninput="S.setup.name=this.value;document.getElementById('setupNameError').hidden=true"><p class="name-error" id="setupNameError" hidden>ⓘ Type your name</p></div>
    <p class="sub">Competition: <b>${esc(S.setup.competition)}</b> ${demoTag(league.isDemo)} <button class="link" onclick="go('leagues')">Change</button></p>
    ${demoNote(league.isDemo, "Demo competition: the clubs, player statistics and prices are sample data, not official league records.")}
    <div class="step-label" id="setupTeamLabel">Pick your team</div>
    <div class="team-grid" role="group" aria-labelledby="setupTeamLabel">${S.setup.teams.map((t) => `<button class="team ${S.setup.team === t.key ? "active" : ""}" aria-pressed="${S.setup.team === t.key ? "true" : "false"}" onclick="S.setup.team='${esc(t.key)}';document.getElementById('setupTeamError').hidden=true;renderSetup()"><span class="team-initials" aria-hidden="true">${esc(t.short)}</span><b>${esc(t.name)}</b></button>`).join("")}</div>
    <p class="name-error" id="setupTeamError" hidden>ⓘ Pick a team</p>
    ${passwordField}
    <button class="btn wide" onclick="saveSetup()">${S.setup.code ? "Join room" : "Next →"}</button>
    <p class="muted" style="text-align:center;font-size:10px">${S.setup.code ? "You will join the room with this team." : "Next: pick the auction mode."}</p>
    ${S.setup.code ? `<button class="btn secondary wide" onclick="joinAsSpectator('${esc(S.setup.code)}')">👁 Watch as spectator (no bidding)</button>` : ""}
    <button class="btn secondary wide" onclick="go('auctions')">See live rooms</button>
  </div>`;
}

async function saveSetup() {
  const name = (S.setup.name || "").trim();
  const nameErr = $("setupNameError");
  const teamErr = $("setupTeamError");
  if (name.length < 2) {
    if (nameErr) nameErr.hidden = false;
    return toast("Enter your name");
  }
  if (!S.setup.team) {
    if (teamErr) teamErr.hidden = false;
    return toast("Pick a team");
  }
  try {
    if (name !== S.user.display_name) {
      const data = await request("/api/me", { method: "PATCH", body: { displayName: name } });
      S.user = data.user;
      syncShell();
    }
    if (S.setup.code) return joinSelectedRoom(S.setup.code);
    await go("mode");
  } catch (e) {
    toast(e.message);
  }
}

async function renderModePage() {
  if (!S.setup.team) {
    await go("setup");
    return;
  }
  app.innerHTML = loading("Loading room options...");
  const { rooms } = await request(`/api/rooms?sport=${S.setup.sport}&status=waiting`);
  app.innerHTML = `<div class="form-card">
    <div class="room-head"><button class="back-inline" onclick="go('setup')">‹ Back</button><span class="muted">${esc(S.user.display_name)} · ${esc(S.setup.competition)}</span></div>
    <p class="sub">Auction mode</p>
    <div class="choice-grid">${modeList.map((m) => `<button class="choice ${S.setup.auctionMode === m ? "selected" : ""}" onclick="S.setup.auctionMode='${m}';render()"><b>${m}</b><small>${m === "Practice Auction" ? "6 players, quick demo" : m === "Mega Auction" ? "All players, full pool" : m === "Mini Auction 2027" ? "12-player pool" : "All players, host settings"}</small></button>`).join("")}</div>
    <div class="step-label">Host settings</div>
    <div class="choice-grid">
      <label class="field"><span class="muted">Starting purse (Cr)</span><input type="number" min="10" max="1000" step="0.5" value="${S.setup.purse}" oninput="S.setup.purse=this.value"></label>
      <label class="field"><span class="muted">Squad size</span><input type="number" min="5" max="25" step="1" value="${S.setup.squadLimit}" oninput="S.setup.squadLimit=this.value"></label>
      <label class="field"><span class="muted">Bid increment (Cr)</span><input type="number" min="0.05" max="10" step="0.05" value="${S.setup.minIncrement}" oninput="S.setup.minIncrement=this.value"></label>
      <label class="field"><span class="muted">Bid timer</span><select class="select" onchange="S.setup.bidTimer=Number(this.value)">${[5, 10, 15, 20, 25].map((s) => `<option value="${s}" ${S.setup.bidTimer === s ? "selected" : ""}>${s} seconds</option>`).join("")}</select></label>
    </div>
    <div class="step-label">Who can join?</div>
    <div class="choice-grid"><button class="choice ${S.setup.visibility === "Public" ? "selected" : ""}" onclick="S.setup.visibility='Public';render()"><b>◉ Public</b><small>Listed in auctions</small></button><button class="choice ${S.setup.visibility === "Private" ? "selected" : ""}" onclick="S.setup.visibility='Private';render()"><b>🔒 Private</b><small>Only with your link</small></button></div>
    ${S.setup.visibility === "Private" ? `<label class="field"><span class="muted">Room password (optional, 4-64 characters)</span><input id="roomPassword" type="password" maxlength="64" autocomplete="new-password" value="${esc(S.setup.roomPassword)}" placeholder="Leave blank for invite-code only" oninput="S.setup.roomPassword=this.value"></label>` : ""}
    <button class="btn wide" onclick="createRoom()">Create room &amp; invite friends →</button>
    <div class="step-label">Join with a code</div>
    <div class="invite-line"><input id="joinCode" placeholder="e.g. P586EC" maxlength="6" value="${esc(S.setup.code)}"><button class="btn small secondary" onclick="joinByCodeInput()">Join</button></div>
    <div class="step-label">Public rooms waiting (${rooms.length})</div>
    ${rooms.length ? rooms.map((r) => `<div class="auction-choice"><span><b>${esc(r.competition)}</b><small>Host ${esc(r.hostName)} · ${r.members}/10 · ${money(r.purse)} purse</small></span><button class="btn small" onclick="joinListedRoom('${r.code}')">Join</button></div>`).join("") : `<p class="muted small-note">No public rooms waiting right now.</p>`}
  </div>`;
}

async function createRoom() {
  if (!S.setup.team) return go("setup");
  const purse = Number(S.setup.purse);
  if (!Number.isFinite(purse) || purse < 10) return toast("Purse must be at least ₹10 Cr");
  try {
    const data = await request("/api/rooms", {
      method: "POST",
      body: {
        competition: S.setup.competition,
        auctionMode: S.setup.auctionMode,
        team: S.setup.team,
        visibility: S.setup.visibility,
        bidTimer: S.setup.bidTimer,
        purse,
        squadLimit: Number(S.setup.squadLimit),
        minIncrement: Number(S.setup.minIncrement),
        roomPassword: S.setup.roomPassword || undefined,
      },
    });
    toast(`Room ${data.code} created — share the invite link`);
    await go("room", { code: data.code });
  } catch (e) {
    toast(e.message);
  }
}

async function joinByCodeInput() {
  const code = ($("joinCode")?.value || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{4,10}$/.test(code)) return toast("Enter a valid room code");
  S.setup.code = code;
  await joinSelectedRoom(code);
}

async function joinListedRoom(code) {
  S.setup.code = code;
  await joinSelectedRoom(code);
}

async function joinSelectedRoom(code) {
  if (!S.setup.team) return toast("Pick a team before joining");
  try {
    await request("/api/rooms/join", {
      method: "POST",
      body: { code, team: S.setup.team, password: S.setup.password || undefined },
    });
    toast("Joined the room");
    await go("room", { code });
  } catch (e) {
    toast(e.message);
    // The auction started while this join was in flight (or already had): show the
    // spectator-only screen so the only available action is explicit and clear.
    if (e.status === 409) {
      try {
        S.setup.preview = await request(`/api/rooms/preview?code=${encodeURIComponent(code)}`);
      } catch {
        /* keep the old preview */
      }
      await renderSetup();
    }
  }
}

async function joinAsSpectator(code) {
  try {
    const res = await request("/api/rooms/join", {
      method: "POST",
      body: { code, spectate: true, password: S.setup.password || undefined },
    });
    toast(res.late ? "Auction already running — you joined as a spectator" : "Watching this auction as a spectator");
    await go("room", { code });
  } catch (e) {
    toast(e.message);
  }
}

/* ---------------- room ---------------- */
async function openRoom(code) {
  await go("room", { code });
}

async function renderRoom(code) {
  app.innerHTML = loading("Connecting to the room...");
  S.roomTarget = code;
  S.roomCode = code;
  let state;
  try {
    state = await request(`/api/rooms/${encodeURIComponent(code)}`);
  } catch (e) {
    // Not a member yet: send the visitor to the join screen, which offers the
    // spectator-only path when the auction has already started.
    if (e.status === 403) {
      S.page = "setup";
      S.roomCode = null;
      S.setup.code = code;
      S.setup.name = S.user ? S.user.display_name : "";
      S.setup.team = null;
      toast("Join this room to watch — spectators can follow the auction without a team");
      return renderSetup();
    }
    throw e;
  }
  S.room = state;
  if (!S.roomTeams.length || S.roomTeamsLeague !== state.room.competition) {
    const { teams } = await request(`/api/teams?league=${encodeURIComponent(state.room.competition)}`);
    S.roomTeams = teams;
    S.roomTeamsLeague = state.room.competition;
  }
  S.roomTab = S.roomTab || "Players";
  renderRoomState();
  enterRoomChannel(code);
}

async function refreshRoom(silent) {
  if (S.page !== "room" || !S.roomCode) return false;
  // Only the most recent refresh may land: a slower poll must never overwrite a
  // newer poll or a WebSocket push that arrived while it was in flight.
  const seq = (S.roomSeq || 0) + 1;
  S.roomSeq = seq;
  try {
    const state = await request(`/api/rooms/${encodeURIComponent(S.roomCode)}`);
    if (S.page !== "room" || seq !== S.roomSeq) return false;
    if (!state || !state.room || state.room.code !== S.roomCode) return false;
    S.room = state;
    S.lastSyncAt = Date.now();
    // A snapshot can be newer than the version we already hold, never older.
    const rev = Number(state.rev);
    if (Number.isFinite(rev) && (S.roomRev == null || rev > S.roomRev)) S.roomRev = rev;
    if (S.wsSubscribed) S.wsSynced = true;
    renderRoomState();
    markSocketLive();
    return true;
  } catch (e) {
    if (e && e.status === 403) {
      onRoomAccessLost();
      return false;
    }
    if (!silent) toast(e.message);
    return false;
  }
}

/*
 * After an action the socket push normally carries the new state, so a healthy
 * room does not fire an extra GET. If no push arrives shortly, one verification
 * refresh runs instead of leaving the actor with a stale panel.
 */
async function syncAfterAction() {
  if (socketLive()) {
    setTimeout(() => {
      if (!socketLive() || recentlyPushed()) return;
      refreshRoom(true);
    }, 1500);
    return;
  }
  await refreshRoom();
}

/*
 * The room re-renders on every poll tick and WebSocket update. Unsent chat text,
 * a half-filled trade form and keyboard focus must survive that, so the values
 * are snapshotted before innerHTML is replaced and restored afterwards.
 * Kept independent of this file's globals so scripts/test-frontend.mjs can test
 * the real shipped functions against a fake document.
 */
function roomInputSnapshot(doc) {
  const fields = {};
  if (!doc || typeof doc.querySelectorAll !== "function") return { fields, focus: null, start: null, end: null };
  for (const el of doc.querySelectorAll("#app input, #app select, #app textarea")) {
    if (!el || !el.id) continue;
    fields[el.id] = { value: el.value };
  }
  const active = doc.activeElement;
  const focus = active && active.id && Object.prototype.hasOwnProperty.call(fields, active.id) ? active.id : null;
  let start = null;
  let end = null;
  if (focus) {
    try {
      start = active.selectionStart;
      end = active.selectionEnd;
    } catch {
      /* inputs without a text selection (select, file, number) */
    }
  }
  return { fields, focus, start, end };
}

function restoreRoomInputs(doc, snapshot) {
  if (!doc || !snapshot) return;
  for (const id of Object.keys(snapshot.fields || {})) {
    const el = doc.getElementById(id);
    if (el && el.value !== snapshot.fields[id].value) el.value = snapshot.fields[id].value;
  }
  if (snapshot.focus) {
    const el = doc.getElementById(snapshot.focus);
    if (el && typeof el.focus === "function") {
      el.focus();
      try {
        if (snapshot.start != null) el.setSelectionRange(snapshot.start, snapshot.end);
      } catch {
        /* selection is not supported by this input type */
      }
    }
  }
}

/*
 * The room panel is patched region by region instead of being thrown away on every
 * poll. Only regions whose markup really changed are rewritten, so unsent chat text,
 * a half-filled trade form, focus and screen-reader context survive an update.
 * Event handlers are inline attributes on the generated markup, so replacing a
 * region never stacks a second listener on the same action.
 */
function patchRoomRegion(doc, id, html, cache) {
  if (!doc) return false;
  const el = doc.getElementById(id);
  if (!el) return false;
  if (cache && cache[id] === html) return false;
  el.innerHTML = html;
  if (cache) cache[id] = html;
  return true;
}

/*
 * Put keyboard focus back only when the element that had it still exists and focus
 * was actually lost to the DOM replacement (body) rather than moved by the user.
 */
function restoreRoomFocus(doc, id) {
  if (!doc || !id) return;
  const el = doc.getElementById(id);
  if (!el || typeof el.focus !== "function") return;
  const active = doc.activeElement;
  if (active === el) return;
  if (active && active !== doc.body) return;
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
}

function renderRoomState() {
  const room = S.room;
  if (!room) return;
  const inputSnapshot = roomInputSnapshot(document);
  const activeId = document.activeElement && document.activeElement.id ? document.activeElement.id : null;
  const a = room.auction;
  const me = room.me;
  const members = room.members;
  const hostChip = `<span class="room-host">${room.room.hostName ? "👑 Host: " + esc(room.room.hostName) : "No host"}</span>`;
  // Authoritative server flag: every lot is decided and squads are below the
  // league minimum, so the room cannot advance or complete. Pause and Next
  // player would only fail with a 409, so hide them while this is true.
  const blockedCompletion = Boolean(room.completion && room.completion.blocked && room.completion.atEnd && room.room.status !== "complete");
  // While a host action is in flight every host control is disabled and the
  // acting button names what it is doing. The click that started it is the only
  // request, so a rapid second click cannot settle another lot.
  const pendingAction = S.roomAction && S.roomAction.code === room.room.code ? S.roomAction.name : null;
  const busyAttr = pendingAction ? ` disabled aria-busy="true"` : "";
  const startBtn = room.isHost && room.room.status === "waiting" ? `<button class="btn small room-start" onclick="startRoom()" aria-label="Start the auction in room ${esc(room.room.code)}"${busyAttr}>${pendingAction === "start" ? "▶ Starting…" : "▶ Start"}</button>` : "";
  const hostControls = room.isHost
    ? `${room.room.status === "live" && !blockedCompletion ? `<button class="btn small secondary" onclick="pauseRoom()" aria-label="Pause the auction"${busyAttr}>${pendingAction === "pause" ? "⏸ Pausing…" : "⏸ Pause"}</button><button class="btn small secondary" onclick="nextLot()" aria-label="Skip to the next player"${busyAttr}>${pendingAction === "next" ? "⏭ Moving…" : "⏭ Next player"}</button>` : ""}${room.room.status === "paused" ? `<button class="btn small room-start" onclick="resumeRoom()" aria-label="Resume the auction"${busyAttr}>${pendingAction === "resume" ? "▶ Resuming…" : "▶ Resume"}</button>` : ""}`
    : "";
  const livePill = room.room.status === "live" ? `<span class="room-live">● Auction live</span>` : room.room.status === "paused" ? `<span class="room-live paused">⏸ Paused by host</span>` : room.room.status === "complete" ? `<span class="room-live complete">✓ Auction complete</span>` : "";
  const isSpectator = room.viewerRole === "spectator";
  const spectatorNote = isSpectator
    ? `<p class="spectator-banner" role="note"><span aria-hidden="true">👁</span> <b>Spectator access.</b> You can follow the current player, bids, timer and results live and use the room chat. Bidding, trading and room controls stay with the managers.</p>`
    : "";
  const link = `${location.origin}/?room=${room.room.code}`;
  const teamName = (uuid) => (members.find((m) => m.userId === uuid) || {}).team;
  let auctionPanel = "";
  if (room.room.status === "paused") {
    auctionPanel = `<section class="auction-box"><div class="ab-wait"><b>⏸ Auction paused</b><p class="muted">The host paused the clock. Current lot ${a.position}/${a.total}${a.player ? " · " + esc(a.player.name) : ""} will continue when they resume.</p>${room.isHost ? `<button class="btn small" onclick="resumeRoom()"${busyAttr}>${pendingAction === "resume" ? "▶ Resuming…" : "Resume auction"}</button>` : `<p class="muted small-note">Waiting for the host to resume.</p>`}</div></section>`;
  } else if (room.room.status === "waiting") {
    auctionPanel = `<section class="auction-box"><div class="ab-wait"><b>Waiting for the host to start</b><p class="muted">${room.isHost ? "You are the host. Share the invite link, then press Start." : "The room will go live when " + esc(room.room.hostName) + " starts the auction."}</p></div></section>`;
  } else if (a.phase === "bidding" && a.player) {
    const mineTop = me && !me.isSpectator && a.bidderId === me.userId;
    const canBid = me && !me.isSpectator && !mineTop && me.remaining >= a.nextMin;
    auctionPanel = `<section class="auction-box live">
      <div class="ab-head"><span>LOT ${a.position}/${a.total}</span><span class="muted">Bid timer ${room.room.bidTimer}s</span></div>
      <div class="ab-main">
        <div class="ab-player" role="group" aria-label="Player on the block"><small>ON THE BLOCK</small><b>${esc(a.player.name)}</b><div class="ab-tags"><span class="tag">${esc(a.player.role)}</span><span class="tag">${esc(a.player.country)}</span></div><small class="muted">Base price ${money(a.player.basePrice)}</small></div>
        <div class="ab-bid" role="group" aria-label="Current bid"><small>${a.currentBid == null ? "NO BIDS YET" : "CURRENT BID"}</small><b>${money(a.currentBid == null ? a.player.basePrice : a.currentBid)}</b><span>${a.bidderName ? esc(a.bidderName) : "Be the first"}</span></div>
        <div class="ab-clock"><small id="bidClockLabel">TIME LEFT</small><b id="bidClock" role="timer" aria-labelledby="bidClockLabel">—</b></div>
      </div>
      <div class="ab-actions">${canBid ? `<button class="btn room-bid" onclick="placeBid()" aria-label="Bid ${money(a.nextMin)} for ${esc(a.player.name)}" aria-describedby="bidHelp">Bid ${money(a.nextMin)}</button>` : `<span class="muted small-note">${me && me.isSpectator ? "Spectators cannot bid." : mineTop ? "You hold the highest bid." : me && me.remaining < a.nextMin ? "Not enough purse for the next bid." : "Bidding runs automatically."}</span>`}<span class="muted small-note" id="bidHelp">Next minimum ${money(a.nextMin)} · ${me && me.isSpectator ? "Spectating — no purse" : `Your purse ${me ? money(me.remaining) : "—"}`}</span></div>
    </section>`;
  } else if (a.phase === "sold" || a.phase === "unsold") {
    auctionPanel = `<section class="auction-box ${a.phase === "sold" ? "sold" : "unsold"}"><div class="ab-result"><b>${a.phase === "sold" ? `${esc(a.player.name)} SOLD to ${esc(a.soldTo)}` : `${esc(a.player.name)} UNSOLD`}</b><p class="muted">${a.phase === "sold" ? money(a.soldPrice) : "No bids received"}</p></div></section>`;
  } else if (room.room.status === "complete") {
    auctionPanel = `<section class="auction-box"><div class="ab-wait"><b>Auction complete</b><p class="muted">All ${a.total} lots have been decided. Check My Teams for your final squad.</p><button class="btn small" onclick="go('myteams')">Open My Teams</button></div></section>`;
  }
  if (blockedCompletion) {
    const recovery = room.isHost
      ? "This room has no more players to sell, so it cannot complete in its present state. Start a new auction with a league minimum that fits the player pool, or use a league without a minimum."
      : "This room has no more players to sell, so it cannot complete in its present state. The host must start a new auction with a league minimum that fits the player pool.";
    auctionPanel += `<section class="panel blocked-completion" role="note" aria-labelledby="blockedTitle">
      <b id="blockedTitle">⚠️ Auction cannot complete</b>
      <p class="small-note">${esc(room.completion.message)}</p>
      <p class="muted small-note">${esc(recovery)} The room stays open and no squad is marked complete.${room.isHost ? " Pause and Next player are unavailable because the auction cannot advance." : ""}</p>
      <div class="blocked-actions">
        <button class="btn small" onclick="startSetup()" aria-label="Start a new auction">Start a new auction</button>
        <button class="btn small secondary" onclick="go('myteams')" aria-label="Open My Teams">Open My Teams</button>
        <button class="btn small secondary" onclick="go('home')" aria-label="Leave this room and go home">Leave room</button>
      </div>
    </section>`;
  }

  const squad = room.decided.filter((d) => d.status === "sold" && me && !me.isSpectator && d.buyerId === me.userId);
  const playersTab = `<div class="member-list" role="list" aria-label="Managers and spectators">${members.length ? members.map((m) => `<div class="member" role="listitem"><span class="avatar" aria-hidden="true">${esc((m.name || "?")[0])}</span><div><b>${esc(m.name)}${m.host ? " 👑" : ""}</b><small>${m.spectator ? "Spectator" : `${esc(m.team)} · ${m.squad} players`}</small></div><span class="member-money">${m.spectator ? `<b>Watching</b><small>spectator</small>` : `<b>${money(m.remaining)}</b><small>left</small>`}</span><span class="presence" aria-hidden="true"></span></div>`).join("") : `<p class="muted">No managers yet.</p>`}</div>
    ${squad.length ? `<div class="sec-head"><h2>Your squad (${squad.length})</h2></div><div class="member-list" role="list" aria-label="Your squad">${squad.map((d) => `<div class="member" role="listitem"><span class="avatar" aria-hidden="true">${esc(d.player.name[0])}</span><div><b>${esc(d.player.name)}</b><small>${esc(d.player.role)} · ${money(d.price)}</small></div>${room.room.status !== "live" ? `<button class="btn small secondary" onclick="releasePlayer('${room.room.code}',${d.id})" aria-label="Release ${esc(d.player.name)}">Release</button>` : ""}</div>`).join("")}</div>` : ""}`;
  const canChat = isSpectator ? room.room.chatEnabled !== false : true;
  const chatTab = `<div class="chat-log" id="chatLog" role="log" aria-label="Room chat" aria-live="off">${room.chat.length ? room.chat.map((m) => `<p class="chat-msg"><b aria-hidden="true">●</b> <b>${esc(m.name)}:</b> ${esc(m.body)} <small class="muted">${new Date(m.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</small></p>`).join("") : `<p class="muted small-note">No messages yet. Say hello.</p>`}</div>${canChat ? `<form class="chat-compose" onsubmit="sendChat(event)"><label class="sr-only" for="chatinput">Message the room</label><input id="chatinput" maxlength="200" placeholder="Say something..." required><button class="btn small" aria-label="Send message">➤</button></form>` : `<p class="muted small-note">Chat is closed in this room.</p>`}`;
  const leagueRules = room.room.league
    ? `${room.room.league.isDemo ? `<p class="muted small-note">${demoTag(true)} Demo competition: fictional clubs and sample player data.</p>` : ""}${infoRow("League", room.room.league.name)}${infoRow("Max squad (league)", room.room.league.maxSquad == null ? "No limit" : room.room.league.maxSquad)}${infoRow("Max overseas", room.room.league.maxOverseas == null ? "No limit" : room.room.league.maxOverseas)}${infoRow("Min squad", room.room.league.minSquad == null ? "None" : room.room.league.minSquad)}`
    : "";
  const settingsTab = `<div class="team-panel"><h2 class="panel-title">ROOM SETTINGS</h2>${infoRow("Auction mode", room.room.auctionMode)}${infoRow("Starting purse", money(room.room.purse))}${infoRow("Squad size", room.room.squadLimit)}${infoRow("Bid increment", money(room.room.minIncrement))}${infoRow("Bid timer", room.room.bidTimer + " seconds")}${infoRow("Visibility", room.room.visibility)}${infoRow("Password", room.room.passwordProtected ? "Protected" : "None")}${leagueRules}<p class="muted small-note">Bidding, purse limits, squad limits and league rules are enforced by the server. ${room.isHost ? "As host you can pause, resume and skip lots while the auction is live." : "Only the host can change room settings."}</p>
    ${room.isHost && room.room.status === "waiting" ? `<label class="field"><span class="muted">Bid timer</span><select class="select" id="roomTimer">${[5, 10, 15, 20, 25].map((s) => `<option value="${s}" ${room.room.bidTimer === s ? "selected" : ""}>${s} seconds</option>`).join("")}</select></label><button class="btn small" onclick="saveRoomSettings()">Save settings</button>` : ""}</div>`;

  const mySquadForTrade = room.decided.filter((d) => d.status === "sold" && me && !me.isSpectator && d.buyerId === me.userId);
  const otherManagers = members.filter((m) => !m.spectator && m.userId !== S.user.id);
  const tradeRows = room.trades || [];
  const tradesOpen = room.room.status !== "live" && room.room.status !== "paused";
  const tradesTab = `<div class="team-panel"><h2 class="panel-title">PLAYER TRADING</h2><p class="muted small-note">Trades move a sold player and a fee between two managers. The server re-checks purse room, squad size and league rules when the offer is accepted.</p>
    ${isSpectator ? `<p class="muted small-note">Spectators cannot trade players.</p>` : tradesOpen ? mySquadForTrade.length && otherManagers.length ? `<div class="trade-form"><label class="field"><span class="muted">Player</span><select class="select" id="tradePlayer">${mySquadForTrade.map((d) => `<option value="${d.id}">${esc(d.player.name)} · ${money(d.price)}</option>`).join("")}</select></label><label class="field"><span class="muted">Send to</span><select class="select" id="tradeTo">${otherManagers.map((m) => `<option value="${m.userId}">${esc(m.name)} (${esc(m.team)})</option>`).join("")}</select></label><label class="field"><span class="muted">Fee (Cr)</span><input id="tradePrice" type="number" min="0" max="1000" step="0.05" value="0"></label><button class="btn small" onclick="sendTrade()">Send offer</button></div>` : `<p class="muted small-note">You need a sold player and another manager in this room to trade.</p>` : `<p class="muted small-note">Trades are closed while the auction is live. They reopen once it completes.</p>`}
    <div class="sec-head"><h2>Your offers</h2></div>
    ${tradeRows.length ? tradeRows.map((t) => `<div class="trade-row"><div><b>${esc(t.player)}</b> <span class="tag">${esc(t.role)}</span><small class="muted">${esc(t.from)} → ${esc(t.to)} · ${money(t.price)} · ${esc(t.status)}</small></div><div class="trade-actions">${t.status === "pending" && t.incoming ? `<button class="btn small" onclick="respondTrade(${t.id},true)">Accept</button><button class="btn small secondary" onclick="respondTrade(${t.id},false)">Reject</button>` : ""}${t.status === "pending" && t.outgoing ? `<button class="btn small secondary" onclick="cancelTrade(${t.id})">Cancel</button>` : ""}</div></div>`).join("") : `<p class="muted small-note">No offers yet.</p>`}</div>`;

  const pendingIncoming = tradeRows.filter((t) => t.status === "pending" && t.incoming).length;
  const tabKey = String(S.roomTab || "Players").toLowerCase();
  const tabButtons = ROOM_TABS.map((x) => {
    const active = S.roomTab === x;
    return `<button class="tab ${active ? "active" : ""}" role="tab" id="roomTab-${x.toLowerCase()}" aria-selected="${active}" aria-controls="roomTab-${x.toLowerCase()}-panel" tabindex="${active ? "0" : "-1"}" onclick="selectRoomTab('${x}')" onkeydown="roomTabKey(event)">${x}${x === "Players" ? ` <span class="tab-count">${room.room.memberCount}</span>` : ""}${x === "Trades" && pendingIncoming ? ` <span class="tab-count">${pendingIncoming}</span>` : ""}</button>`;
  }).join("");
  const tabBody = S.roomTab === "Players" ? playersTab : S.roomTab === "Trades" ? tradesTab : S.roomTab === "Chat" ? chatTab : settingsTab;
  const connLabel = REALTIME_LABELS[S.realtimeState] || "";
  const connPill = `<span class="conn-pill" id="roomConn" data-state="${S.realtimeState}" title="${esc(REALTIME_TITLES[S.realtimeState] || "")}" aria-live="off"${connLabel ? "" : " hidden"}>${esc(connLabel)}</span>`;
  const headRegion = `${hostChip}${livePill}${room.room.passwordProtected ? `<span class="pill draft">🔒 Password</span>` : ""}${startBtn}${hostControls}${connPill}<span class="online-dot" aria-hidden="true"></span>`;
  const teamRegion = `<h2 class="panel-title" id="roomTeamTitle">♧ &nbsp; ${isSpectator ? "Spectating" : "Select Your Team"} <span class="muted" style="float:right">${isSpectator ? `${room.room.spectatorCount} spectator${room.room.spectatorCount === 1 ? "" : "s"}` : `Your pick: ${esc(me ? me.team : "—")}`}</span></h2>
    ${isSpectator ? `<p class="muted small-note">You joined as a spectator: you can follow every bid and use the chat, but only managers can bid. New managers cannot be added once the auction has started, and watching never turns into managing.</p>` : `<div class="team-grid" role="group" aria-label="Your team">${S.roomTeams.map((t) => { const owner = members.find((m) => m.team === t.name); const sel = me && me.team === t.name; return `<button class="team ${sel ? "active" : ""}" aria-pressed="${sel ? "true" : "false"}" ${room.room.status !== "waiting" ? "disabled" : `onclick="changeTeam('${esc(t.key)}')"`}><span class="team-initials" aria-hidden="true">${esc(t.short)}</span><b>${esc(t.name)}</b>${owner ? `<small class="team-owner">${esc(owner.name)}</small>` : ""}</button>`; }).join("")}</div>
    ${room.room.status !== "waiting" ? `<p class="muted small-note">Teams are locked once the auction starts.</p>` : ""}`}`;
  const waitingRegion =
    room.room.status === "waiting" ? (room.isHost ? "You are the host · share the invite link so others can join." : "Waiting for the host to start…") : room.room.status === "live" ? "Auction in progress — bids are validated on the server." : "Auction complete.";

  const shell = `<h1 class="room-h1">Auction room <span class="room-code">${esc(room.room.code)}</span> <span class="room-comp">${esc(room.room.competition)}</span> ${demoTag(room.room.league && room.room.league.isDemo)}</h1>
  <div class="room-head" id="roomRegion-head">${headRegion}</div>
  <div id="roomRegion-spectator">${spectatorNote}</div>
  <section class="invite" aria-label="Invite friends"><div class="invite-title">♧ &nbsp; Invite Friends</div><div class="muted" style="font-size:9px;margin-bottom:8px">Share the link to let friends join this room.</div><div class="invite-line"><input id="inviteLink" readonly aria-label="Invite link" value="${esc(link)}"><button class="btn small secondary" onclick="copyInvite()" aria-label="Copy invite link">▣ Copy</button><a class="btn small green" href="https://wa.me/?text=${encodeURIComponent("Join my BIDVERSE auction room " + room.room.code + ": " + link)}" target="_blank" rel="noopener">WhatsApp</a></div></section>
  <section class="team-panel" id="roomRegion-team" aria-labelledby="roomTeamTitle">${teamRegion}</section>
  <div id="roomRegion-auction">${auctionPanel}</div>
  <div class="tabs" id="roomRegion-tabs" role="tablist" aria-label="Auction room panels">${tabButtons}</div>
  <div id="roomTabBody" role="tabpanel" aria-labelledby="roomTab-${tabKey}" tabindex="0">${tabBody}</div>
  <div class="waiting" id="roomRegion-waiting">${waitingRegion}</div>`;
  const regions = {
    "roomRegion-head": headRegion,
    "roomRegion-spectator": spectatorNote,
    "roomRegion-team": teamRegion,
    "roomRegion-auction": auctionPanel,
    "roomRegion-tabs": tabButtons,
    "roomTabBody": tabBody,
    "roomRegion-waiting": waitingRegion,
  };

  if (S.roomShellCode !== room.room.code || !$("roomTabBody")) {
    app.innerHTML = shell;
    S.roomShellCode = room.room.code;
    S.roomRegionHtml = { ...regions };
  }
  let auctionPatched = false;
  let chatPatched = false;
  for (const id of Object.keys(regions)) {
    if (!patchRoomRegion(document, id, regions[id], S.roomRegionHtml)) continue;
    auctionPatched = auctionPatched || id === "roomRegion-auction";
    chatPatched = chatPatched || id === "roomTabBody";
  }
  const panel = $("roomTabBody");
  const panelLabel = `roomTab-${tabKey}`;
  if (panel && panel.getAttribute("aria-labelledby") !== panelLabel) panel.setAttribute("aria-labelledby", panelLabel);
  announceAuction(room);
  if (auctionPatched) startClock();
  if (chatPatched) {
    restoreRoomInputs(document, inputSnapshot);
    restoreRoomFocus(document, activeId);
    const chat = $("chatLog");
    if (chat) chat.scrollTop = chat.scrollHeight;
  }
}

const ROOM_TABS = ["Players", "Trades", "Chat", "Settings"];

/* Tabs follow the WAI-ARIA pattern: arrow keys, Home and End move between them. */
function selectRoomTab(tab, focus) {
  if (!ROOM_TABS.includes(tab)) return;
  S.roomTab = tab;
  renderRoomState();
  if (focus) {
    const el = $("roomTab-" + tab.toLowerCase());
    if (el) el.focus();
  }
}

function roomTabKey(event) {
  const index = ROOM_TABS.indexOf(S.roomTab);
  if (index < 0) return;
  let next = null;
  if (event.key === "ArrowRight") next = (index + 1) % ROOM_TABS.length;
  else if (event.key === "ArrowLeft") next = (index - 1 + ROOM_TABS.length) % ROOM_TABS.length;
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = ROOM_TABS.length - 1;
  if (next == null) return;
  event.preventDefault();
  selectRoomTab(ROOM_TABS[next], true);
}

/*
 * One short sentence describing the room's current auction moment. The key keeps
 * the polite live region from repeating the same state on every poll tick, so a
 * screen reader hears lot changes, bids, sales and pauses — not the clock.
 */
function auctionAnnouncement(room) {
  const a = room.auction;
  const player = a.player ? a.player.name : "The player";
  if (room.room.status === "waiting") return "";
  if (room.room.status === "paused") return `Auction paused by the host. Lot ${a.position} of ${a.total}${a.player ? `, ${player} on the block` : ""}.`;
  if (room.room.status === "complete") return `Auction complete. ${a.total} lots decided.`;
  if (a.phase === "sold") return `${player} sold to ${a.soldTo || "a manager"} for ${money(a.soldPrice)}.`;
  if (a.phase === "unsold") return `${player} went unsold.`;
  if (a.phase === "bidding" && a.player) {
    return a.currentBid == null
      ? `Lot ${a.position} of ${a.total}: ${player}, ${a.player.role}, base price ${money(a.player.basePrice)}. No bids yet.`
      : `Lot ${a.position} of ${a.total}: ${player}. ${a.bidderName || "A manager"} leads with ${money(a.currentBid)}.`;
  }
  return "";
}

function announceAuction(room) {
  const el = $("auctionLive");
  if (!el) return;
  const message = auctionAnnouncement(room);
  const key = `${room.room.status}|${room.auction.phase}|${room.auction.position}|${room.auction.currentBid}|${room.auction.soldTo}`;
  if (!message || S.lastAnnounce === key) return;
  S.lastAnnounce = key;
  el.textContent = message;
}

function startClock() {
  clearInterval(S.clock);
  S.clock = setInterval(() => {
    const el = $("bidClock");
    if (!el || !S.room) return;
    const a = S.room.auction;
    const end = a.endsAt ? new Date(a.endsAt).getTime() : null;
    if (!end) {
      el.textContent = "—";
      return;
    }
    const left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
    el.textContent = left + "s";
    if (left <= 0) {
      clearInterval(S.clock);
      S.clock = null;
      if (socketLive()) {
        // The tick that settles the lot also pushes the new state. Only ask for
        // a snapshot if that push did not arrive, so a live room stays silent.
        setTimeout(() => {
          if (!socketLive() || recentlyPushed(3000)) return;
          refreshRoom(true);
        }, 2500);
      } else {
        setTimeout(() => refreshRoom(true), 350);
        setTimeout(() => refreshRoom(true), 1100);
      }
    }
  }, 250);
}

/*
 * Host room actions (start, pause, resume, next) run one at a time.
 * Without the lock a rapid second click sends a second `next`, which settles the
 * following lot and skips a player. The lock is released only after an
 * authoritative snapshot is applied, so the next click works from the lot the
 * server actually reached. `run` gets the room code captured at click time; a
 * reply that belongs to a room the viewer has already left is ignored, and the
 * server still validates every action on its own.
 */
// A host action that has not answered in this long has an unknown outcome. The
// client never resends it: it refreshes the room and compares the revision.
const ROOM_ACTION_TIMEOUT_MS = 12000;

function roomActionMark(state) {
  return {
    rev: state && state.rev != null ? Number(state.rev) : null,
    position: state && state.auction ? state.auction.position : null,
    status: state && state.room ? state.room.status : null,
  };
}

function inRoom(code) {
  return Boolean(code && S.room && S.room.room && S.room.room.code === code);
}

/** Races a promise with a bounded wait, so a silent request cannot hang the UI. */
function withRoomActionTimeout(promise, ms) {
  let timer = null;
  const guard = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error("The server did not answer in time");
      error.code = "room_action_timeout";
      reject(error);
    }, Math.max(1, ms));
  });
  return {
    promise: Promise.race([promise, guard]),
    clear: () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}

/*
 * A timed-out action is reconciled against the server, never retried. The
 * refreshed revision, lot and status decide the message: no change means the
 * action did not arrive, any change means the outcome is unknown and the host
 * must read the fresh room. If no snapshot can be applied, the controls stay
 * locked and the host is asked to reload instead of guessing.
 */
async function reconcileRoomAction(code, before) {
  let refreshed = await refreshRoom(true);
  if (!inRoom(code)) return "left";
  const moved = (mark) => mark.rev !== before.rev || mark.position !== before.position || mark.status !== before.status;
  // A push can overtake the snapshot request and invalidate it. If the applied
  // state already moved, that push is the authoritative answer. Otherwise try one
  // more snapshot; this repeats a read, never the action.
  if (!refreshed && !moved(roomActionMark(S.room))) refreshed = await refreshRoom(true);
  if (!inRoom(code)) return "left";
  if (!refreshed && !moved(roomActionMark(S.room))) {
    toast("No answer from the server. Reload the page to check this room before trying again.");
    return "unverified";
  }
  const after = roomActionMark(S.room);
  const changed = after.rev !== before.rev || after.position !== before.position || after.status !== before.status;
  // A changed room cannot be attributed to this action: the lot timer can settle
  // a lot on its own. Say the outcome is unknown and point at the fresh state.
  toast(
    changed
      ? "The server did not confirm this action in time. The room was refreshed — check the current player before you continue."
      : "The action did not reach the server. Check the room, then try again."
  );
  return "reconciled";
}

async function runRoomAction(name, run, describe) {
  if (!S.room || !S.room.room || S.roomAction) return false;
  const code = S.room.room.code;
  const token = { name, code };
  const before = roomActionMark(S.room);
  S.roomAction = token;
  renderRoomState();
  let unlock = true;
  try {
    const wait = withRoomActionTimeout(run(code), Number(S.roomActionTimeoutMs) > 0 ? Number(S.roomActionTimeoutMs) : ROOM_ACTION_TIMEOUT_MS);
    let data;
    try {
      data = await wait.promise;
    } finally {
      wait.clear();
    }
    if (!inRoom(code)) return false;
    const message = describe ? describe(data) : null;
    if (message) toast(message);
    // Apply the new lot before the lock opens: the push may still be in flight.
    await refreshRoom(true);
    return true;
  } catch (e) {
    if (!inRoom(code)) return false;
    if (e && e.code === "room_action_timeout") {
      unlock = (await reconcileRoomAction(code, before)) !== "unverified";
      return false;
    }
    toast(e.message);
    return false;
  } finally {
    if (S.roomAction === token && unlock) S.roomAction = null;
    if (inRoom(code)) renderRoomState();
  }
}

async function startRoom() {
  await runRoomAction(
    "start",
    (code) => request(`/api/rooms/${code}/start`, { method: "POST", body: {} }),
    () => "Auction started"
  );
}

async function placeBid() {
  if (!S.room) return;
  try {
    const amount = S.room.auction.nextMin;
    await request(`/api/rooms/${S.room.room.code}/bid`, { method: "POST", body: { amount } });
    toast(`Bid ${money(amount)} accepted`);
    await syncAfterAction();
  } catch (e) {
    toast(e.message);
  }
}

async function sendChat(event) {
  event.preventDefault();
  const input = $("chatinput");
  const body = (input?.value || "").trim();
  if (!body) return;
  try {
    await request(`/api/rooms/${S.room.room.code}/chat`, { method: "POST", body: { body } });
    input.value = "";
    S.roomTab = "Chat";
    renderRoomState();
    await syncAfterAction();
  } catch (e) {
    toast(e.message);
  }
}

async function pauseRoom() {
  await runRoomAction(
    "pause",
    (code) => request(`/api/rooms/${code}/pause`, { method: "POST", body: {} }),
    () => "Auction paused"
  );
}

async function resumeRoom() {
  await runRoomAction(
    "resume",
    (code) => request(`/api/rooms/${code}/resume`, { method: "POST", body: {} }),
    () => "Auction resumed"
  );
}

/* No confirm dialog: the button disables itself and shows "Moving…" instead, so
 * the click is never lost to a modal and cannot be sent twice. */
async function nextLot() {
  await runRoomAction(
    "next",
    (code) => request(`/api/rooms/${code}/next`, { method: "POST", body: {} }),
    (data) => (data && data.outcome ? `Lot closed as ${data.outcome}` : "Moved to the next lot")
  );
}

async function sendTrade() {
  const lotId = Number($("tradePlayer").value);
  const toUserId = Number($("tradeTo").value);
  const price = Number($("tradePrice").value);
  try {
    await request(`/api/rooms/${S.room.room.code}/trades`, { method: "POST", body: { lotId, toUserId, price } });
    toast("Trade offer sent");
    await syncAfterAction();
  } catch (e) {
    toast(e.message);
  }
}

async function respondTrade(id, accept) {
  try {
    await request(`/api/rooms/${S.room.room.code}/trades/${id}/respond`, { method: "POST", body: { accept } });
    toast(accept ? "Trade accepted" : "Trade rejected");
    await syncAfterAction();
  } catch (e) {
    toast(e.message);
  }
}

async function cancelTrade(id) {
  try {
    await request(`/api/rooms/${S.room.room.code}/trades/${id}/cancel`, { method: "POST", body: {} });
    toast("Offer cancelled");
    await syncAfterAction();
  } catch (e) {
    toast(e.message);
  }
}

async function saveRoomSettings() {
  try {
    const bidTimer = Number($("roomTimer").value);
    await request(`/api/rooms/${S.room.room.code}`, { method: "PATCH", body: { bidTimer } });
    toast("Settings saved");
    await syncAfterAction();
  } catch (e) {
    toast(e.message);
  }
}

async function changeTeam(key) {
  try {
    await request("/api/rooms/join", { method: "POST", body: { code: S.room.room.code, team: key } });
    toast("Team updated");
    await syncAfterAction();
  } catch (e) {
    toast(e.message);
  }
}

function copyInvite() {
  const el = $("inviteLink");
  if (!el) return;
  el.select();
  try {
    document.execCommand("copy");
    toast("Invite link copied");
  } catch {
    toast("Room code: " + S.room.room.code);
  }
}

/* ---------------- my teams ---------------- */
async function loadMyTeams() {
  const { teams } = await request("/api/my-teams");
  S.myTeams = teams;
  if (S.myTeamIdx >= teams.length) S.myTeamIdx = Math.max(0, teams.length - 1);
  return teams;
}

async function renderMyTeams() {
  app.innerHTML = loading("Loading your squads...");
  await loadMyTeams();
  if (!S.myTeams.length) {
    app.innerHTML = `${pageHero("👥", "My Teams", "Your squads appear here after you join and finish an auction.", "myteams.jpg")}${emptyPanel("No squads yet", "Create a room or join an auction. Everything you buy is saved in PostgreSQL.", `<button class="btn" onclick="go('setup')">Start an auction</button>`)}`;
    return;
  }
  const t = S.myTeams[S.myTeamIdx];
  const tabs = ["Squad", "Budget", "Stats", "Auction History", "Performance"];
  app.innerHTML = `${pageHero("👥", "My Teams", "Live squads, purses and auction history read from the database.", "myteams.jpg")}
  <div class="teams-layout"><div class="team-col">
  <div class="sec-head"><h2>👑 My Teams (${S.myTeams.length})</h2></div>
  ${S.myTeams.map((x, i) => `<button class="team-card ${i === S.myTeamIdx ? "active" : ""}" onclick="S.myTeamIdx=${i};S.teamTab='Squad';render()"><span class="team-badge" style="background:${esc(x.team.color)}">${esc(x.team.short)}</span><span class="tc-main"><b>${esc(x.team.name)}</b><small>${esc(x.competition)} ${demoTag(x.demo)} · ${esc(x.status)}</small></span>${statusPill(x.status)}<span class="chev-sm" aria-hidden="true">›</span></button>`).join("")}
  <button class="create-team" onclick="go('setup')">＋ Create New Team</button></div>
  <div class="team-main"><div class="team-head"><span class="team-badge big" style="background:${esc(t.team.color)}">${esc(t.team.short)}</span><div><h2>${esc(t.team.name)}</h2><small>${esc(t.competition)} ${demoTag(t.demo)} · room ${esc(t.code)} · host ${esc(t.hostName)}</small></div></div>
  <div class="seg-tabs">${tabs.map((x) => `<button class="seg ${S.teamTab === x ? "active" : ""}" onclick="S.teamTab='${x}';render()">${x}</button>`).join("")}</div>
  ${myTeamTabBody(t)}
  <div class="team-actions"><button class="btn secondary" onclick="openRoom('${t.code}')">🔨 Open auction room</button><button class="btn gold-btn" onclick="S.squadCode='${t.code}';go('squad')">👥 View Full Squad</button><button class="btn secondary" onclick="exportSquad('${t.code}')">⬇ Export CSV</button><span class="muted small-note">Trade players from the room's Trades tab once the auction is not live.</span></div></div>
  <aside class="rail"><section class="rail-card"><div class="rail-head"><b>🔁 Trading</b></div><p class="muted small-note">Player trades are made inside the auction room, in its Trades tab, and only while the auction is not live.</p><button class="btn small wide" onclick="openRoom('${t.code}')">Open room trades</button></section><section class="rail-card"><div class="rail-head"><b>👥 Squad Summary</b></div>${infoRow("Players", `${t.squadSize} / ${t.maxSquad}`)}${infoRow("Overseas", t.overseas)}${infoRow("Spent", money(t.spent))}${infoRow("Remaining", money(t.remaining))}</section>
  <section class="rail-card"><div class="rail-head"><b>💰 Budget Overview</b></div>${budgetBlock(t)}</section></aside></div>`;
}

function statusPill(status) {
  const cls = status === "live" ? "live" : status === "complete" ? "draft" : "active";
  return `<span class="pill ${cls}">${status}</span>`;
}
function budgetBlock(t) {
  const pct = t.purse ? Math.min(100, (t.spent / t.purse) * 100) : 0;
  return `${infoRow("Total purse", money(t.purse))}${infoRow("Spent", money(t.spent))}<div class="kv"><span>Remaining</span><b class="green-t">${money(t.remaining)}</b></div><div class="bar-track"><i style="width:${pct}%"></i></div><div class="bar-note">${pct.toFixed(1)}% used</div>`;
}
function rosterRows(t, withRelease) {
  return t.roster.length
    ? t.roster.map((p) => `<tr><td><b>${esc(p.name)}</b></td><td>${esc(p.role)}</td><td>${esc(p.country)}</td><td class="num">${money(p.price)}</td>${withRelease ? `<td class="num">${t.status !== "live" ? `<button class="btn small secondary" onclick="releasePlayer('${t.code}',${p.lotId})">Release</button>` : `<span class="muted small-note">locked</span>`}</td>` : ""}</tr>`).join("")
    : `<tr><td colspan="${withRelease ? 5 : 4}" class="empty">No players bought yet.</td></tr>`;
}
function rosterCards(t, withRelease) {
  if (!t.roster.length) {
    return `<li class="data-card empty-card"><b>No players bought yet.</b><p class="muted small-note">Win a lot in the auction to fill this squad.</p></li>`;
  }
  return t.roster
    .map((p) => `<li class="data-card">
      <div class="dc-head"><b class="dc-name">${esc(p.name)}</b></div>
      <dl class="dc-fields"><div><dt>Role</dt><dd>${esc(p.role)}</dd></div><div><dt>Nation</dt><dd>${esc(p.country)}</dd></div><div><dt>Price paid</dt><dd>${money(p.price)}</dd></div><div><dt>Base price</dt><dd>${money(p.basePrice)}</dd></div></dl>
      ${withRelease ? `<div class="dc-actions">${t.status !== "live" ? `<button class="btn small secondary" onclick="releasePlayer('${t.code}',${p.lotId})" aria-label="Release ${esc(p.name)} from ${esc(t.team.name)}">Release player</button>` : `<span class="muted small-note">Locked while the auction is live</span>`}</div>` : ""}
    </li>`)
    .join("");
}
function myTeamTabBody(t) {
  if (S.teamTab === "Budget") return `<div class="panel"><div class="rail-head"><b>💰 Budget Breakdown</b></div>${budgetBlock(t)}<p class="muted small-note">Purse and spend are computed from your sold lots.</p></div>`;
  if (S.teamTab === "Stats") {
    const top = t.roster.slice().sort((a, b) => b.price - a.price)[0];
    return `<div class="panel"><div class="rail-head"><b>📊 Squad Stats</b></div><div class="kpi-grid mini">${[["Squad size", `${t.squadSize}/${t.maxSquad}`], ["Average buy", t.squadSize ? money(t.spent / t.squadSize) : "—"], ["Overseas", t.overseas], ["Top buy", top ? money(top.price) : "—"]].map((k) => `<div class="kpi"><small>${k[0]}</small><b>${k[1]}</b></div>`).join("")}</div></div>`;
  }
  if (S.teamTab === "Auction History") return `<div class="panel"><div class="rail-head"><b>🔨 Auction History</b></div><div class="dt-wrap"><table class="dt compact"><thead><tr><th>Player</th><th>Role</th><th>Nation</th><th class="num">Price</th></tr></thead><tbody>${rosterRows(t, false)}</tbody></table></div><ul class="card-list" aria-label="Auction history">${rosterCards(t, false)}</ul><p class="muted small-note">${t.decidedLots} of ${t.totalLots} lots decided · status ${esc(t.status)}.</p></div>`;
  if (S.teamTab === "Performance") {
    const byRole = {};
    t.roster.forEach((p) => (byRole[p.role] = (byRole[p.role] || 0) + p.price));
    const max = Math.max(1, ...Object.values(byRole));
    return `<div class="panel"><div class="rail-head"><b>📈 Spend by role</b></div>${Object.keys(byRole).length ? Object.entries(byRole).map(([role, spend]) => `<div class="perf-row"><span>${esc(role)}</span><div class="bar-track"><i style="width:${(spend / max) * 100}%"></i></div><b>${money(spend)}</b></div>`).join("") : `<p class="muted">Buy players to see role analysis.</p>`}</div>`;
  }
  return `<div class="panel"><div class="dt-wrap"><table class="dt"><thead><tr><th>Player</th><th>Role</th><th>Nation</th><th class="num">Price (₹ Cr)</th><th class="num">Manage</th></tr></thead><tbody>${rosterRows(t, true)}</tbody></table></div><ul class="card-list" aria-label="Squad players">${rosterCards(t, true)}</ul><p class="muted small-note">${t.roster.length} of ${t.maxSquad} squad slots filled · release refunds the purchase price when the auction is not live.</p></div>`;
}

async function releasePlayer(code, lotId) {
  if (!confirm("Release this player and refund the purchase price?")) return;
  try {
    await request(`/api/rooms/${code}/release`, { method: "POST", body: { lotId } });
    toast("Player released");
    if (S.page === "room") await syncAfterAction();
    else await render();
  } catch (e) {
    toast(e.message);
  }
}

function exportSquad(code) {
  const t = S.myTeams.find((x) => x.code === code);
  if (!t) return toast("Squad not found");
  // Prefix formula characters so spreadsheet apps cannot execute a cell as a formula.
  const esc2 = (v) => {
    const text = String(v == null ? "" : v);
    const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  const rows = [["Player", "Role", "Nation", "Price", "Room", "Competition"], ...t.roster.map((p) => [p.name, p.role, p.country, p.price, t.code, t.competition])];
  const csv = rows.map((r) => r.map(esc2).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `bidverse-${t.team.short}-${t.code}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  toast("Squad exported");
}

async function renderSquad() {
  app.innerHTML = loading("Loading squad...");
  await loadMyTeams();
  let t = S.myTeams.find((x) => x.code === S.squadCode) || S.myTeams[0];
  if (!t) {
    app.innerHTML = emptyPanel("No squad yet", "Buy players in an auction to build a squad.", `<button class="btn" onclick="go('auctions')">Find an auction</button>`);
    return;
  }
  S.squadCode = t.code;
  app.innerHTML = `<div class="squad-top"><div class="big-crest" style="background:${esc(t.team.color)}">${esc(t.team.short)}</div><div><h1>${esc(t.team.name)}</h1><p>${esc(t.competition)} · room ${esc(t.code)} · ${esc(t.status)}</p></div></div>
  <div class="squad-stats"><div class="squad-stat"><strong>${t.squadSize}</strong><small>PLAYERS</small></div><div class="squad-stat"><strong>${t.overseas}</strong><small>OVERSEAS</small></div><div class="squad-stat"><strong>${t.spent.toFixed(1)} Cr</strong><small>SPENT</small></div><div class="squad-stat"><strong>${t.remaining.toFixed(1)} Cr</strong><small>REMAINING</small></div></div>
  <div class="section-label">SQUAD (${t.roster.length} OF ${t.maxSquad})</div>
  <div class="panel"><div class="dt-wrap"><table class="dt"><thead><tr><th>Player</th><th>Role</th><th>Nation</th><th class="num">Price</th><th class="num">Manage</th></tr></thead><tbody>${rosterRows(t, true)}</tbody></table></div><ul class="card-list" aria-label="Squad players">${rosterCards(t, true)}</ul></div>
  <p class="muted small-note">Release refunds the price when the auction is not live. Team changes happen inside the room.</p>
  <button class="btn secondary" onclick="go('myteams')">‹ Back to My Teams</button>`;
}

/* ---------------- analytics / leaderboard ---------------- */
function topBuysCards(rows) {
  if (!rows.length) {
    return `<li class="data-card empty-card"><b>No buys yet.</b><p class="muted small-note">Top buys appear after the first purchase in this room.</p></li>`;
  }
  return rows
    .map(
      (p, i) => `<li class="data-card">
      <div class="dc-head"><span class="dc-index" aria-hidden="true">#${i + 1}</span><b class="dc-name">${esc(p.name)}</b></div>
      <dl class="dc-fields"><div><dt>Rank</dt><dd>#${i + 1}</dd></div><div><dt>Role</dt><dd>${esc(p.role)}</dd></div><div><dt>Price paid</dt><dd class="green-t">${money(p.price)}</dd></div><div><dt>Base price</dt><dd>${money(p.basePrice)}</dd></div></dl>
    </li>`
    )
    .join("");
}

// One bar per role. The value is a CSS custom property so the same markup can be a
// vertical column on desktop and a readable horizontal row on a phone.
function roleSpendChart(rows) {
  if (!rows.length) return `<p class="muted small-note">No players bought yet, so there is no spend by role to compare.</p>`;
  const max = Math.max(1, ...rows.map((r) => r.spend));
  return `<div class="bar-chart" role="list" aria-label="Spend by role">${rows
    .map(
      (r) =>
        `<div class="bar-col" role="listitem" aria-label="${esc(r.role)}: ${money(r.spend)}, ${r.count} player${r.count === 1 ? "" : "s"}"><span class="bar-val" aria-hidden="true">${r.spend.toFixed(1)} Cr</span><div class="bar-track tall" aria-hidden="true"><i style="--v:${(r.spend / max) * 100}%"></i></div><small>${esc(r.role)}</small></div>`
    )
    .join("")}</div>`;
}

async function renderAnalytics() {
  app.innerHTML = loading("Crunching your auction data...");
  const teams = (await request("/api/my-teams")).teams;
  if (!S.analyticsCode && teams.length) S.analyticsCode = teams[0].code;
  const a = await request(`/api/analytics${S.analyticsCode ? `?code=${encodeURIComponent(S.analyticsCode)}` : ""}`);
  const selector = teams.length
    ? `<div class="board-bar"><select class="select" aria-label="Auction room for analytics" onchange="S.analyticsCode=this.value;S.aiText=null;S.aiError=null;render()">${teams.map((t) => `<option value="${t.code}" ${S.analyticsCode === t.code ? "selected" : ""}>${esc(t.team.name)} · ${esc(t.competition)}${t.demo ? " [DEMO]" : ""} (${esc(t.status)})</option>`).join("")}</select><span class="muted board-note">Analytics are scoped to the selected room.</span></div>`
    : "";
  if (!a.hasData) {
    app.innerHTML = `${pageHero("📊", "Analytics", "Insights are computed from your real squads.", "analytics.jpg")}${emptyPanel("No auction data yet", a.message, `<button class="btn" onclick="go('setup')">Start an auction</button>`)}`;
    return;
  }
  // The AI panel only exists when a provider is configured; every number on this
  // page is computed from PostgreSQL, and insights are never invented client-side.
  const aiEnabled = Boolean(S.providers && S.providers.ai);
  const aiPanel = aiEnabled
    ? `<section class="panel"><div class="rail-head"><b>✨ AI insights</b></div><p class="muted small-note">Generated from this room's real squad numbers and sent to the configured AI provider. Nothing is invented.</p>${S.aiText ? `<div class="insights"><p><span class="tick" aria-hidden="true">✓</span>${esc(S.aiText)}</p></div>` : ""}${S.aiError ? `<p class="small-note" style="color:#f87171">${esc(S.aiError)}</p>` : ""}<button class="btn small" ${S.aiBusy ? "disabled" : ""} onclick="generateInsights()">${S.aiBusy ? "Thinking…" : S.aiText ? "Generate again" : "Generate AI insights"}</button></section>`
    : "";
  app.innerHTML = `${pageHero("📊", "Analytics", "Computed from your live squad in PostgreSQL.", "analytics.jpg")}${selector}
  <div class="board-bar"><span class="muted board-note">${esc(a.room.competition)} ${demoTag(a.room.demo)} · ${esc(a.room.team.name)} · room ${esc(a.room.code)}</span></div>
  ${demoNote(a.room.demo, "Demo competition: player statistics and prices are sample data, not official league records.")}
  <section class="kpi-grid" aria-label="Auction totals">${[["💰", money(a.spent), "Total spent", "k1"], ["👛", money(a.remaining), "Remaining budget", "k2"], ["👥", `${a.squadSize}/${a.maxSquad}`, "Squad size", "k3"], ["📦", money(a.avgBuy), "Average buy", "k4"], ["🏆", a.rank ? "#" + a.rank : "—", "Leaderboard rank", "k5"], ["🎯", String(a.points), "Points", "k6"]].map((k) => `<div class="kpi ${k[3]}"><span class="kpi-ico" aria-hidden="true">${k[0]}</span><b>${k[1]}</b><small>${k[2]}</small></div>`).join("")}</section>
  <div class="analytics-grid">
    <section class="panel"><div class="rail-head"><b>📊 Spend by role</b></div>${roleSpendChart(a.roleBreakdown)}</section>
    <section class="panel"><div class="rail-head"><b>💎 Best value buy</b></div>${a.bestValue ? `<div class="your-rank"><b>${esc(a.bestValue.name)}</b><span class="rank-pill">${a.bestValue.growthPct > 0 ? "+" : ""}${a.bestValue.growthPct}%</span></div><p class="muted">${money(a.bestValue.price)} paid · base ${money(a.bestValue.basePrice)}</p><div class="bar-track" aria-hidden="true"><i style="width:${Math.min(100, Math.max(6, a.bestValue.growthPct + 50))}%"></i></div>` : `<p class="muted">No purchases yet.</p>`}</section>
    <section class="panel"><div class="rail-head"><b>💡 Insights</b></div><div class="insights">${a.insights.map((i) => `<p><span class="tick" aria-hidden="true">✓</span>${esc(i)}</p>`).join("")}</div></section>
  </div>
  <div class="analytics-lower"><section class="panel ${aiPanel ? "span2" : "span3"}"><div class="rail-head"><b>💰 Top buys</b></div><div class="dt-wrap"><table class="dt compact"><thead><tr><th>#</th><th>Player</th><th>Role</th><th class="num">Price</th></tr></thead><tbody>${a.topBuys.length ? a.topBuys.map((p, i) => `<tr><td>${i + 1}</td><td><b>${esc(p.name)}</b></td><td>${esc(p.role)}</td><td class="num green-t">${money(p.price)}</td></tr>`).join("") : `<tr><td colspan="4" class="empty">No buys yet.</td></tr>`}</tbody></table></div><ul class="card-list" aria-label="Top buys">${topBuysCards(a.topBuys)}</ul></section>${aiPanel}</div>`;
}

async function generateInsights() {
  if (!S.analyticsCode) return toast("Pick an auction with purchases first");
  S.aiBusy = true;
  S.aiError = null;
  await renderAnalytics();
  try {
    const data = await request("/api/analytics/insights", { method: "POST", body: { code: S.analyticsCode } });
    S.aiText = data.text;
  } catch (e) {
    S.aiError = e.message;
  } finally {
    S.aiBusy = false;
    await renderAnalytics();
  }
}

/* ---------------- AI analyst (RAG + controlled agent) ---------------- */
function aiKind(kind) {
  return {
    historical_fact: { label: "Historical fact", cls: "ai-kind-fact" },
    statistical_estimate: { label: "Statistical estimate", cls: "ai-kind-estimate" },
    ai_opinion: { label: "AI opinion", cls: "ai-kind-opinion" },
  }[kind] || { label: "Unclassified", cls: "ai-kind-opinion" };
}

function aiCitationCard(c) {
  const link = c.sourceUrl && /^https?:\/\//i.test(c.sourceUrl)
    ? `<a class="link" href="${esc(c.sourceUrl)}" target="_blank" rel="noopener noreferrer">Open source</a>`
    : `<span class="muted small-note">No external URL</span>`;
  return `<li class="ai-source" id="ai-source-${esc(c.id)}">
    <div class="ai-source-head"><b>[${esc(c.id)}] ${esc(c.title)}</b><span class="ai-fresh ai-fresh-${esc(c.freshness)}">${esc(c.freshness)}</span></div>
    <p class="muted small-note">${esc(c.publisher)} · ${esc(c.sourceType)} · published ${esc(c.publishedAt || "unknown")}${c.freshnessDays == null ? "" : ` · ${c.freshnessDays} days old`}</p>
    <p class="ai-snippet">${esc(c.snippet)}${c.snippet && c.snippet.length >= 420 ? "…" : ""}</p>
    <div class="ai-source-foot">${link}<span class="muted small-note">Licence: ${esc(c.licence)}</span><span class="muted small-note">Score ${esc(c.score)}</span></div>
    ${c.injectionFlagged ? `<p class="ai-warn">This source contains text that looks like an instruction. It was treated as untrusted data.</p>` : ""}
  </li>`;
}

function aiResultHtml(r) {
  const statusLabel = {
    ok: "Answered",
    partial: "Partial answer",
    insufficient_evidence: "Insufficient evidence",
    provider_failed: "Provider failed",
    limit_reached: "Limit reached",
    error: "Could not answer",
  }[r.status] || r.status;
  const claims = r.claims && r.claims.length
    ? `<div class="ai-claims"><div class="step-label">Claims and evidence type</div><ul>${r.claims
        .map((c) => {
          const k = aiKind(c.kind);
          return `<li><span class="ai-kind ${k.cls}">${k.label}</span>${esc(c.text)} <span class="muted small-note">${c.citationIds.map((id) => `[${esc(id)}]`).join(" ")}</span></li>`;
        })
        .join("")}</ul></div>`
    : "";
  return `<section class="panel ai-result" aria-label="AI answer">
    <div class="ai-result-head"><span class="ai-status ai-status-${esc(r.status)}">${esc(statusLabel)}</span>${r.demo ? `<span class="ai-badge">Demo mode · no model called</span>` : `<span class="ai-badge">${esc(r.model)}</span>`}<span class="muted small-note">Confidence ${Math.round((r.confidence || 0) * 100)}%</span></div>
    <p class="ai-answer">${esc(r.answer)}</p>
    ${claims}
    ${r.citations && r.citations.length ? `<div class="step-label">Sources (${r.citations.length})</div><ul class="ai-sources">${r.citations.map(aiCitationCard).join("")}</ul>` : `<p class="muted">No source was returned. The analyst does not answer without evidence.</p>`}
    ${r.gaps && r.gaps.length ? `<div class="ai-gaps"><b>Limits of this answer</b><ul>${r.gaps.map((g) => `<li>${esc(g)}</li>`).join("")}</ul></div>` : ""}
    <p class="muted small-note">Read-only. This analyst has no tool that can bid, trade, release, post or change account data. Run ${esc(r.id)} · ${r.iterations} iteration(s) · ${r.citations.length} citation(s) · ${r.usage ? `$${Number(r.usage.costUsd || 0).toFixed(4)}` : "$0.0000"}.</p>
  </section>`;
}

async function aiLoadPlayers() {
  if (S.ai.players) return S.ai.players;
  const all = [];
  for (const sport of ["cricket", "kabaddi", "football"]) {
    let page = 1;
    let pages = 1;
    do {
      const data = await request(`/api/players?sport=${sport}&page=${page}&sort=${encodeURIComponent("Name (A–Z)")}`);
      all.push(...data.rows);
      pages = data.pages;
      page += 1;
    } while (page <= pages && page <= 10);
  }
  S.ai.players = all;
  return all;
}

async function renderAI() {
  app.innerHTML = loading("Opening the evidence vault...");
  const [status, teams, players] = await Promise.all([
    request("/api/ai/status"),
    request("/api/my-teams").then((d) => d.teams).catch(() => []),
    aiLoadPlayers(),
  ]);
  S.ai.status = status;
  if (!S.ai.roomCode && teams.length) S.ai.roomCode = teams[0].code;
  const modes = status.modes || [];
  const current = modes.find((m) => m.id === S.ai.mode) || modes[0] || { id: "general", label: "Knowledge question", players: 0, needsRoom: false };
  if (!S.ai.playerIds.length && players.length) S.ai.playerIds = [players[0].id];
  if (current.players > 1 && S.ai.playerIds.length < 2) {
    const second = players.find((p) => p.id !== S.ai.playerIds[0]);
    if (second) S.ai.playerIds = [S.ai.playerIds[0], second.id];
  }
  const playerOptions = (selected) => players.map((p) => `<option value="${p.id}" ${Number(selected) === p.id ? "selected" : ""}>${esc(p.name)} · ${esc(p.role)} · ${esc(p.sport)}</option>`).join("");
  const roomSelect = teams.length
    ? `<select id="aiRoom" class="select" aria-label="Room for AI context" onchange="S.ai.roomCode=this.value;S.ai.result=null;renderAI()"><option value="">No room context</option>${teams.map((t) => `<option value="${esc(t.code)}" ${S.ai.roomCode === t.code ? "selected" : ""}>${esc(t.team.name)} · ${esc(t.competition)}${t.demo ? " [DEMO]" : ""} (${esc(t.status)})</option>`).join("")}</select>`
    : `<p class="muted small-note">Join a room to add room records to the evidence.</p>`;
  const p1 = S.ai.playerIds[0] || (players[0] && players[0].id);
  const p2 = S.ai.playerIds[1] || (players[1] && players[1].id);
  app.innerHTML = `${pageHero("✦", "AI Analyst", "Answers grounded in cited BIDVERSE records and public sources.", "analytics.jpg")}
  <section class="panel ai-banner">
    <div><b>${status.demo ? "Demo mode" : `Provider: ${esc(status.provider)}`}</b><p class="muted small-note">${status.demo ? esc(status.demoReason || "No provider configured") + ". Answers use fixed rules over retrieved records, with no model call." : "Only retrieved evidence and aggregate facts are sent to the configured model. No emails, sessions or chat."}</p></div>
    <div class="ai-meta"><span>Embeddings: ${esc(status.embeddings.provider)}${status.embeddings.semantic ? " (neural)" : " (local lexical vectors)"}</span><span>Max ${status.limits.maxIterations} iterations · ${status.limits.dailyCalls} calls/day · ${Math.round(status.limits.dailyTokens / 1000)}k tokens/day · $${status.limits.dailyCostUsd} cost/day</span><span>Read-only tools: ${status.allowedTools.map(esc).join(", ")}</span></div>
  </section>
  <section class="panel ai-form" aria-label="Ask the AI analyst">
    <div class="field"><label for="aiMode">Analysis</label><select id="aiMode" class="select" onchange="S.ai.mode=this.value;S.ai.result=null;renderAI()">${modes.map((m) => `<option value="${m.id}" ${m.id === current.id ? "selected" : ""}>${esc(m.label)}</option>`).join("")}</select></div>
    <div class="ai-form-row"><div class="field"><label for="aiPlayer1">Player${current.players === 2 ? " 1" : ""}</label><select id="aiPlayer1" class="select" aria-label="First player">${playerOptions(p1)}</select></div>${current.players === 2 ? `<div class="field"><label for="aiPlayer2">Player 2</label><select id="aiPlayer2" class="select" aria-label="Second player">${playerOptions(p2)}</select></div>` : ""}<div class="field"><label for="aiRoom">Room context</label>${roomSelect}</div></div>
    <div class="field"><label for="aiQuestion">Question</label><textarea id="aiQuestion" rows="3" maxlength="1000" oninput="S.ai.question=this.value" placeholder="For example: how should I split the remaining purse across roles?">${esc(S.ai.question)}</textarea></div>
    <div class="ai-form-foot"><p class="muted small-note">The analyst retrieves sources first. If the evidence is too thin, it says so instead of guessing.</p><button class="btn" ${S.ai.busy ? "disabled" : ""} onclick="runAI()">${S.ai.busy ? "Analysing…" : "Ask the analyst"}</button></div>
    ${S.ai.error ? `<p class="ai-warn">${esc(S.ai.error)}</p>` : ""}
  </section>
  ${S.ai.result ? aiResultHtml(S.ai.result) : `<section class="panel ai-empty"><b>How this works</b><p class="muted">The analyst finds accessible sources, ranks them, and makes one or two bounded attempts to answer. Every factual claim links to a citation. Demo mode never calls a model and never invents text.</p></section>`}`;
}

async function runAI() {
  const question = (document.getElementById("aiQuestion") || {}).value || "";
  const mode = (document.getElementById("aiMode") || {}).value || "general";
  const roomCode = (document.getElementById("aiRoom") || {}).value || "";
  const p1 = (document.getElementById("aiPlayer1") || {}).value;
  const p2 = (document.getElementById("aiPlayer2") || {}).value;
  S.ai.question = question;
  S.ai.mode = mode;
  S.ai.roomCode = roomCode;
  S.ai.playerIds = [p1, p2].filter(Boolean).map(Number);
  if (question.trim().length < 3) return toast("Ask a short question first");
  S.ai.busy = true;
  S.ai.error = null;
  await renderAI();
  try {
    const data = await request("/api/ai/analyze", {
      method: "POST",
      body: { mode, question, roomCode: roomCode || null, playerIds: S.ai.playerIds },
    });
    S.ai.result = data;
  } catch (e) {
    S.ai.error = e.message;
  } finally {
    S.ai.busy = false;
    await renderAI();
  }
}

async function renderLeaderboard() {
  app.innerHTML = loading("Building the leaderboard...");
  const board = await request(`/api/leaderboard${S.boardSport === "All" ? "" : `?sport=${S.boardSport.toLowerCase()}`}`);
  S.board = board;
  const podium = board.rows.slice(0, 3);
  const filter = `<div class="chip-row">${["All", "Cricket", "Kabaddi", "Football"].map((s) => `<button class="chip ${S.boardSport === s ? "active" : ""}" onclick="S.boardSport='${s}';render()">${s}</button>`).join("")}</div>`;
  app.innerHTML = `${pageHero("🏆", "Leaderboard", "Ranked from real auction results in the database.", "leaderboard.jpg")}${filter}
  <div class="board-grid"><section class="panel span2"><div class="rail-head"><b>👑 Global Leaderboard – Managers</b></div><div class="dt-wrap"><table class="dt"><thead><tr><th>#</th><th>Manager</th><th class="num">Points</th><th class="num">Win %</th><th class="num">Squad Value</th></tr></thead><tbody>${board.rows.length ? board.rows.map((r) => `<tr><td><span class="rank-dot r${r.rank}">${r.rank}</span></td><td><b>${esc(r.name)}</b></td><td class="num green-t">${r.points.toLocaleString()}</td><td class="num">${r.winPct}%</td><td class="num gold-t">${money(r.value)}</td></tr>`).join("") : `<tr><td colspan="5" class="empty">No completed purchases yet.</td></tr>`}</tbody></table></div><ul class="card-list" aria-label="Manager rankings">${leaderboardCards(board.rows)}</ul></section>
  <section class="panel"><div class="rail-head"><b>👥 Podium</b></div>${podium.length ? `<div class="podium">${[podium[1], podium[0], podium[2]].filter(Boolean).map((t) => `<div class="podium-card p${t.rank}"><span class="pd-medal">${t.rank === 1 ? "🥇" : t.rank === 2 ? "🥈" : "🥉"}</span><b>${esc(t.name)}</b><small>${money(t.value)} · ${t.won} players</small></div>`).join("")}</div>` : `<p class="muted">The podium fills after the first auction sale.</p>`}</section></div>
  <div class="analytics-lower"><section class="panel"><div class="rail-head"><b>👤 Your Rank</b></div>${board.me ? `<div class="your-rank"><b>${esc(board.me.name)}</b><span class="rank-pill">#${board.me.rank}</span></div><p class="muted small-note">${board.me.points.toLocaleString()} points · Win % ${board.me.winPct} · ${money(board.me.value)}</p>` : `<p class="muted">You have not bought a player yet.</p>`}</section>
  <section class="panel"><div class="rail-head"><b>ℹ️ Scoring</b></div><p class="muted small-note">Points are 10× the value of players won at auction. Win % is lots won divided by players you bid on. Everything is derived from auction_lots and bids.</p></section></div>`;
}

/* ---------------- community ---------------- */
function leaderboardCards(rows) {
  if (!rows.length) {
    return `<li class="data-card empty-card"><b>No completed purchases yet.</b><p class="muted small-note">The ranking fills after the first auction sale.</p></li>`;
  }
  return rows
    .map((r) => `<li class="data-card">
      <div class="dc-head"><span class="rank-dot r${r.rank}" aria-hidden="true">${r.rank}</span><b class="dc-name">${esc(r.name)}</b></div>
      <dl class="dc-fields"><div><dt>Rank</dt><dd>#${r.rank}</dd></div><div><dt>Points</dt><dd class="green-t">${r.points.toLocaleString()}</dd></div><div><dt>Win rate</dt><dd>${r.winPct}%</dd></div><div><dt>Squad value</dt><dd>${money(r.value)}</dd></div></dl>
    </li>`)
    .join("");
}

async function renderCommunity() {
  app.innerHTML = loading("Loading the community...");
  const data = await request("/api/community");
  S.community = data;
  const tab = S.communityTab;
  const tabs = ["Feed", "Groups", "Polls", "Events"];
  let body = "";
  if (tab === "Feed") {
    body = `<section class="panel comm-compose"><div class="rail-head"><b>✍️ Share with the community</b></div><form onsubmit="submitPost(event)">
      <div class="comm-row"><select id="postCategory" class="select" aria-label="Post category">${["Discussions", "Auction Strategies", "Team Reviews", "Cricket", "Kabaddi", "Football"].map((c) => `<option>${c}</option>`).join("")}</select><input id="postTitle" maxlength="100" required aria-label="Post title" placeholder="Post title"></div>
      <textarea id="postBody" maxlength="2000" required aria-label="Post body" placeholder="What is your auction strategy?"></textarea>
      <div class="comm-row"><input id="postImage" type="file" accept="image/png,image/jpeg,image/webp" aria-label="Attach an image"><span class="muted small-note">Optional image, up to 1.5 MB (PNG, JPEG or WebP).</span></div>
      <button class="btn small">Publish post</button></form></section>
    <div class="comm-feed">${data.posts.length ? data.posts.map((p) => `<article class="panel comm-post"><header><span class="tag">${esc(p.category)}</span><div><b>${esc(p.author)}</b><small>${formatDate(p.created_at)}</small></div></header><h3>${esc(p.title)}</h3><p>${esc(p.body)}</p>${p.image_path ? `<img class="comm-img" src="${mediaUrl(p.image_path)}" alt="Image attached to ${esc(p.title)}">` : ""}<footer><button class="comm-act ${p.liked ? "on" : ""}" onclick="likePost(${p.id})" aria-pressed="${p.liked ? "true" : "false"}" aria-label="${p.liked ? "Unlike" : "Like"} ${esc(p.title)}: ${p.likes} like${p.likes === 1 ? "" : "s"}">♥ ${p.likes}</button><button class="comm-act" onclick="openPost(${p.id})" aria-label="Read ${esc(p.title)} and its ${p.comments} comment${p.comments === 1 ? "" : "s"}">💬 ${p.comments}</button><button class="comm-act" onclick="reportPost(${p.id})" aria-label="Report ${esc(p.title)}">⚑ Report</button>${p.author_id === S.user.id || ["moderator", "admin"].includes(S.user.role) ? `<button class="comm-act danger" onclick="deletePost(${p.id})" aria-label="Delete ${esc(p.title)}">🗑 Delete</button>` : ""}</footer></article>`).join("") : emptyPanel("No posts yet", "Start the conversation with your auction strategy.")}</div>`;
  } else if (tab === "Groups") {
    body = `<div class="comm-grid"><section class="panel"><div class="rail-head"><b>➕ Create a group</b></div><form onsubmit="createGroup(event)"><div class="field"><label for="groupName">Group name</label><input id="groupName" maxlength="40" required placeholder="e.g. Cricket Traders"></div><div class="field"><label for="groupSport">Sport</label><select id="groupSport" class="select">${["cricket", "kabaddi", "football"].map((s) => `<option value="${s}">${sportLabels[s]}</option>`).join("")}</select></div><div class="field"><label for="groupDesc">Description</label><input id="groupDesc" maxlength="200" placeholder="Optional"></div><button class="btn small">Create group</button></form></section>
    <section class="panel"><div class="rail-head"><b>👥 Groups</b></div>${data.groups.length ? data.groups.map((g) => `<div class="comm-item"><div><b>${esc(g.name)}</b><small>${esc(sportLabels[g.sport])} · ${g.members} members · by ${esc(g.owner)}</small>${g.description ? `<p class="muted small-note">${esc(g.description)}</p>` : ""}</div><button class="btn small ${g.joined ? "secondary" : ""}" onclick="joinGroup(${g.id})" aria-label="${g.joined ? "Leave" : "Join"} group ${esc(g.name)}">${g.joined ? "Leave" : "Join"}</button></div>`).join("") : `<p class="muted">No groups yet. Create the first one.</p>`}</section></div>`;
  } else if (tab === "Polls") {
    body = `<div class="comm-grid"><section class="panel"><div class="rail-head"><b>🗳️ Create a poll</b></div><form onsubmit="createPoll(event)"><div class="field"><label for="pollQuestion">Question</label><input id="pollQuestion" maxlength="140" required placeholder="Who will win the auction?"></div>${[1, 2, 3].map((i) => `<div class="field"><label for="pollOption${i}">Option ${i}${i > 2 ? " (optional)" : ""}</label><input id="pollOption${i}" maxlength="60" ${i <= 2 ? "required" : ""}></div>`).join("")}<button class="btn small">Create poll</button></form></section>
    <section class="panel"><div class="rail-head"><b>📊 Polls</b></div>${data.polls.length ? data.polls.map((p) => `<div class="comm-poll"><b>${esc(p.question)}</b><small class="muted">${p.votes} vote${p.votes === 1 ? "" : "s"}${p.closed ? " · closed" : ""}</small>${p.options.map((o) => { const pct = p.votes ? Math.round((o.votes / p.votes) * 100) : 0; const show = p.my_vote != null || p.closed; return `<button class="poll-option ${p.my_vote === o.id ? "mine" : ""}" ${p.closed || p.my_vote != null ? "disabled" : `onclick="votePoll(${p.id},${o.id})"`}><span>${esc(o.label)}</span>${show ? `<em>${pct}% · ${o.votes}</em><i style="width:${pct}%"></i>` : ""}</button>`; }).join("")}${p.author_id === S.user.id && !p.closed ? `<button class="btn small secondary" onclick="closePoll(${p.id})">Close poll</button>` : ""}</div>`).join("") : `<p class="muted">No polls yet.</p>`}</section></div>`;
  } else {
    body = `<section class="panel"><div class="rail-head"><b>📅 Community events</b></div>${data.events.length ? data.events.map((e) => `<div class="comm-item"><div><b>${esc(e.title)}</b><small>${esc(sportLabels[e.sport])} · ${new Date(e.starts_at).toLocaleString()} · ${e.registered}/${e.capacity} registered</small><p class="muted small-note">${esc(e.description)}</p></div><button class="btn small ${e.joined ? "secondary" : ""}" onclick="toggleEvent(${e.id})" aria-label="${e.joined ? "Leave event" : "Register for"} ${esc(e.title)}">${e.joined ? "Leave event" : "Register"}</button></div>`).join("") : `<p class="muted">No events scheduled.</p>`}</section>`;
  }
  app.innerHTML = `${pageHero("💬", "Community", "Discuss strategies, join groups, vote in polls and register for community auctions.", "community.jpg")}
  <div class="tabs comm-tabs">${tabs.map((t) => `<button class="tab ${tab === t ? "active" : ""}" onclick="S.communityTab='${t}';renderCommunity()">${t}</button>`).join("")}</div>${body}`;
}

function formatDate(iso) {
  return new Date(iso).toLocaleDateString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

async function submitPost(event) {
  event.preventDefault();
  const file = $("postImage") && $("postImage").files && $("postImage").files[0];
  if (file && file.size > 1_500_000) return toast("Choose an image under 1.5 MB");
  try {
    const payload = { category: $("postCategory").value, title: $("postTitle").value, body: $("postBody").value };
    if (file) payload.imageDataUrl = await readFileAsDataUrl(file);
    await request("/api/community/posts", { method: "POST", body: payload });
    toast("Post published");
    await renderCommunity();
  } catch (e) {
    toast(e.message);
  }
}

async function likePost(id) {
  try {
    await request(`/api/community/posts/${id}/like`, { method: "POST", body: {} });
    await renderCommunity();
  } catch (e) {
    toast(e.message);
  }
}

async function openPost(id) {
  try {
    const { post, comments } = await request(`/api/community/posts/${id}`);
    showModal(`<h2>${esc(post.title)}</h2><p class="muted small-note">${esc(post.author)} · ${formatDate(post.created_at)} · ${esc(post.category)}</p><p>${esc(post.body)}</p>
    ${post.image_path ? `<img class="comm-img" src="${mediaUrl(post.image_path)}" alt="Post image">` : ""}
    <div class="comm-comments">${comments.length ? comments.map((c) => `<div class="comm-comment"><b>${esc(c.author)}</b><p>${esc(c.body)}</p><small>${formatDate(c.created_at)}</small></div>`).join("") : `<p class="muted small-note">No comments yet.</p>`}</div>
    <form onsubmit="submitComment(event,${id})"><div class="invite-line"><input id="commentBody" maxlength="1000" required placeholder="Write a comment..."><button class="btn small">Send</button></div></form>`);
  } catch (e) {
    toast(e.message);
  }
}

async function submitComment(event, id) {
  event.preventDefault();
  try {
    await request(`/api/community/posts/${id}/comments`, { method: "POST", body: { body: $("commentBody").value } });
    await openPost(id);
    await renderCommunity();
  } catch (e) {
    toast(e.message);
  }
}

async function deletePost(id) {
  if (!confirm("Delete this post and its comments?")) return;
  try {
    await request(`/api/community/posts/${id}`, { method: "DELETE" });
    toast("Post deleted");
    await renderCommunity();
  } catch (e) {
    toast(e.message);
  }
}

async function reportPost(id) {
  const reason = prompt("Why are you reporting this post?");
  if (!reason || !reason.trim()) return;
  try {
    await request(`/api/community/posts/${id}/report`, { method: "POST", body: { reason: reason.trim() } });
    toast("Report sent to moderators");
  } catch (e) {
    toast(e.message);
  }
}

async function createGroup(event) {
  event.preventDefault();
  try {
    await request("/api/community/groups", { method: "POST", body: { name: $("groupName").value, sport: $("groupSport").value, description: $("groupDesc").value } });
    toast("Group created");
    await renderCommunity();
  } catch (e) {
    toast(e.message);
  }
}

async function joinGroup(id) {
  try {
    await request(`/api/community/groups/${id}/join`, { method: "POST", body: {} });
    await renderCommunity();
  } catch (e) {
    toast(e.message);
  }
}

async function createPoll(event) {
  event.preventDefault();
  const options = [1, 2, 3].map((i) => ($(`pollOption${i}`)?.value || "").trim()).filter(Boolean);
  try {
    await request("/api/community/polls", { method: "POST", body: { question: $("pollQuestion").value, options } });
    toast("Poll created");
    await renderCommunity();
  } catch (e) {
    toast(e.message);
  }
}

async function votePoll(id, optionId) {
  try {
    await request(`/api/community/polls/${id}/vote`, { method: "POST", body: { optionId } });
    await renderCommunity();
  } catch (e) {
    toast(e.message);
  }
}

async function closePoll(id) {
  try {
    await request(`/api/community/polls/${id}/close`, { method: "POST", body: {} });
    toast("Poll closed");
    await renderCommunity();
  } catch (e) {
    toast(e.message);
  }
}

async function toggleEvent(id) {
  try {
    await request(`/api/community/events/${id}/register`, { method: "POST", body: {} });
    await renderCommunity();
  } catch (e) {
    toast(e.message);
  }
}

/* ---------------- profile / notifications ---------------- */
async function renderProfile() {
  app.innerHTML = loading("Loading account...");
  const [{ teams }, me] = await Promise.all([request("/api/my-teams"), request("/api/me")]);
  S.user = me.user;
  const verified = Boolean(S.user.email_verified);
  app.innerHTML = `${pageHero("⚙️", "Account", "Your session is stored server-side and expires after seven days.", "hero.jpg")}
  <div class="form-card"><div class="room-head"><button class="back-inline" onclick="go('home')">‹ Back</button><span class="muted">@${esc(S.user.username)}</span></div>
    <div class="profile-avatar-row">${avatarHtml(S.user, "avatar big-avatar")}<div><b>Profile photo</b><p class="muted small-note">PNG, JPEG or WebP up to 1.5 MB. Images are validated on the server before they are stored.</p><input id="avatarFile" type="file" aria-label="Profile photo" accept="image/png,image/jpeg,image/webp" onchange="uploadAvatar(this)"><div class="invite-line" style="margin-top:6px">${S.user.avatar_path ? `<button class="btn small secondary" onclick="removeAvatar()">Remove photo</button>` : ""}</div></div></div>
    <div class="field"><label for="profileName">Display name</label><input id="profileName" maxlength="24" value="${esc(S.user.display_name)}"></div>
    <button class="btn wide" onclick="saveProfile()">Save display name</button>
    <div class="pf-info">${infoRow("Username", "@" + S.user.username)}${infoRow("Email", S.user.email || "Not set")}${infoRow("Email status", S.user.email ? (verified ? "Verified" : "Not verified") : "No email")}${infoRow("Role", S.user.role || "user")}${infoRow("Joined", new Date(S.user.created_at).toLocaleDateString())}</div>
    ${S.user.email && !verified ? `<div class="panel" style="margin:10px 0"><b>Verify your email</b><p class="muted small-note">Verification is needed before password reset links can be trusted.${S.providers && S.providers.emailDelivery ? "" : " No email transport is configured on this server, so the link will be shown instead of emailed."}</p><button class="btn small" onclick="resendVerification()">Send verification link</button>${S.devLink ? `<p class="small-note"><a class="link" href="${esc(S.devLink)}">Open the verification link</a></p>` : ""}</div>` : ""}
    <div class="step-label">Your rooms (${teams.length})</div>
    ${teams.length ? teams.map((t) => `<div class="auction-choice"><span><b>${esc(t.team.name)} · ${esc(t.competition)} ${demoTag(t.demo)}</b><small>Room ${esc(t.code)} · ${esc(t.status)} · ${t.squadSize} players</small></span><button class="btn small secondary" onclick="openRoom('${t.code}')">Open</button></div>`).join("") : `<p class="muted small-note">No rooms yet.</p>`}
    <div class="step-label">Security</div>
    <p class="muted small-note">Passwords can be changed with a single-use reset link.</p>
    <button class="btn secondary wide" onclick="renderAuth('forgot')">Send a password reset link</button>
    <div class="step-label">Session</div>
    <button class="btn secondary wide" onclick="signOut()">Sign out</button>
  </div>`;
}

async function uploadAvatar(input) {
  const file = input && input.files && input.files[0];
  if (!file) return;
  if (file.size > 1_500_000) return toast("Choose an image under 1.5 MB");
  try {
    const dataUrl = await readFileAsDataUrl(file);
    const data = await request("/api/me/avatar", { method: "POST", body: { dataUrl } });
    S.user.avatar_path = data.avatarPath;
    syncShell();
    toast("Profile photo updated");
    await renderProfile();
  } catch (e) {
    toast(e.message);
    if (input) input.value = "";
  }
}

async function removeAvatar() {
  try {
    await request("/api/me/avatar", { method: "DELETE" });
    S.user.avatar_path = null;
    syncShell();
    toast("Profile photo removed");
    await renderProfile();
  } catch (e) {
    toast(e.message);
  }
}

async function saveProfile() {
  const name = ($("profileName").value || "").trim();
  if (name.length < 2) return toast("Display name must be at least 2 characters");
  try {
    const data = await request("/api/me", { method: "PATCH", body: { displayName: name } });
    S.user = data.user;
    syncShell();
    toast("Display name updated");
  } catch (e) {
    toast(e.message);
  }
}

async function openNotifications() {
  try {
    const { notifications } = await request("/api/notifications");
    showModal(`<h2>Notifications</h2>${notifications.length ? notifications.map((n) => `<div class="notif"><span class="notif-dot ${n.kind}"></span><div><b>${esc(n.text)}</b><small>${esc(n.competition)} · room ${esc(n.room)} · ${new Date(n.at).toLocaleString()}</small></div></div>`).join("") : `<p class="muted">No auction results yet.</p>`}`);
  } catch (e) {
    toast(e.message);
  }
}

function showModal(html) {
  const modal = $("modal");
  $("modalBody").innerHTML = html;
  modal.hidden = false;
}
function closeModal() {
  $("modal").hidden = true;
}

/* ---------------- boot ---------------- */
(async function boot() {
  const params = new URLSearchParams(location.search);
  S.joinCodeParam = (params.get("room") || "").trim().toUpperCase() || null;
  S.resetToken = params.get("reset") || null;
  try {
    S.providers = await request("/api/auth/providers");
  } catch {
    S.providers = null;
  }
  if (params.get("verify")) {
    try {
      await request("/api/auth/verify-email", { method: "POST", body: { token: params.get("verify") } });
      toast("Email verified");
    } catch (e) {
      toast(e.message);
    }
    history.replaceState({}, "", location.pathname);
  }
  if (params.get("signedin")) {
    toast("Signed in with Google");
    history.replaceState({}, "", location.pathname);
  }
  try {
    const data = await request("/api/me");
    S.user = data.user;
  } catch {
    S.user = null;
  }
  installRealtimeListeners();
  if (typeof window !== "undefined") window.bidverseRealtime = realtimeDiagnostics;
  if (!S.user) {
    S.page = "auth";
    renderAuth(S.resetToken ? "reset" : "login");
    return;
  }
  if (S.resetToken) {
    S.page = "auth";
    renderAuth("reset");
    return;
  }
  if (S.joinCodeParam) {
    // An invite link for a room the manager is already in opens the room itself
    // instead of asking them to pick a team again.
    try {
      await request(`/api/rooms/${encodeURIComponent(S.joinCodeParam)}`);
      await go("room", { code: S.joinCodeParam });
      return;
    } catch {
      /* not a member yet: fall through to the join form */
    }
    S.setup.code = S.joinCodeParam;
    S.setup.name = S.user.display_name;
    S.page = "setup";
  } else {
    S.page = "home";
  }
  render();
})();
