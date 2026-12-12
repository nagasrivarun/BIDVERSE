// BIDVERSE anonymous image-access and upload-security suite.
//
// Proves the documented upload access policy against a real server and real
// PostgreSQL:
//   - public avatars / post images are readable by anonymous visitors,
//   - private uploads are readable only by their signed-in owner,
//   - traversal, encoded traversal and forged MIME types are refused,
//   - size and quota failures leave no file and no counters entry,
//   - replacing/deleting an avatar or deleting a post refunds the quota,
//   - another account cannot modify or remove an upload,
//   - an expired or revoked session cannot read a private upload.
//
// Usage: DATABASE_URL=... node scripts/test-images.mjs
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import pg from "pg";
import { startServer, makeClient, createReporter, randomSuffix, TINY_PNG } from "./lib/test-server.mjs";

const require = createRequire(import.meta.url);
const uploads = require("../server/uploads.js");
const { hashSessionToken } = require("../server/auth.js");

const PORT = Number(process.env.IMAGE_TEST_PORT || 3131);
const DATABASE_URL = process.env.DATABASE_URL || "postgres://bidverse:bidverse@127.0.0.1:54329/bidverse";
const { expect, summary } = createReporter();
const suffix = randomSuffix();
const MAX_BYTES = 2048;

const db = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
await db.query("select 1").catch((e) => {
  console.error(`cannot reach PostgreSQL: ${e.message}`);
  process.exit(1);
});

const settings = {
  DATABASE_URL,
  RATE_LIMIT_SALT: `images-${suffix}`,
  AUTH_RATE_LIMIT: "1000",
  REGISTER_RATE_LIMIT: "1000",
  UPLOAD_RATE_LIMIT: "1000",
  UPLOAD_IP_LIMIT: "1000",
  POST_RATE_LIMIT: "1000",
  COMMENT_RATE_LIMIT: "1000",
  UPLOAD_USER_FILES: "4",
  MAX_UPLOAD_BYTES: String(MAX_BYTES),
  LOG_LEVEL: "warn",
};

let server = null;

const uploadDir = path.resolve(process.cwd(), process.env.UPLOAD_DIR || ".uploads");

function diskCount() {
  try {
    return readdirSync(uploadDir).filter((name) => /\.(png|jpg|webp)$/.test(name)).length;
  } catch {
    return 0;
  }
}

async function usage(userId) {
  const { rows } = await db.query("select files, bytes from upload_usage where scope=$1", [`user:${userId}`]);
  return rows[0] ? { files: Number(rows[0].files), bytes: Number(rows[0].bytes) } : { files: 0, bytes: 0 };
}

function fileFromDataUrl(dataUrl) {
  return Buffer.from(dataUrl.split(",")[1], "base64");
}

// A PNG that is really a JPEG with a PNG declaration.
const jpegBytes = "data:image/png;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

