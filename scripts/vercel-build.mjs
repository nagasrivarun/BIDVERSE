/**
 * Builds the static frontend for Vercel.
 *
 * Vercel cannot host the Node/WebSocket auction server, so this copies the SPA
 * into public/ and points it at the separately hosted API using the API_ORIGIN
 * environment variable. WebSockets connect to the same origin over wss://.
 *
 * Required Vercel environment variable: API_ORIGIN (e.g. https://bidverse-api.onrender.com)
 */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const out = path.join(root, "public");
const apiOrigin = String(process.env.API_ORIGIN || "").trim().replace(/\/+$/, "");

if (!apiOrigin && process.env.VERCEL_ENV === "production") {
  console.error("API_ORIGIN must be set for a production Vercel build (the API server origin).");
  process.exit(1);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

let html = readFileSync(path.join(root, "index.html"), "utf8");
html = html.replace(/<meta name="bidverse-api" content="[^"]*">/, `<meta name="bidverse-api" content="${apiOrigin}">`);
writeFileSync(path.join(out, "index.html"), html);

for (const file of ["app.js", "styles.css", "pages.css"]) {
  cpSync(path.join(root, file), path.join(out, file));
}
cpSync(path.join(root, "images"), path.join(out, "images"), { recursive: true });

console.log(`built public/ with API origin ${apiOrigin || "(same origin)"}`);
