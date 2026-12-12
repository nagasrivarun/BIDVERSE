"use strict";
const crypto = require("node:crypto");

const TTL = {
  verify: 24 * 60 * 60 * 1000,
  reset: 60 * 60 * 1000,
};

function newToken() {
  return crypto.randomBytes(32).toString("base64url");
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

async function issueToken(pool, userId, kind) {
  const token = newToken();
  const expires = new Date(Date.now() + (TTL[kind] || TTL.verify));
  // Only one live token per kind so an older link cannot be reused.
  await pool.query("update auth_tokens set used_at=now() where user_id=$1 and kind=$2 and used_at is null", [userId, kind]);
  await pool.query("insert into auth_tokens (user_id,kind,token_hash,expires_at) values ($1,$2,$3,$4)", [
    userId,
    kind,
    hashToken(token),
    expires,
  ]);
  return { token, expiresAt: expires };
}

/**
 * Marks a token used and returns its user id, all inside one transaction.
 * Returns null when the token is unknown, expired or already used.
 */
async function consumeToken(pool, token, kind) {
  if (!token) return null;
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query(
      `select id,user_id from auth_tokens
        where token_hash=$1 and kind=$2 and used_at is null and expires_at > now()
        for update`,
      [hashToken(token), kind]
    );
    if (!rows.length) {
      await client.query("rollback");
      return null;
    }
    await client.query("update auth_tokens set used_at=now() where id=$1", [rows[0].id]);
    await client.query("commit");
    return rows[0].user_id;
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function pruneTokens(pool) {
  await pool.query("delete from auth_tokens where expires_at < now() - interval '7 days'").catch(() => {});
}

module.exports = { issueToken, consumeToken, hashToken, pruneTokens, TTL };
