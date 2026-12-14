"use strict";
const crypto = require("node:crypto");
const { ApiError, DUMMY_HASH, hashPassword, verifyPassword, createSession, destroySession, requireUser, currentUser } = require("./auth");
const state = require("./state");
const auctions = require("./auction");
const community = require("./community");
const trades = require("./trade");
const uploads = require("./uploads");
const ai = require("./ai");
const knowledge = require("./ai/knowledge");
const agent = require("./ai/agent");
const oauth = require("./oauth");
const tokens = require("./tokens");
const { sendMail } = require("./mailer");
const { config, absoluteUrl } = require("./config");
const limits = require("./ratelimit");
const { log } = require("./log");
const metrics = require("./metrics");
const { checkDatabase, poolStats } = require("./db");

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store" });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > 3_000_000) {
        reject(new ApiError(413, "Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new ApiError(400, "Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return;
  let host;
  try {
    host = new URL(origin).host;
  } catch {
    throw new ApiError(400, "Invalid origin");
  }
  // X-Forwarded-Host is attacker-controlled unless a trusted proxy sets it.
  const forwardedHost = config.trustProxy ? req.headers["x-forwarded-host"] : null;
  const allowed = [req.headers.host, forwardedHost, config.appOrigin]
    .filter(Boolean)
    .map((h) => {
      const value = String(h).split(",")[0].trim();
      try {
        return new URL(value).host;
      } catch {
        return value;
      }
    });
  // Reverse proxies can rewrite Host to a private address while forwarding the public Origin.
  const proxyHost = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|localhost|\[::1\])/.test(String(req.headers.host || ""));
  const originHostname = new URL(origin).hostname;
  // Preview-host trust is a development convenience and is disabled in production.
  const trustedPreview =
    !config.isProduction && origin.startsWith("https://") && (originHostname === "localhost" || originHostname.endsWith(".freebuff.site"));
  if (!allowed.includes(host) && !(proxyHost && trustedPreview)) {
    throw new ApiError(403, "Cross-origin request blocked");
  }
}



function validateUsername(value) {
  const username = String(value || "").trim().toLowerCase();
  if (!/^[a-z0-9_]{3,20}$/.test(username)) throw new ApiError(422, "Username must be 3-20 letters, numbers or underscores");
  return username;
}

function validateDisplayName(value) {
  const name = String(value || "").trim();
  if (name.length < 2 || name.length > 24) throw new ApiError(422, "Name must be 2-24 characters");
  return name;
}

function validatePassword(value) {
  const password = String(value || "");
  if (password.length < 8 || password.length > 100) throw new ApiError(422, "Password must be 8-100 characters");
  return password;
}

