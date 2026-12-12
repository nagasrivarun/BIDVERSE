"use strict";
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { config, isSecureRequest } = require("./config");
const scrypt = promisify(crypto.scrypt);

const COOKIE = "bv_session";
// SESSION_DAYS is honoured for both the cookie and the database row.
const SESSION_MS = config.sessionDays * 24 * 60 * 60 * 1000;
// Session rows store a hash, so a database leak does not expose usable cookies.
const hashSessionToken = (token) => crypto.createHash("sha256").update(String(token || "")).digest("hex");
const DUMMY_HASH = `${"ab".repeat(16)}:${"cd".repeat(64)}`;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return scrypt(password, salt, 64).then((hash) => `${salt.toString("hex")}:${hash.toString("hex")}`);
}

async function verifyPassword(password, stored) {
  const [saltHex, hashHex] = String(stored || "").split(":");
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = await scrypt(password, Buffer.from(saltHex, "hex"), expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    try {
      out[name] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      // A malformed percent-encoding is an invalid cookie, not a server error.
      continue;
    }
  }
  return out;
}

function setSessionCookie(res, token, maxAgeMs = SESSION_MS, secure = false) {
  res.setHeader(
    "Set-Cookie",
    `${COOKIE}=${token}; Path=/; HttpOnly; ${secure ? "SameSite=None; Secure" : "SameSite=Lax"}; Max-Age=${Math.floor(maxAgeMs / 1000)}`
  );
}

function clearSessionCookie(res, secure = false) {
  // Mirror the attributes used when the session was created. In a split
  // deployment the cookie is SameSite=None; Secure, so the deletion must be
  // accepted from that cross-site response as well.
  res.setHeader(
    "Set-Cookie",
    `${COOKIE}=; Path=/; HttpOnly; ${secure ? "SameSite=None; Secure" : "SameSite=Lax"}; Max-Age=0`
  );
}

async function createSession(pool, req, res, userId) {
  const token = crypto.randomBytes(32).toString("hex");
  const expires = new Date(Date.now() + SESSION_MS);
  await pool.query("insert into sessions (token,user_id,expires_at) values ($1,$2,$3)", [hashSessionToken(token), userId, expires]);
  setSessionCookie(res, token, SESSION_MS, isSecureRequest(req));
  return token;
}

async function destroySession(pool, req, res) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) await pool.query("delete from sessions where token=$1", [hashSessionToken(token)]).catch(() => {});
  clearSessionCookie(res, isSecureRequest(req));
}

async function currentUser(pool, req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const { rows } = await pool.query(
    `select u.id,u.username,u.display_name,u.email,u.email_verified,u.avatar_path,u.google_id,u.role,u.created_at
       from sessions s join users u on u.id=s.user_id
      where s.token=$1 and s.expires_at > now()`,
    [hashSessionToken(token)]
  );
  return rows[0] || null;
}

async function requireUser(pool, req) {
  const user = await currentUser(pool, req);
  if (!user) throw new ApiError(401, "Sign in to continue");
  return user;
}

module.exports = {
  ApiError,
  DUMMY_HASH,
  hashSessionToken,
  hashPassword,
  verifyPassword,
  createSession,
  destroySession,
  currentUser,
  requireUser,
  parseCookies,
  setSessionCookie,
  clearSessionCookie,
  COOKIE,
};