try {
  server = await startServer("images", { ...settings, PORT });
  const base = server.base;

  const owner = makeClient(base, "owner");
  const other = makeClient(base, "other");
  const ownerReg = await owner.call("/api/auth/register", {
    method: "POST",
    body: { username: `img_o_${suffix}`, displayName: "Image Owner", password: "auction123" },
  });
  expect("owner account is created", ownerReg.status === 201, JSON.stringify(ownerReg.data));
  const ownerId = ownerReg.data?.user?.id;
  const otherReg = await other.call("/api/auth/register", {
    method: "POST",
    body: { username: `img_x_${suffix}`, displayName: "Other User", password: "auction123" },
  });
  expect("another account is created", otherReg.status === 201, JSON.stringify(otherReg.data));

  /* ---------------- public avatar ---------------- */
  const avatar1 = await owner.call("/api/me/avatar", { method: "POST", body: { dataUrl: TINY_PNG } });
  expect("a valid avatar uploads", avatar1.status === 200, JSON.stringify(avatar1.data));
  const avatarPath = avatar1.data.avatarPath;
  const anonAvatar = await fetch(base + avatarPath);
  expect("an anonymous visitor can load a public avatar", anonAvatar.status === 200, anonAvatar.status);
  expect("the public avatar is served as an image", anonAvatar.headers.get("content-type") === "image/png", anonAvatar.headers.get("content-type"));
  expect(
    "the public avatar has an anonymous-safe cache policy",
    /public/.test(anonAvatar.headers.get("cache-control") || "") && !/no-store/.test(anonAvatar.headers.get("cache-control") || ""),
    anonAvatar.headers.get("cache-control")
  );
  const otherViewsAvatar = await other.call(avatarPath);
  expect("another signed-in user can load a public avatar", otherViewsAvatar.status === 200, otherViewsAvatar.status);

  /* ---------------- private upload ---------------- */
  const privateImage = await uploads.storeImage(db, ownerId, TINY_PNG, { visibility: "private", kind: "private" });
  const ownerReadsPrivate = await owner.call(privateImage.url);
  expect("the owner can read a private upload", ownerReadsPrivate.status === 200, ownerReadsPrivate.status);
  expect(
    "a private upload is never cached",
    /no-store/.test(ownerReadsPrivate.headers.get("cache-control") || ""),
    ownerReadsPrivate.headers.get("cache-control")
  );
  const anonReadsPrivate = await fetch(base + privateImage.url);
  expect("an anonymous visitor cannot read a private upload", anonReadsPrivate.status === 404, anonReadsPrivate.status);
  expect(
    "the private denial is not cacheable",
    /no-store/.test(anonReadsPrivate.headers.get("cache-control") || ""),
    anonReadsPrivate.headers.get("cache-control")
  );
  const otherReadsPrivate = await other.call(privateImage.url);
  expect("another account cannot read a private upload", otherReadsPrivate.status === 404, otherReadsPrivate.status);

  /* ---------------- guessing and traversal ---------------- */
  const guessed = await owner.call("/uploads/0000000000000000-00000000000000000000000000000000.png");
  expect("a guessed filename that does not exist is refused", guessed.status === 404, guessed.status);
  for (const attempt of [
    "/uploads/../server/db.js",
    "/uploads/%2e%2e%2fserver%2fdb.js",
    "/uploads/..%2f..%2fserver.js",
    "/uploads/%2Fetc%2Fpasswd",
    "/uploads/%00.png",
    "/uploads/sub/dir.png",
  ]) {
    const res = await fetch(base + attempt);
    expect(`traversal or malformed path is refused: ${attempt}`, res.status === 404, res.status);
  }
  expect(
    "a path traversal attempt cannot return server source",
    !(await (await fetch(base + "/uploads/%2e%2e%2fserver%2fdb.js")).text()).includes("require(")
  );

  /* ---------------- MIME and format validation ---------------- */
  const mismatch = await owner.call("/api/me/avatar", { method: "POST", body: { dataUrl: jpegBytes } });
  expect("a JPEG announced as PNG is refused", mismatch.status === 422, `${mismatch.status} ${JSON.stringify(mismatch.data)}`);
  const pngAsJpeg = `data:image/jpeg;base64,${TINY_PNG.split(",")[1]}`;
  const pngAsJpegRes = await owner.call("/api/me/avatar", { method: "POST", body: { dataUrl: pngAsJpeg } });
  expect("a PNG announced as JPEG is refused", pngAsJpegRes.status === 422, pngAsJpegRes.status);
  const svg = "data:image/svg+xml;base64," + Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64");
  const svgRes = await owner.call("/api/me/avatar", { method: "POST", body: { dataUrl: svg } });
  expect("an SVG upload is refused", svgRes.status === 422, svgRes.status);
  const text = "data:text/plain;base64,aGVsbG8=";
  const textRes = await owner.call("/api/me/avatar", { method: "POST", body: { dataUrl: text } });
  expect("a non-image data URL is refused", textRes.status === 422, textRes.status);

  const oversized = "data:image/png;base64," + Buffer.concat([
    fileFromDataUrl(TINY_PNG),
    Buffer.alloc(MAX_BYTES + 100, 0),
  ]).toString("base64");
  const oversizedRes = await owner.call("/api/me/avatar", { method: "POST", body: { dataUrl: oversized } });
  expect("an oversized image is refused", oversizedRes.status === 413, oversizedRes.status);

  const beforeBad = await usage(ownerId);
  const diskBeforeBad = diskCount();
  await owner.call("/api/me/avatar", { method: "POST", body: { dataUrl: jpegBytes } });
  const afterBad = await usage(ownerId);
  expect("a rejected upload reserves no quota", beforeBad.files === afterBad.files && beforeBad.bytes === afterBad.bytes, { beforeBad, afterBad });
  expect("a rejected upload writes no file", diskCount() === diskBeforeBad, { diskBeforeBad, diskNow: diskCount() });

  /* ---------------- quota exhaustion leaves no orphans ---------------- */
  // The avatar already uses one of three files; two posts fill the account.
  const post1 = await owner.call("/api/community/posts", {
    method: "POST",
    body: { category: "Discussions", title: `Quota one ${suffix}`, body: "body", imageDataUrl: TINY_PNG },
  });
  const post2 = await owner.call("/api/community/posts", {
    method: "POST",
    body: { category: "Discussions", title: `Quota two ${suffix}`, body: "body", imageDataUrl: TINY_PNG },
  });
  expect("two post images are accepted", post1.status === 201 && post2.status === 201, [post1.status, post2.status]);
  const fullUsage = await usage(ownerId);
  expect("the account is at its file limit", fullUsage.files === 4, fullUsage);
  const diskBeforeQuota = diskCount();
  const overQuota = await owner.call("/api/community/posts", {
    method: "POST",
    body: { category: "Discussions", title: `Quota three ${suffix}`, body: "body", imageDataUrl: TINY_PNG },
  });
  expect("an upload beyond the file quota is refused", overQuota.status === 413, `${overQuota.status} ${JSON.stringify(overQuota.data)}`);
  expect("a quota refusal writes no file", diskCount() === diskBeforeQuota, { diskBeforeQuota, diskNow: diskCount() });
  expect("a quota refusal does not change the counters", (await usage(ownerId)).files === 4);
  const postRows = await db.query("select count(*)::int n from community_posts where user_id=$1 and image_path is not null", [ownerId]);
  expect("a quota refusal creates no post row", postRows.rows[0].n === 2, postRows.rows[0]);

  /* ---------------- post image is public, deletion refunds ---------------- */
  const feed = await owner.call("/api/community");
  const imagePosts = (feed.data.posts || []).filter((p) => p.title.startsWith("Quota "));
  const firstImage = imagePosts.find((p) => p.title === `Quota one ${suffix}`);
  const anonPostImage = await fetch(base + firstImage.image_path);
  expect("an anonymous visitor can load a public post image", anonPostImage.status === 200, anonPostImage.status);
  const del = await owner.call(`/api/community/posts/${post1.data.id}`, { method: "DELETE" });
  expect("the author can delete the post", del.status === 200, del.status);
  const afterDelete = await usage(ownerId);
  expect("deleting a post refunds its file and bytes", afterDelete.files === 3 && afterDelete.bytes < fullUsage.bytes, { afterDelete, fullUsage });
  const deletedImage = await fetch(base + firstImage.image_path);
  expect("the deleted post image is gone", deletedImage.status === 404, deletedImage.status);

  /* ---------------- avatar replacement refunds the old file ---------------- */
  const beforeReplace = await usage(ownerId);
  const avatar2 = await owner.call("/api/me/avatar", { method: "POST", body: { dataUrl: TINY_PNG } });
  expect("a replacement avatar is accepted", avatar2.status === 200, avatar2.status);
  const afterReplace = await usage(ownerId);
  expect("replacing an avatar keeps the file count stable", afterReplace.files === beforeReplace.files, { beforeReplace, afterReplace });
  expect("the previous avatar file is removed", (await fetch(base + avatarPath)).status === 404);

  /* ---------------- another account cannot modify or delete ---------------- */
  const otherDelete = await other.call("/api/me/avatar", { method: "DELETE" });
  expect("another account's delete succeeds for its own (empty) avatar", otherDelete.status === 200, otherDelete.status);
  const ownerRow = await db.query("select avatar_path from users where id=$1", [ownerId]);
  expect("the owner avatar is untouched by another account", ownerRow.rows[0].avatar_path === avatar2.data.avatarPath, ownerRow.rows[0]);
  const foreignPostDelete = await other.call(`/api/community/posts/${post2.data.id}`, { method: "DELETE" });
  expect("another account cannot delete the owner's post", foreignPostDelete.status === 403, foreignPostDelete.status);
  const ownerPrivateAfter = await owner.call(privateImage.url);
  expect("the private image still exists after failed foreign deletes", ownerPrivateAfter.status === 200, ownerPrivateAfter.status);

  /* ---------------- session expiry and revocation ---------------- */
  const ownerCookie = owner.cookie;
  const tokenValue = ownerCookie.split("; ").find((part) => part.startsWith("bv_session=")).split("=")[1];
  await db.query("update sessions set expires_at = now() - interval '1 minute' where token=$1", [hashSessionToken(tokenValue)]);
  const expiredPrivate = await fetch(base + privateImage.url, { headers: { cookie: ownerCookie } });
  expect("an expired session cannot read a private upload", expiredPrivate.status === 404, expiredPrivate.status);
  const expiredApi = await owner.call("/api/me");
  expect("an expired session is rejected by the API too", expiredApi.status === 401, expiredApi.status);

  // A fresh session, then revoke it server-side (as logout or password reset does).
  const relogin = await owner.call("/api/auth/login", { method: "POST", body: { username: `img_o_${suffix}`, password: "auction123" } });
  expect("the owner can sign in again", relogin.status === 200, relogin.status);
  const freshCookie = owner.cookie;
  const freshPrivate = await fetch(base + privateImage.url, { headers: { cookie: freshCookie } });
  expect("the new session can read the private upload", freshPrivate.status === 200, freshPrivate.status);
  await db.query("delete from sessions where user_id=$1", [ownerId]);
  const revokedPrivate = await fetch(base + privateImage.url, { headers: { cookie: freshCookie } });
  expect("a revoked session cannot read a private upload", revokedPrivate.status === 404, revokedPrivate.status);

  const malformedCookie = await fetch(base + "/api/me", { headers: { cookie: "bv_session=%E0%A4%A" } });
  expect("a malformed session cookie is a 401, not a server error", malformedCookie.status === 401, malformedCookie.status);
  const malformedImage = await fetch(base + privateImage.url, { headers: { cookie: "bv_session=%E0%A4%A" } });
  expect("a malformed cookie cannot read a private upload", malformedImage.status === 404, malformedImage.status);

  // Logout clears the cookie; public images stay available by design, private do not.
  const logout = await owner.call("/api/auth/logout", { method: "POST", body: {} });
  expect("logout succeeds", logout.status === 200, logout.status);
  const afterLogoutPrivate = await fetch(base + privateImage.url, { headers: { cookie: freshCookie } });
  expect("the cookie from a logged-out session cannot read a private upload", afterLogoutPrivate.status === 404, afterLogoutPrivate.status);
  const afterLogoutAvatar = await fetch(base + avatar2.data.avatarPath);
  expect("a public avatar remains readable after logout (documented policy)", afterLogoutAvatar.status === 200, afterLogoutAvatar.status);

  /* ---------------- method restriction ---------------- */
  const postUpload = await fetch(base + avatar2.data.avatarPath, { method: "POST" });
  expect("uploads are read-only over HTTP", postUpload.status === 405, postUpload.status);

} catch (e) {
  console.error("image suite crashed:", e);
  process.exitCode = 1;
} finally {
  await db.end().catch(() => {});
  if (server) await server.stop().catch(() => {});
  summary();
}
