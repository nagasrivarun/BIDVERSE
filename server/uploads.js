"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { ApiError, currentUser } = require("./auth");
const { config } = require("./config");
const { log } = require("./log");
const metrics = require("./metrics");

const ROOT = path.join(__dirname, "..");
const DIR = path.resolve(ROOT, config.uploadDir);

/*
 * Upload access policy
 * --------------------
 * Every stored file has a visibility:
 *
 *   public   Avatar images and community post images. They are shown on shared
 *            surfaces (member lists, public profiles, the community feed) and
 *            may be fetched by any visitor, including an anonymous one. Their
 *            names are random and not enumerable; guessing one is possible only
 *            with about 2^128 tries, and a guessed name reveals nothing more
 *            than the image itself.
 *   private  Anything not attached to public content. Only the signed-in owner
 *            may fetch it; every other caller gets the same 404 as a missing
 *            file. Private responses are never cached, so signing out removes
 *            local access immediately.
 *
 * The database row is the authority. A file on disk with no matching row is
 * never served, and a file that was deleted from disk but still has a row
 * returns 404.
 *
 * Quotas are reserved in PostgreSQL before the file is written, so a rejected
 * upload never leaves a file or a counters entry behind. Deleting an image
 * releases its reservation. See migration 008.
 */

const VISIBILITIES = new Set(["public", "private"]);

const RESERVE_SQL = `
  insert into upload_usage as u (scope, files, bytes)
  values ($1, 1, $2)
  on conflict (scope) do update set files = u.files + 1, bytes = u.bytes + $2
  where u.files + 1 <= $3 and u.bytes + $2 <= $4
  returning files, bytes
`;

const RELEASE_SQL = `
  update upload_usage
     set files = greatest(0, files - 1), bytes = greatest(0, bytes - $2)
   where scope = $1
`;

const SIGNATURES = [
  {
    ext: "png",
    mime: "image/png",
    declared: ["png"],
    test: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  },
  {
    ext: "jpg",
    mime: "image/jpeg",
    declared: ["jpeg", "jpg"],
    test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  {
    ext: "webp",
    mime: "image/webp",
    declared: ["webp"],
    test: (b) => b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP",
  },
];

const NAME_RE = /^[a-z0-9-]+\.(png|jpg|webp)$/i;

async function ensureDir() {
  await fsp.mkdir(DIR, { recursive: true });
}

/**
 * Decodes and validates a data URL. Nothing touches the database or disk until
 * this passes. The declared media type must match the real file signature, so
 * a PNG announced as JPEG (or a non-image announced as PNG) is refused.
 */
function decodeImage(dataUrl, maxBytes = config.maxUploadBytes) {
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ""));
  if (!match) throw new ApiError(422, "Upload a PNG, JPEG or WebP image");
  const declared = match[1].toLowerCase();
  const buffer = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  if (!buffer.length) throw new ApiError(422, "The image file is empty");
  if (buffer.length > maxBytes) {
    throw new ApiError(413, `Image is too large (maximum ${Math.round(maxBytes / 1024)} KB)`);
  }
  const kind = SIGNATURES.find((s) => s.test(buffer));
  if (!kind) throw new ApiError(422, "That file is not a valid PNG, JPEG or WebP image");
  if (!kind.declared.includes(declared)) {
    throw new ApiError(422, "The image content does not match its declared type");
  }
  return { buffer, kind };
}