async function handleApi(pool, notify, req, res, url) {
  const path = url.pathname;
  const method = req.method;
  if (!path.startsWith("/api/")) return false;

  /*
   * Liveness: is the process able to answer HTTP? It deliberately does not
   * query PostgreSQL, so a temporary database outage never makes a restart
   * loop. Readiness is /api/ready, which does probe the database.
   */
  if (path === "/api/health" && (method === "GET" || method === "HEAD")) {
    const realtime = require("./realtime").busStatus();
    json(res, 200, {
      ok: true,
      status: "alive",
      instance: log.instance,
      uptimeSeconds: Math.round(process.uptime()),
      database: "postgresql",
      time: new Date().toISOString(),
      features: config.features,
      realtime: { channel: realtime.channel, listening: realtime.listening, websockets: true },
    });
    return true;
  }

  /*
   * Readiness: database connectivity plus the notification listener. The
   * database must answer (503 otherwise). A lost listener is reported as
   * degraded, not unready: local sockets, polling and the room version still
   * converge, and restarting a healthy process would not restore the listener.
   */
  if (path === "/api/ready" && (method === "GET" || method === "HEAD")) {
    const database = await checkDatabase(pool, config.readiness.databaseTimeoutMs);
    const realtime = require("./realtime").busStatus();
    const storage = uploads.storageStatus();
    const ready = database.ok;
    const degraded = !realtime.listening || !storage.writable;
    json(res, ready ? 200 : 503, {
      ok: ready,
      status: ready ? (degraded ? "degraded" : "ready") : "not_ready",
      instance: log.instance,
      uptimeSeconds: Math.round(process.uptime()),
      checks: {
        database: { ok: database.ok, latencyMs: database.latencyMs },
        realtime: { listening: Boolean(realtime.listening) },
        uploads: storage,
      },
      pool: poolStats(pool),
      time: new Date().toISOString(),
    });
    return true;
  }

  /*
   * Internal metrics. Protected: with METRICS_TOKEN set it requires that
   * bearer token; without a token only an authenticated admin account may read
   * it. Prometheus text is the default; `?format=json` is for tests.
   */
  if (path === "/api/internal/metrics" && method === "GET") {
    const expected = config.metrics.token;
    const header = String(req.headers.authorization || "");
    const supplied = header.startsWith("Bearer ") ? header.slice(7) : "";
    let allowed = false;
    if (expected) {
      const presented = Buffer.from(supplied);
      const wanted = Buffer.from(expected);
      allowed = presented.length === wanted.length && crypto.timingSafeEqual(presented, wanted);
    } else {
      const user = await currentUser(pool, req).catch(() => null);
      allowed = Boolean(user && user.role === "admin");
    }
    if (!allowed) {
      res.writeHead(401, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "WWW-Authenticate": 'Bearer realm="bidverse-metrics"',
      });
      res.end(JSON.stringify({ error: "Metrics require authentication" }));
      return true;
    }
    const asJson = config.metrics.allowJson && url.searchParams.get("format") === "json";
    const body = asJson ? JSON.stringify(metrics.snapshot()) : metrics.renderPrometheus();
    res.writeHead(200, {
      "Content-Type": asJson ? "application/json; charset=utf-8" : "text/plain; version=0.0.4; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
    });
    res.end(body);
    return true;
  }

  if (path === "/api/auth/providers" && method === "GET") {
    json(res, 200, { google: config.features.google, emailDelivery: config.features.email, ai: config.features.ai });
    return true;
  }

  // Split hosting (e.g. a Vercel SPA calling this API) needs explicit CORS for
  // the configured APP_ORIGIN only; cookies are allowed for that one origin.
  const requestOrigin = req.headers.origin;
  const allowedOrigin = Boolean(requestOrigin && config.appOrigin && requestOrigin.replace(/\/+$/, "") === config.appOrigin);
  if (allowedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", requestOrigin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
    res.setHeader("Vary", "Origin");
  }
  if (method === "OPTIONS") {
    res.writeHead(204, { "Content-Length": "0" });
    res.end();
    return true;
  }

  const isMutation = !["GET", "HEAD"].includes(method);
  try {
    if (isMutation) {
      if (!/application\/json/i.test(req.headers["content-type"] || "")) throw new ApiError(415, "JSON content type required");
      sameOrigin(req);
    }

    if (path === "/api/auth/google/start" && method === "GET") {
      oauth.start(req, res);
      return true;
    }

    if (path === "/api/auth/google/callback" && method === "GET") {
      await oauth.callback(pool, req, res);
      return true;
    }

    if (path === "/api/auth/register" && method === "POST") {
      const ip = limits.clientIp(req);
      // The shared auth throttle covers registration too, then the slower
      // account-creation rule bounds how many accounts one address can open.
      // Both counters advance; the headers describe the stricter one.
      await limits.enforceMany(pool, res, [
        { key: "authIp", subject: ip },
        { key: "registerIp", subject: ip },
      ]);
      const body = await readBody(req);
      const username = validateUsername(body.username);
      const displayName = validateDisplayName(body.displayName || body.username);
      const password = validatePassword(body.password);
      const email = String(body.email || "").trim().toLowerCase();
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ApiError(422, "Enter a valid email address");
      const hash = await hashPassword(password);
      let user;
      try {
        const { rows } = await pool.query(
          "insert into users (username,display_name,password_hash,email) values ($1,$2,$3,$4) returning id,username,display_name,email,email_verified,role,created_at",
          [username, displayName, hash, email || null]
        );
        user = rows[0];
      } catch (e) {
        if (e.code === "23505") throw new ApiError(409, "That username or email is already registered");
        throw e;
      }
      await createSession(pool, req, res, user.id);
      await community.audit(pool, user.id, "auth.register", { username });
      let emailVerification = { sent: false, transport: "none", reason: "No email address provided" };
      if (email) {
        const { token } = await tokens.issueToken(pool, user.id, "verify");
        const link = absoluteUrl(`/?verify=${encodeURIComponent(token)}`, req);
        const mail = await sendMail({
          to: email,
          subject: "Verify your BIDVERSE email",
          text: `Confirm your BIDVERSE email address by opening this link:\n\n${link}\n\nThe link expires in 24 hours.`,
        });
        emailVerification = {
          sent: mail.sent,
          transport: mail.transport,
          reason: mail.reason,
          devLink: !mail.sent && config.exposeDevLinks ? link : undefined,
        };
      }
      json(res, 201, { user, emailVerification });
      return true;
    }

    if (path === "/api/auth/login" && method === "POST") {
      const body = await readBody(req);
      const login = String(body.username || body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      if (!login || !password) throw new ApiError(422, "Enter your username or email and password");
      // Both the address and the account are counted. The account rule is
      // scoped so rotating IPs does not reset the guessing budget. The headers
      // describe whichever rule is closer to refusing the next attempt.
      await limits.enforceMany(pool, res, [
        { key: "authIp", subject: limits.clientIp(req) },
        { key: "authAccount", subject: login },
      ]);
      const { rows } = await pool.query("select * from users where username=$1 or lower(email)=$1", [login]);
      // Always run one scrypt comparison so response timing does not reveal whether an account exists.
      const ok = await verifyPassword(password, rows.length ? rows[0].password_hash : DUMMY_HASH);
      if (!rows.length || !ok) throw new ApiError(401, "Incorrect username or password");
      await createSession(pool, req, res, rows[0].id);
      await community.audit(pool, rows[0].id, "auth.login", {});
      json(res, 200, {
        user: {
          id: rows[0].id,
          username: rows[0].username,
          display_name: rows[0].display_name,
          email: rows[0].email,
          email_verified: rows[0].email_verified,
          avatar_path: rows[0].avatar_path,
          role: rows[0].role,
          created_at: rows[0].created_at,
        },
      });
      return true;
    }

    if (path === "/api/auth/logout" && method === "POST") {
      await destroySession(pool, req, res);
      json(res, 200, { ok: true });
      return true;
    }

    if (path === "/api/auth/verify-email" && method === "POST") {
      await limits.enforce(pool, res, "authIp", limits.clientIp(req));
      const body = await readBody(req);
      const userId = await tokens.consumeToken(pool, body.token, "verify");
      if (!userId) throw new ApiError(400, "This verification link is invalid or has expired");
      await pool.query("update users set email_verified=true where id=$1", [userId]);
      await community.audit(pool, userId, "auth.email.verified", {});
      json(res, 200, { verified: true });
      return true;
    }

    if (path === "/api/auth/request-password-reset" && method === "POST") {
      const body = await readBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      if (!email) throw new ApiError(422, "Enter your email address");
      // Per-address as well, so one mailbox cannot be flooded from many IPs.
      await limits.enforceMany(pool, res, [
        { key: "authIp", subject: limits.clientIp(req) },
        { key: "resetAccount", subject: email },
      ]);
      const { rows } = await pool.query("select id,email from users where lower(email)=$1", [email]);
      let devLink;
      if (rows.length) {
        const { token } = await tokens.issueToken(pool, rows[0].id, "reset");
        const link = absoluteUrl(`/?reset=${encodeURIComponent(token)}`, req);
        const mail = await sendMail({
          to: rows[0].email,
          subject: "Reset your BIDVERSE password",
          text: `Reset your BIDVERSE password by opening this link:\n\n${link}\n\nThe link expires in one hour. If you did not request it, ignore this message.`,
        });
        if (!mail.sent && config.exposeDevLinks) devLink = link;
        await community.audit(pool, rows[0].id, "auth.reset.requested", {});
      }
      // The same response is returned for unknown addresses so accounts cannot be enumerated.
      json(res, 200, { ok: true, emailDelivery: config.features.email, devLink });
      return true;
    }

    if (path === "/api/auth/reset-password" && method === "POST") {
      await limits.enforce(pool, res, "authIp", limits.clientIp(req));
      const body = await readBody(req);
      const password = validatePassword(body.password);
      const userId = await tokens.consumeToken(pool, body.token, "reset");
      if (!userId) throw new ApiError(400, "This reset link is invalid or has expired");
      const hash = await hashPassword(password);
      await pool.query("update users set password_hash=$2 where id=$1", [userId, hash]);
      await pool.query("delete from sessions where user_id=$1", [userId]);
      await community.audit(pool, userId, "auth.password.reset", {});
      json(res, 200, { reset: true });
      return true;
    }

    const viewer = await requireUser(pool, req);

    if (path === "/api/me" && method === "GET") {
      json(res, 200, { user: viewer });
      return true;
    }

    if (path === "/api/me" && method === "PATCH") {
      const body = await readBody(req);
      const displayName = validateDisplayName(body.displayName);
      const { rows } = await pool.query(
        `update users set display_name=$2 where id=$1
         returning id,username,display_name,email,email_verified,avatar_path,role,created_at`,
        [viewer.id, displayName]
      );
      json(res, 200, { user: rows[0] });
      return true;
    }

    if (path === "/api/me/avatar" && method === "POST") {
      const body = await readBody(req);
      await limits.enforceMany(pool, res, [
        { key: "uploadUser", subject: viewer.id },
        { key: "uploadIp", subject: limits.clientIp(req) },
      ]);
      // Avatars are public images: they appear on shared surfaces, so any
      // visitor may fetch them. Ownership still controls replacement.
      const image = await uploads.storeImage(pool, viewer.id, body.dataUrl, { visibility: "public", kind: "avatar" });
      let previous = null;
      const client = await pool.connect();
      try {
        await client.query("begin");
        const { rows } = await client.query("select avatar_path from users where id=$1 for update", [viewer.id]);
        previous = rows[0] ? rows[0].avatar_path : null;
        await client.query("update users set avatar_path=$2 where id=$1", [viewer.id, image.url]);
        await client.query("commit");
      } catch (e) {
        await client.query("rollback").catch(() => {});
        // The new file must not stay behind without a user row pointing at it.
        await uploads.removeImage(pool, image.url, viewer.id).catch(() => {});
        throw e;
      } finally {
        client.release();
      }
      if (previous) await uploads.removeImage(pool, previous, viewer.id);
      await community.audit(pool, viewer.id, "profile.avatar.upload", { bytes: image.bytes });
      json(res, 200, { avatarPath: image.url, bytes: image.bytes });
      return true;
    }

    if (path === "/api/me/avatar" && method === "DELETE") {
      let previous = null;
      const client = await pool.connect();
      try {
        await client.query("begin");
        const { rows } = await client.query("select avatar_path from users where id=$1 for update", [viewer.id]);
        previous = rows[0] ? rows[0].avatar_path : null;
        await client.query("update users set avatar_path=null where id=$1", [viewer.id]);
        await client.query("commit");
      } catch (e) {
        await client.query("rollback").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
      if (previous) await uploads.removeImage(pool, previous, viewer.id);
      json(res, 200, { avatarPath: null });
      return true;
    }

    if (path === "/api/auth/request-verification" && method === "POST") {
      if (!viewer.email) throw new ApiError(422, "Add an email address to your account first");
      if (viewer.email_verified) {
        json(res, 200, { alreadyVerified: true });
        return true;
      }
      const { token } = await tokens.issueToken(pool, viewer.id, "verify");
      const link = absoluteUrl(`/?verify=${encodeURIComponent(token)}`, req);
      const mail = await sendMail({
        to: viewer.email,
        subject: "Verify your BIDVERSE email",
        text: `Confirm your BIDVERSE email address by opening this link:\n\n${link}\n\nThe link expires in 24 hours.`,
      });
      json(res, 200, {
        sent: mail.sent,
        transport: mail.transport,
        reason: mail.reason,
        devLink: !mail.sent && config.exposeDevLinks ? link : undefined,
      });
      return true;
    }

    if (path === "/api/leagues" && method === "POST") {
      const created = await state.createLeague(pool, viewer, await readBody(req));
      json(res, 201, { league: created });
      return true;
    }

    if (path === "/api/auction-modes" && method === "GET") {
      json(res, 200, { modes: auctions.AUCTION_MODES });
      return true;
    }

    if (path === "/api/home" && method === "GET") {
      json(res, 200, await state.home(pool));
      return true;
    }

    if (path === "/api/leagues" && method === "GET") {
      json(res, 200, { leagues: await state.listLeagues(pool) });
      return true;
    }

    if (path === "/api/teams" && method === "GET") {
      const league = url.searchParams.get("league");
      const sport = url.searchParams.get("sport");
      if (!league && !sport) throw new ApiError(422, "Specify league or sport");
      json(res, 200, { teams: await state.teamsFor(pool, { league, sport }) });
      return true;
    }

    if (path === "/api/players" && method === "GET") {
      json(res, 200, await state.players(pool, Object.fromEntries(url.searchParams)));
      return true;
    }

    if (path === "/api/rooms" && method === "GET") {
      json(res, 200, {
        rooms: await state.listRooms(pool, {
          sport: url.searchParams.get("sport") || undefined,
          status: url.searchParams.get("status") || undefined,
        }),
      });
      return true;
    }

    if (path === "/api/rooms" && method === "POST") {
      await limits.enforce(pool, res, "roomCreate", viewer.id);
      const body = await readBody(req);
      const created = await auctions.createRoom(pool, viewer, body);
      json(res, 201, { code: created.code, room: { code: created.code, sport: created.room.sport, competition: created.room.competition } });
      return true;
    }

    if (path === "/api/rooms/join" && method === "POST") {
      const body = await readBody(req);
      const joined = await auctions.joinRoom(pool, viewer, body);
      await notify(joined.code);
      json(res, 200, joined);
      return true;
    }

    if (path === "/api/rooms/preview" && method === "GET") {
      const code = String(url.searchParams.get("code") || "").trim().toUpperCase();
      if (!code) throw new ApiError(422, "Room code is required");
      json(res, 200, await state.previewRoom(pool, code));
      return true;
    }

    const startMatch = path.match(/^\/api\/rooms\/([A-Za-z0-9]{4,10})\/start$/);
    if (startMatch && method === "POST") {
      json(res, 200, await auctions.startAuction(pool, startMatch[1].toUpperCase(), viewer.id, notify));
      return true;
    }

    const bidMatch = path.match(/^\/api\/rooms\/([A-Za-z0-9]{4,10})\/bid$/);
    if (bidMatch && method === "POST") {
      const code = bidMatch[1].toUpperCase();
      // Room-scoped, so a busy manager in one room never blocks another room.
      await limits.enforceMany(pool, res, [
        { key: "bidUser", subject: `${code}:${viewer.id}` },
        { key: "bidIp", subject: `${code}:${limits.clientIp(req)}` },
      ]);
      const body = await readBody(req);
      json(res, 200, await auctions.placeBid(pool, code, viewer, body.amount, notify));
      return true;
    }

    const pauseMatch = path.match(/^\/api\/rooms\/([A-Za-z0-9]{4,10})\/(pause|resume|next)$/);
    if (pauseMatch && method === "POST") {
      const code = pauseMatch[1].toUpperCase();
      const action = pauseMatch[2];
      const result =
        action === "pause"
          ? await auctions.pauseAuction(pool, code, viewer.id, notify)
          : action === "resume"
            ? await auctions.resumeAuction(pool, code, viewer.id, notify)
            : await auctions.nextLot(pool, code, viewer.id, notify);
      json(res, 200, result);
      return true;
    }

    const tradeListMatch = path.match(/^\/api\/rooms\/([A-Za-z0-9]{4,10})\/trades$/);
    if (tradeListMatch && method === "GET") {
      const room = await state.roomRow(pool, tradeListMatch[1].toUpperCase());
      const member = await state.membership(pool, room.id, viewer.id);
      if (!member) throw new ApiError(403, "Join this room to see its trades");
      json(res, 200, { trades: await trades.listTrades(pool, room.id, viewer.id) });
      return true;
    }
    if (tradeListMatch && method === "POST") {
      const room = await state.roomRow(pool, tradeListMatch[1].toUpperCase());
      json(res, 201, await trades.createTrade(pool, room, viewer, await readBody(req), notify));
      return true;
    }

    const tradeAnswerMatch = path.match(/^\/api\/rooms\/([A-Za-z0-9]{4,10})\/trades\/(\d+)\/(respond|cancel)$/);
    if (tradeAnswerMatch && method === "POST") {
      const room = await state.roomRow(pool, tradeAnswerMatch[1].toUpperCase());
      const tradeId = Number(tradeAnswerMatch[2]);
      const result =
        tradeAnswerMatch[3] === "respond"
          ? await trades.respondTrade(pool, room, viewer, tradeId, (await readBody(req)).accept === true, notify)
          : await trades.cancelTrade(pool, room, viewer, tradeId, notify);
      json(res, 200, result);
      return true;
    }

    const chatMatch = path.match(/^\/api\/rooms\/([A-Za-z0-9]{4,10})\/chat$/);
    if (chatMatch && method === "POST") {
      const code = chatMatch[1].toUpperCase();
      await limits.enforceMany(pool, res, [
        { key: "chatUser", subject: `${code}:${viewer.id}` },
        { key: "chatIp", subject: `${code}:${limits.clientIp(req)}` },
      ]);
      const body = await readBody(req);
      const message = await auctions.sendChat(pool, code, viewer.id, body);
      await notify(code);
      json(res, 201, message);
      return true;
    }

    const releaseMatch = path.match(/^\/api\/rooms\/([A-Za-z0-9]{4,10})\/release$/);
    if (releaseMatch && method === "POST") {
      const body = await readBody(req);
      const code = releaseMatch[1].toUpperCase();
      json(res, 200, await auctions.releasePlayer(pool, code, viewer.id, Number(body.lotId), notify));
      return true;
    }

    const settingsMatch = path.match(/^\/api\/rooms\/([A-Za-z0-9]{4,10})$/);
    if (settingsMatch && method === "PATCH") {
      const body = await readBody(req);
      json(res, 200, await auctions.updateSettings(pool, settingsMatch[1].toUpperCase(), viewer.id, body, notify));
      return true;
    }

    if (settingsMatch && method === "GET") {
      json(res, 200, await state.roomState(pool, settingsMatch[1].toUpperCase(), viewer.id));
      return true;
    }

    if (path === "/api/my-teams" && method === "GET") {
      json(res, 200, { teams: await state.myTeams(pool, viewer.id) });
      return true;
    }

    if (path === "/api/leaderboard" && method === "GET") {
      json(res, 200, await state.leaderboard(pool, viewer.id, url.searchParams.get("sport") || undefined));
      return true;
    }

    if (path === "/api/analytics" && method === "GET") {
      json(res, 200, await state.analytics(pool, viewer.id, url.searchParams.get("code") || undefined));
      return true;
    }

    if (path === "/api/analytics/insights" && method === "POST") {
      const body = await readBody(req);
      const data = await state.analytics(pool, viewer.id, body.code || undefined);
      if (!data.hasData) throw new ApiError(409, "Join an auction and buy players before asking for AI insights");
      const result = await ai.insights(data);
      await community.audit(pool, viewer.id, "analytics.ai", { model: result.model, code: data.room.code });
      json(res, 200, result);
      return true;
    }

    /* ---------------- RAG knowledge and controlled agent ---------------- */
    if (path === "/api/ai/status" && method === "GET") {
      json(res, 200, {
        enabled: true,
        demo: config.features.aiDemo,
        demoReason: config.features.aiDemo
          ? config.ai.demoForced
            ? "AI_DEMO_MODE is set"
            : "No AI provider key is configured"
          : null,
        provider: config.features.aiDemo ? "demo" : "openai-compatible",
        model: config.features.aiDemo ? "deterministic-demo-v1" : config.ai.model,
        embeddings: {
          provider: config.ai.embeddingProvider === "openai" ? config.ai.embeddingModel : knowledge.LOCAL_MODEL,
          semantic: config.ai.embeddingProvider === "openai" && Boolean(config.ai.embeddingKey),
        },
        readOnly: true,
        allowedTools: agent.ALLOWED_TOOLS,
        limits: {
          maxIterations: config.ai.maxIterations,
          dailyCalls: config.ai.dailyCalls,
          dailyTokens: config.ai.dailyTokens,
          dailyCostUsd: config.ai.dailyCostUsd,
        },
        modes: Object.entries(agent.MODES).map(([id, m]) => ({ id, label: m.label, players: m.players, needsRoom: m.needsRoom })),
      });
      return true;
    }

    if (path === "/api/ai/sources" && method === "GET") {
      let sources;
      try {
        sources = await knowledge.listSources(pool, viewer.id, url.searchParams.get("room") || null);
      } catch (e) {
        throw new ApiError(e.status || 500, e.message);
      }
      json(res, 200, { sources });
      return true;
    }

    if (path === "/api/ai/knowledge/search" && method === "POST") {
      await limits.enforceMany(pool, res, [
        { key: "aiUser", subject: viewer.id },
        { key: "aiIp", subject: limits.clientIp(req) },
      ]);
      const body = await readBody(req);
      const query = String(body.query || "").trim();
      if (query.length < 3) throw new ApiError(422, "Enter a search query of at least 3 characters");
      let result;
      try {
        result = await knowledge.search(pool, {
          query,
          userId: viewer.id,
          roomCode: body.roomCode || null,
          limit: Math.min(10, Math.max(1, Number(body.limit) || 6)),
        });
      } catch (e) {
        throw new ApiError(e.status || 500, e.message);
      }
      json(res, 200, { ...result, query, readOnly: true });
      return true;
    }

    if (path === "/api/ai/analyze" && method === "POST") {
      await limits.enforceMany(pool, res, [
        { key: "aiUser", subject: viewer.id },
        { key: "aiIp", subject: limits.clientIp(req) },
      ]);
      const body = await readBody(req);
      if (!agent.MODES[body.mode]) throw new ApiError(422, "Unknown analysis mode");
      if (body.roomCode) {
        const room = await knowledge.resolveRoom(pool, body.roomCode, viewer.id);
        if (room.error) throw new ApiError(room.status, room.error);
      }
      const result = await agent.runAgent(pool, {
        user: viewer,
        mode: body.mode,
        question: body.question,
        playerIds: Array.isArray(body.playerIds) ? body.playerIds : [],
        roomCode: body.roomCode || null,
      });
      await community.audit(pool, viewer.id, "ai.agent", {
        runId: result.id,
        mode: result.mode,
        status: result.status,
        iterations: result.iterations,
        citations: result.citations.length,
        demo: result.demo,
      });
      json(res, 200, result);
      return true;
    }

    if (path === "/api/admin/ai/knowledge" && method === "POST") {
      if (viewer.role !== "admin") throw new ApiError(403, "Admin role required");
      const body = await readBody(req);
      let roomId = null;
      if (body.roomCode) {
        const resolved = await knowledge.resolveRoom(pool, body.roomCode, viewer.id);
        if (resolved.error) throw new ApiError(resolved.status, resolved.error);
        roomId = resolved.room.id;
      }
      try {
        const result = await knowledge.ingestDocument(pool, {
          ...body,
          room_id: roomId,
          owner_id: body.visibility === "private" ? viewer.id : null,
        });
        await community.audit(pool, viewer.id, "ai.knowledge_ingest", { slug: result.slug, chunks: result.chunks });
        json(res, 201, result);
      } catch (e) {
        throw new ApiError(422, e.message);
      }
      return true;
    }

    const knowledgeDelete = path.match(/^\/api\/admin\/ai\/knowledge\/([a-z0-9-]{3,81})$/);
    if (knowledgeDelete && method === "DELETE") {
      if (viewer.role !== "admin") throw new ApiError(403, "Admin role required");
      const result = await knowledge.deleteDocument(pool, knowledgeDelete[1]);
      await community.audit(pool, viewer.id, "ai.knowledge_delete", { slug: result.slug, deleted: result.deleted });
      json(res, 200, result);
      return true;
    }

    const leagueMatch = path.match(/^\/api\/leagues\/(.+)$/);
    if (leagueMatch && method === "GET") {
      json(res, 200, await state.leagueDetail(pool, decodeURIComponent(leagueMatch[1])));
      return true;
    }

    if (path === "/api/community" && method === "GET") {
      json(res, 200, await community.overview(pool, viewer.id));
      return true;
    }

    if (path === "/api/community/posts" && method === "POST") {
      const body = await readBody(req);
      const rules = [{ key: "communityPost", subject: viewer.id }];
      if (body.imageDataUrl) {
        rules.push({ key: "uploadUser", subject: viewer.id });
        rules.push({ key: "uploadIp", subject: limits.clientIp(req) });
      }
      await limits.enforceMany(pool, res, rules);
      let image = null;
      if (body.imageDataUrl) {
        // Post images, like avatars, are public: the feed is a shared surface.
        image = await uploads.storeImage(pool, viewer.id, body.imageDataUrl, { visibility: "public", kind: "post" });
        body.imagePath = image.url;
      }
      try {
        json(res, 201, await community.createPost(pool, viewer, body));
      } catch (e) {
        // A post that was rejected must not leave its uploaded file (or its
        // quota reservation) behind.
        if (image) await uploads.removeImage(pool, image.url, viewer.id).catch(() => {});
        throw e;
      }
      return true;
    }

    const postMatch = path.match(/^\/api\/community\/posts\/(\d+)$/);
    if (postMatch && method === "GET") {
      json(res, 200, await community.postDetail(pool, Number(postMatch[1]), viewer.id));
      return true;
    }
    if (postMatch && method === "DELETE") {
      json(res, 200, await community.deletePost(pool, viewer, Number(postMatch[1])));
      return true;
    }

    const likeMatch = path.match(/^\/api\/community\/posts\/(\d+)\/like$/);
    if (likeMatch && method === "POST") {
      json(res, 200, await community.toggleLike(pool, viewer.id, Number(likeMatch[1])));
      return true;
    }

    const commentMatch = path.match(/^\/api\/community\/posts\/(\d+)\/comments$/);
    if (commentMatch && method === "POST") {
      await limits.enforce(pool, res, "communityComment", viewer.id);
      json(res, 201, await community.addComment(pool, viewer.id, Number(commentMatch[1]), await readBody(req)));
      return true;
    }

    const reportMatch = path.match(/^\/api\/community\/posts\/(\d+)\/report$/);
    if (reportMatch && method === "POST") {
      json(res, 200, await community.reportPost(pool, viewer, Number(reportMatch[1]), await readBody(req)));
      return true;
    }

    if (path === "/api/community/groups" && method === "POST") {
      json(res, 201, await community.createGroup(pool, viewer, await readBody(req)));
      return true;
    }

    const groupMatch = path.match(/^\/api\/community\/groups\/(\d+)\/join$/);
    if (groupMatch && method === "POST") {
      json(res, 200, await community.toggleGroup(pool, viewer.id, Number(groupMatch[1])));
      return true;
    }

    if (path === "/api/community/polls" && method === "POST") {
      json(res, 201, await community.createPoll(pool, viewer, await readBody(req)));
      return true;
    }

    const voteMatch = path.match(/^\/api\/community\/polls\/(\d+)\/vote$/);
    if (voteMatch && method === "POST") {
      json(res, 200, await community.votePoll(pool, viewer.id, Number(voteMatch[1]), await readBody(req)));
      return true;
    }

    const closePollMatch = path.match(/^\/api\/community\/polls\/(\d+)\/close$/);
    if (closePollMatch && method === "POST") {
      json(res, 200, await community.closePoll(pool, viewer, Number(closePollMatch[1])));
      return true;
    }

    const eventMatch = path.match(/^\/api\/community\/events\/(\d+)\/register$/);
    if (eventMatch && method === "POST") {
      json(res, 200, await community.toggleEvent(pool, viewer.id, Number(eventMatch[1])));
      return true;
    }

    if (path === "/api/notifications" && method === "GET") {
      json(res, 200, { notifications: await state.notifications(pool, viewer.id) });
      return true;
    }

    throw new ApiError(404, "Not found");
  } catch (e) {
    if (e instanceof ApiError) {
      if (e.retryAfter) res.setHeader("Retry-After", String(e.retryAfter));
      if (e.status === 429) {
        log.warn("request_rate_limited", {
          requestId: req.requestId,
          method,
          endpoint: endpointLabel(path),
          status: e.status,
          retryAfter: e.retryAfter,
        });
      }
      json(res, e.status, e.retryAfter ? { error: e.message, retryAfter: e.retryAfter } : { error: e.message });
    } else if (e && e.code === "23505") {
      json(res, 409, { error: "That value is already taken" });
    } else {
      log.error("api_error", {
        requestId: req.requestId,
        method,
        endpoint: endpointLabel(path),
        status: 500,
        ...log.errorFields(e),
      });
      json(res, 500, { error: "Something went wrong on the server" });
    }
  }
  return true;
}

/**
 * Route template for logs and metrics. Room codes, numeric ids and league
 * names are replaced, so no user-controlled value becomes a metric label.
 */
function endpointLabel(pathname) {
  if (pathname.startsWith("/uploads/")) return "/uploads/:name";
  const parts = pathname.split("/");
  return parts
    .map((segment, index) => {
      if (!segment) return segment;
      if (pathname.startsWith("/api/leagues/") && index === 3) return ":league";
      if (/^[A-Z0-9]{4,10}$/.test(segment)) return ":code";
      if (/^\d+$/.test(segment)) return ":id";
      return segment;
    })
    .join("/");
}

module.exports = { handleApi, currentUser, endpointLabel };
