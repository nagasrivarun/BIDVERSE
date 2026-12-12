"use strict";
const crypto = require("node:crypto");
const { config, absoluteUrl } = require("./config");
const { ApiError, hashPassword, createSession, parseCookies } = require("./auth");

const STATE_COOKIE = "bv_oauth_state";
const secret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const sign = (value) => crypto.createHmac("sha256", secret).update(value).digest("base64url");

function redirectUri(req) {
  return absoluteUrl("/api/auth/google/callback", req);
}

async function request(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.google.timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (e) {
    if (e.name === "AbortError") throw new ApiError(504, "Google sign-in timed out. Try again.");
    throw new ApiError(502, "Could not reach Google. Try again.");
  } finally {
    clearTimeout(timer);
  }
}

function start(req, res) {
  if (!config.features.google) {
    throw new ApiError(503, "Google sign-in is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.");
  }
  const state = crypto.randomBytes(16).toString("base64url");
  const url = new URL(config.google.authUrl);
  url.searchParams.set("client_id", config.google.clientId);
  url.searchParams.set("redirect_uri", redirectUri(req));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", state);
  url.searchParams.set("access_type", "online");
  url.searchParams.set("prompt", "select_account");
  res.setHeader(
    "Set-Cookie",
    `${STATE_COOKIE}=${state}.${sign(state)}; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=600${
      config.isProduction ? "; Secure" : ""
    }`
  );
  res.writeHead(302, { Location: url.toString() });
  res.end();
}

function verifyState(req) {
  const raw = parseCookies(req.headers.cookie)[STATE_COOKIE];
  const state = String(new URL(req.url, "http://localhost").searchParams.get("state") || "");
  if (!raw || !state) return false;
  const [stored, signature] = raw.split(".");
  if (!stored || !signature) return false;
  const expected = sign(stored);
  if (signature.length !== expected.length) return false;
  if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return false;
  return stored === state;
}

async function exchange(code, req) {
  const res = await request(config.google.tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      redirect_uri: redirectUri(req),
      grant_type: "authorization_code",
    }),
  });
  if (!res.ok) throw new ApiError(502, "Google rejected the authorization code");
  const data = await res.json().catch(() => null);
  if (!data || !data.access_token) throw new ApiError(502, "Google returned an invalid token response");
  return data;
}

async function profile(accessToken) {
  const res = await request(config.google.userinfoUrl, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new ApiError(502, "Could not read the Google profile");
  const data = await res.json().catch(() => null);
  if (!data || !data.email || !data.sub) throw new ApiError(502, "Google did not return an email address");
  // Only a verified Google address may create or be linked to an account,
  // otherwise an unverified address could take over an existing account.
  if (data.email_verified !== true) throw new ApiError(403, "Your Google email address is not verified");
  return data;
}

function usernameFor(email) {
  const base = String(email).split("@")[0].toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 14) || "manager";
  return `${base}_${crypto.randomInt(1000, 9999)}`;
}

async function callback(pool, req, res) {
  if (!config.features.google) throw new ApiError(503, "Google sign-in is not configured");
  if (!verifyState(req)) throw new ApiError(400, "Invalid or expired sign-in state. Start again.");
  const url = new URL(req.url, "http://localhost");
  if (url.searchParams.get("error")) throw new ApiError(400, "Google sign-in was cancelled");
  const code = url.searchParams.get("code");
  if (!code) throw new ApiError(400, "Missing authorization code");

  const tokens = await exchange(code, req);
  const info = await profile(tokens.access_token);
  const email = String(info.email).toLowerCase();

  let { rows } = await pool.query("select * from users where google_id=$1 or lower(email)=$2", [info.sub, email]);
  let user = rows[0];
  if (!user) {
    // A Google account creates a user with an unusable random password.
    const unusable = crypto.randomBytes(32).toString("hex");
    const hash = await hashPassword(unusable);
    try {
      ({ rows } = await pool.query(
        `insert into users (username,display_name,password_hash,email,email_verified,google_id)
         values ($1,$2,$3,$4,true,$5) returning *`,
        [usernameFor(email), info.name || email.split("@")[0], hash, email, info.sub]
      ));
      user = rows[0];
    } catch (e) {
      if (e.code === "23505") {
        ({ rows } = await pool.query("select * from users where lower(email)=$1", [email]));
        user = rows[0];
        if (user) await pool.query("update users set google_id=$2, email_verified=true where id=$1", [user.id, info.sub]);
      } else {
        throw e;
      }
    }
  } else if (!user.google_id) {
    await pool.query("update users set google_id=$2, email_verified=true where id=$1", [user.id, info.sub]);
  }
  if (!user) throw new ApiError(500, "Could not link the Google account");

  await createSession(pool, req, res, user.id);
  res.setHeader("Set-Cookie", [
    res.getHeader("Set-Cookie"),
    `${STATE_COOKIE}=; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=0`,
  ]);
  res.writeHead(302, { Location: "/?signedin=google" });
  res.end();
}

module.exports = { start, callback, redirectUri };