/** Reserves storage for one file for this account and for the installation. */
async function reserve(pool, userId, bytes) {
  const limits = config.uploads;
  if (bytes > limits.userBytes) {
    metrics.inc("bidverse_upload_quota_rejections_total", { scope: "user" });
    throw new ApiError(413, "This image is larger than the per-account storage limit");
  }
  const userScope = `user:${userId}`;
  const client = await pool.connect();
  try {
    await client.query("begin");
    const user = await client.query(RESERVE_SQL, [userScope, bytes, limits.userFiles, limits.userBytes]);
    if (!user.rows.length) {
      await client.query("rollback");
      metrics.inc("bidverse_upload_quota_rejections_total", { scope: "user" });
      throw new ApiError(413, "Your image storage is full. Remove an image before uploading another.");
    }
    const global = await client.query(RESERVE_SQL, ["global", bytes, limits.globalFiles, limits.globalBytes]);
    if (!global.rows.length) {
      await client.query("rollback");
      metrics.inc("bidverse_upload_quota_rejections_total", { scope: "global" });
      throw new ApiError(503, "Image storage is full. Try again later.");
    }
    await client.query("commit");
    return { user: user.rows[0], global: global.rows[0], bytes };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Gives a reservation back after a failed write, or after a file is deleted. */
async function release(pool, userId, bytes) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query(RELEASE_SQL, [`user:${userId}`, bytes]);
    await client.query(RELEASE_SQL, ["global", bytes]);
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Validates, reserves, writes and records one image. Any failure after the
 * reservation (disk error, insert error) releases it again.
 *
 * `kind` labels metrics only; `visibility` decides who may fetch the file.
 */
async function storeImage(pool, userId, dataUrl, { visibility = "private", kind = "private", maxBytes = config.maxUploadBytes } = {}) {
  if (!VISIBILITIES.has(visibility)) throw new Error(`invalid upload visibility ${visibility}`);
  let decoded;
  try {
    decoded = decodeImage(dataUrl, maxBytes);
  } catch (e) {
    metrics.inc("bidverse_uploads_total", { result: "failure", kind });
    throw e;
  }
  const { buffer, kind: fileKind } = decoded;
  try {
    await reserve(pool, userId, buffer.length);
  } catch (e) {
    metrics.inc("bidverse_uploads_total", { result: "failure", kind });
    // Quota refusals are already ApiErrors. A database fault must read as a
    // temporary outage, not as an internal error, and must never fall through
    // to an unaccounted write.
    if (e instanceof ApiError) throw e;
    const unavailable = new ApiError(503, "Image storage is temporarily unavailable. Try again later.");
    // Kept off the response; logged by the API layer for diagnosis.
    unavailable.cause = e;
    throw unavailable;
  }
  const name = `${Date.now().toString(36)}-${crypto.randomBytes(16).toString("hex")}.${fileKind.ext}`;
  const file = path.join(DIR, name);
  try {
    await ensureDir();
    await fsp.writeFile(file, buffer, { mode: 0o644, flag: "wx" });
  } catch (e) {
    await release(pool, userId, buffer.length).catch(() => {});
    log.error("upload_write_failed", { errorCategory: "storage", bytes: buffer.length });
    metrics.inc("bidverse_uploads_total", { result: "failure", kind });
    throw new ApiError(500, "Could not store the image");
  }
  try {
    await pool.query("insert into uploads (name, user_id, bytes, visibility) values ($1,$2,$3,$4)", [
      name,
      userId,
      buffer.length,
      visibility,
    ]);
  } catch (e) {
    await fsp.unlink(file).catch(() => {});
    await release(pool, userId, buffer.length).catch(() => {});
    log.error("upload_record_failed", { errorCategory: "database", bytes: buffer.length });
    metrics.inc("bidverse_uploads_total", { result: "failure", kind });
    throw e;
  }
  metrics.inc("bidverse_uploads_total", { result: "success", kind });
  return { name, url: `/uploads/${name}`, bytes: buffer.length, mime: fileKind.mime, visibility };
}

/**
 * Deletes a stored image and its accounting. Refuses paths that escape the
 * upload directory. When `ownerId` is given, only that account's upload can be
 * deleted, so a caller mistake cannot remove somebody else's image or quota.
 */
async function removeImage(pool, storedPath, ownerId = null) {
  const name = path.basename(String(storedPath || ""));
  if (!NAME_RE.test(name)) return false;
  const { rows } = ownerId == null
    ? await pool.query("delete from uploads where name=$1 returning user_id, bytes", [name])
    : await pool.query("delete from uploads where name=$1 and user_id=$2 returning user_id, bytes", [name, ownerId]);
  if (!rows.length) return false;
  await fsp.unlink(path.join(DIR, name)).catch(() => {});
  await release(pool, rows[0].user_id, rows[0].bytes).catch(() => {});
  return true;
}

/** Null unless the name is well-formed and the file exists inside the upload directory. */
function resolveUpload(name) {
  const safe = path.basename(String(name || ""));
  if (!NAME_RE.test(safe)) return null;
  const file = path.join(DIR, safe);
  if (!fs.existsSync(file)) return null;
  return { file, mime: safe.endsWith(".png") ? "image/png" : safe.endsWith(".webp") ? "image/webp" : "image/jpeg" };
}

/** Readiness helper: is the upload directory present and writable by this process? */
function storageStatus() {
  try {
    fs.accessSync(DIR, fs.constants.W_OK);
    return { configured: true, writable: true };
  } catch {
    return { configured: true, writable: false };
  }
}

function deny(res) {
  res.writeHead(404, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": "9",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  return res.end("Not found");
}

/**
 * Serves one stored image according to its recorded visibility.
 *
 * The name never reaches the filesystem before it passes the allow-list, and
 * the database row is required. Anonymous callers cannot get a private file;
 * they get the same 404 as a request for a missing file.
 */
async function serveUpload(pool, req, res, name) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" });
    return res.end("Method Not Allowed");
  }
  const found = resolveUpload(name);
  if (!found) return deny(res);
  const safeName = path.basename(String(name));
  let row;
  try {
    const { rows } = await pool.query("select user_id, visibility from uploads where name=$1", [safeName]);
    row = rows[0];
  } catch (e) {
    log.error("upload_lookup_failed", { errorCategory: "database" });
    res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    return res.end("Service unavailable");
  }
  if (!row) return deny(res);

  const isPublic = row.visibility === "public";
  if (!isPublic) {
    const user = await currentUser(pool, req).catch(() => null);
    // Ownership is the authorization check: another account gets no signal.
    if (!user || user.id !== row.user_id) return deny(res);
  }

  let stat;
  try {
    stat = fs.statSync(found.file);
  } catch {
    return deny(res);
  }
  const cache = isPublic ? "public, max-age=86400" : "private, no-store, max-age=0";
  res.writeHead(200, {
    "Content-Type": found.mime,
    "Content-Length": stat.size,
    "Cache-Control": cache,
    ...(isPublic ? {} : { Pragma: "no-cache", Vary: "Cookie" }),
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": "inline",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(found.file).pipe(res);
}

module.exports = {
  storeImage,
  removeImage,
  serveUpload,
  ensureDir,
  resolveUpload,
  decodeImage,
  storageStatus,
  DIR,
  VISIBILITIES,
};
