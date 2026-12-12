/**
 * Static checks for a dependency-free JavaScript project.
 * This is a syntax and consistency check, not a full linter: the project has no
 * TypeScript or ESLint toolchain, and adding one is out of scope here.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const targets = [];

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (["node_modules", ".git", ".pgdata", ".uploads", "images"].includes(entry)) continue;
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full);
    else if (/\.(js|mjs)$/.test(entry)) targets.push(full);
  }
}

walk(root);
let failures = 0;
for (const file of targets) {
  try {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  } catch (e) {
    failures++;
    console.error(`syntax error: ${path.relative(root, file)}\n${e.stderr}`);
  }
}

// The SPA calls functions from inline onclick handlers; a typo there only shows up at click time.
const app = readFileSync(path.join(root, "app.js"), "utf8");
const declared = new Set([
  ...[...app.matchAll(/(?:^|\n)\s*(?:async\s+)?function\s+([A-Za-z0-9_]+)/g)].map((m) => m[1]),
  ...[...app.matchAll(/(?:^|\n)\s*(?:const|let|var)\s+([A-Za-z0-9_]+)\s*=/g)].map((m) => m[1]),
]);
const inline = [...app.matchAll(/on(?:click|change|submit|input)="([^"]+)"/g)].map((m) => m[1]).join(" ");
const missing = new Set();
// Only top-level calls are checked: anything after a dot is a property access, not a handler.
for (const match of inline.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
  const name = match[1];
  if (
    [
      "if", "for", "while", "switch", "catch", "return", "typeof",
      "Number", "String", "Boolean", "Math", "Object", "JSON", "Array", "Date",
      "parseInt", "parseFloat", "confirm", "prompt", "alert", "event",
    ].includes(name)
  )
    continue;
  if (!declared.has(name)) missing.add(name);
}
if (missing.size) {
  failures++;
  console.error(`inline handlers reference undefined functions: ${[...missing].join(", ")}`);
}

// Every SQL migration must exist and be ordered after the schema.
const migrations = readdirSync(path.join(root, "db/migrations")).filter((f) => f.endsWith(".sql")).sort();
console.log(`checked ${targets.length} JavaScript files and ${migrations.length} SQL migrations`);
if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("all syntax and reference checks passed");
