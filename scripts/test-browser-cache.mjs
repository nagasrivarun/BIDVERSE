// BIDVERSE browser logout and image-cache regression test.
//
// Runs a real Chromium through Playwright against a running server and proves
// that a private image cannot be recovered through the browser cache after
// logout, while intentionally public images keep working.
//
// Requirements:
//   npm install --no-save playwright && npx playwright install chromium
//   DATABASE_URL=... BASE_URL=http://127.0.0.1:3000 node scripts/test-browser-cache.mjs
//
// It creates two accounts and one private image in the target database/upload
// directory, so run it against a test server, never production.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { storeImage } = require("../server/uploads.js");
const pg = require("pg");

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const DATABASE_URL = process.env.DATABASE_URL;
const pass = "auction123";
const suffix = Math.random().toString(36).slice(2, 8);
let passed = 0;
let failed = 0;
const ok = (name, condition, detail) => {
  if (condition) {
    passed += 1;
    console.log(`ok   ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
  }
};

let chromium;
try {
  ({ chromium } = await import("playwright"));
} catch {
  console.log("SKIP browser cache test: Playwright is not installed in this environment.");
  console.log("Run: npm install --no-save playwright && npx playwright install chromium");
  process.exit(0);
}
if (!DATABASE_URL) {
  console.error("DATABASE_URL is required: the private fixture needs the upload accounting tables");
  process.exit(1);
}

const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function api(path, { method = "GET", body, cookie } = {}) {
  const res = await fetch(BASE_URL + path, {
    method,
    headers: { ...(method === "GET" ? {} : { "content-type": "application/json" }), ...(cookie ? { cookie } : {}) },
    body: method === "GET" ? undefined : JSON.stringify(body || {}),
  });
  const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return { res, cookie: cookies.map((c) => c.split(";")[0]).join("; "), data: await res.json().catch(() => null) };
}

async function register(name) {
  const out = await api("/api/auth/register", {
    method: "POST",
    body: { username: name, displayName: `Browser ${name}`, password: pass },
  });
  if (out.res.status !== 201) throw new Error(`register ${name}: ${out.res.status} ${JSON.stringify(out.data)}`);
  return { user: out.data.user, cookie: out.cookie };
}

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
let browser;
try {
  const a = await register(`browser_a_${suffix}`);
  const b = await register(`browser_b_${suffix}`);
  const avatar = await api("/api/me/avatar", { method: "POST", body: { dataUrl: png }, cookie: a.cookie });
  if (avatar.res.status !== 200) throw new Error(`avatar: ${avatar.res.status}`);
  const privateImage = await storeImage(pool, a.user.id, png, { visibility: "private", kind: "private" });
  const privateUrl = privateImage.url;
  const publicUrl = avatar.data.avatarPath;

  browser = await chromium.launch();
  const ctxA = await browser.newContext();
  const page = await ctxA.newPage();
  await page.goto(BASE_URL + "/", { waitUntil: "domcontentloaded" });
  const login = await page.evaluate(
    async ({ username, password }) =>
      (
        await fetch("/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username, password }),
        })
      ).status,
    { username: a.user.username, password: pass }
  );
  ok("user A can sign in", login === 200, login);
  await page.reload({ waitUntil: "domcontentloaded" });

  const before = await page.evaluate(async (url) => {
    const r = await fetch(url);
    return { status: r.status, cc: r.headers.get("cache-control"), vary: r.headers.get("vary") };
  }, privateUrl);
  ok("A can load the private image", before.status === 200, before.status);
  ok("the private image is marked no-store", /no-store/.test(before.cc || ""), before.cc);
  ok("the private image varies on Cookie", /cookie/i.test(before.vary || ""), before.vary);
  const publicBefore = await page.evaluate(async (url) => {
    const r = await fetch(url);
    return { status: r.status, cc: r.headers.get("cache-control") };
  }, publicUrl);
  ok("the public image loads and is cacheable", publicBefore.status === 200 && /public/.test(publicBefore.cc || ""), publicBefore);

  await page.evaluate((url) => {
    const img = document.createElement("img");
    img.id = "qa-private-image";
    img.src = url;
    document.body.appendChild(img);
  }, privateUrl);
  await page.waitForTimeout(500);
  const loadedInDom = await page.evaluate(() => document.getElementById("qa-private-image")?.naturalWidth || 0);
  ok("the private image paints while A is signed in", loadedInDom > 0, loadedInDom);

  await page.getByRole("button", { name: "Account settings" }).click();
  await page.getByRole("button", { name: "Sign out" }).waitFor({ state: "visible", timeout: 10000 });
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForTimeout(1000);

  const afterLogout = await page.evaluate(async () => ({ me: (await fetch("/api/me")).status, cookie: document.cookie }));
  ok("logout ends the session", afterLogout.me === 401, afterLogout.me);
  ok("logout clears the session cookie", !afterLogout.cookie.includes("bv_session="), afterLogout.cookie);

  const forceCache = await page.evaluate(async (url) => {
    const r = await fetch(url, { cache: "force-cache" });
    return { status: r.status, cc: r.headers.get("cache-control") };
  }, privateUrl);
  ok("a force-cache request after logout cannot reuse the private image", forceCache.status === 404, forceCache.status);
  ok("the cache denial stays no-store", /no-store/.test(forceCache.cc || ""), forceCache.cc);

  const imgAfter = await page.evaluate(async (url) => {
    const img = document.createElement("img");
    img.src = url;
    const outcome = await new Promise((resolve) => {
      img.onload = () => resolve("loaded");
      img.onerror = () => resolve("error");
      setTimeout(() => resolve("timeout"), 4000);
    });
    return { outcome, width: img.naturalWidth };
  }, privateUrl);
  ok("a new <img> for the private image fails after logout", imgAfter.outcome === "error" && imgAfter.width === 0, imgAfter);

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(600);
  const afterReload = await page.evaluate(async (url) => ({
    me: (await fetch("/api/me")).status,
    refs: [...document.images].map((i) => i.getAttribute("src")).filter((s) => s && s.startsWith("/uploads/")),
    publicStatus: (await fetch(url)).status,
    sw: navigator.serviceWorker ? (await navigator.serviceWorker.getRegistrations()).length : 0,
    caches: typeof caches !== "undefined" ? await caches.keys() : [],
  }), publicUrl);
  ok("reload keeps the viewer signed out", afterReload.me === 401, afterReload.me);
  ok("no user upload reference remains in the UI after reload", afterReload.refs.length === 0, afterReload.refs);
  ok("the public image stays readable after logout", afterReload.publicStatus === 200, afterReload.publicStatus);
  ok("no service worker is registered", afterReload.sw === 0, afterReload.sw);
  ok("no application cache stores the private image", afterReload.caches.length === 0, afterReload.caches);

  await page.goBack({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(500);
  const afterBack = await page.evaluate(async () => ({
    me: (await fetch("/api/me")).status,
    refs: [...document.images].map((i) => i.getAttribute("src")).filter((s) => s && s.startsWith("/uploads/")),
  }));
  ok("browser Back does not restore a signed-in view", afterBack.me === 401, afterBack.me);
  ok("browser Back shows no upload reference", afterBack.refs.length === 0, afterBack.refs);

  const direct = await ctxA.newPage();
  const directRes = await direct.goto(BASE_URL + privateUrl, { waitUntil: "domcontentloaded" });
  ok("opening the private image URL directly is refused", directRes.status() === 404, directRes.status());
  await direct.close();

  const anonCtx = await browser.newContext();
  const anon = await anonCtx.newPage();
  await anon.goto(BASE_URL + "/", { waitUntil: "domcontentloaded" });
  const anonResult = await anon.evaluate(async ({ priv, pub }) => ({
    me: (await fetch("/api/me")).status,
    priv: (await fetch(priv)).status,
    pub: (await fetch(pub)).status,
  }), { priv: privateUrl, pub: publicUrl });
  ok("an anonymous visitor cannot read the private image", anonResult.priv === 404, anonResult.priv);
  ok("an anonymous visitor can read the public image", anonResult.pub === 200, anonResult.pub);
  await anonCtx.close();

  const bCtx = await browser.newContext();
  const bPage = await bCtx.newPage();
  await bPage.goto(BASE_URL + "/", { waitUntil: "domcontentloaded" });
  const bLogin = await bPage.evaluate(
    async ({ username, password }) =>
      (
        await fetch("/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username, password }),
        })
      ).status,
    { username: b.user.username, password: pass }
  );
  const bResult = await bPage.evaluate(async ({ priv, pub }) => ({
    me: (await fetch("/api/me")).status,
    priv: (await fetch(priv)).status,
    pub: (await fetch(pub)).status,
  }), { priv: privateUrl, pub: publicUrl });
  ok("user B can sign in", bLogin === 200, bLogin);
  ok("user B cannot read A's private image", bResult.priv === 404, bResult.priv);
  ok("user B can read A's public image", bResult.pub === 200, bResult.pub);
  await bCtx.close();
} catch (e) {
  failed += 1;
  console.error("browser cache test crashed:", e);
} finally {
  if (browser) await browser.close().catch(() => {});
  await pool.end().catch(() => {});
  console.log(`\n${passed} passed · ${failed} failed`);
  if (failed) process.exitCode = 1;
}
