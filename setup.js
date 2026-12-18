#!/usr/bin/env node
// One-command setup for a fresh checkout:
//
//   node setup.js            install + build + create .env with a new key
//   node setup.js --start    ...and then start the server
//   node setup.js --import <path-to-old-data-folder>
//                            ...and also merge data from another install
//                            (forwarded to backend/scripts/import-data.js)
//
// What it does (same as the manual steps in the README):
//   1. checks your Node.js version
//   2. backend:  npm install
//   3. frontend: npm install, then npm run build
//   4. backend/.env: creates it from .env.example and fills in a freshly
//      generated ENCRYPTION_KEY. An existing .env is kept, and an existing
//      valid key is NEVER replaced (saved API keys are encrypted with it —
//      a new key would make them unreadable).
//   5. runs the data import check (backend/scripts/import-data.js) on this
//      install's own data/ folder: it brings the database schema up to date
//      and rebuilds any character whose avatar is in data/avatars/ but
//      missing from the database. After a plain `git pull` your data is
//      already in place (data/ isn't part of the repo), so this is a safety
//      net, not a requirement.
//
// Safe to re-run any time, e.g. to pick up new dependencies or rebuild the
// frontend after pulling changes.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BACKEND = path.join(ROOT, "backend");
const FRONTEND = path.join(ROOT, "frontend");
const MIN_NODE_MAJOR = 22;
const startAfter = process.argv.includes("--start");
const importIdx = process.argv.indexOf("--import");
const importPath = importIdx !== -1 ? process.argv[importIdx + 1] : null;
if (importIdx !== -1 && (!importPath || importPath.startsWith("--"))) {
  console.error("✖ --import needs the path to the old data folder, e.g.  node setup.js --import ../old/backend/data");
  process.exit(1);
}

const step = (msg) => console.log(`\n==> ${msg}`);
const fail = (msg) => {
  console.error(`\n✖ ${msg}`);
  process.exit(1);
};

function run(cwd, args, label) {
  // shell on Windows so "npm" resolves to npm.cmd
  const result = spawnSync("npm", args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  if (result.error || result.status !== 0) {
    fail(`${label} failed (npm ${args.join(" ")} in ${path.relative(ROOT, cwd) || "."}). See the output above.`);
  }
}

function setupEnv() {
  const envPath = path.join(BACKEND, ".env");
  const examplePath = path.join(BACKEND, ".env.example");
  const newKey = () => crypto.randomBytes(32).toString("hex");
  const keyLine = /^ENCRYPTION_KEY=(.*)$/m;

  if (!fs.existsSync(envPath)) {
    if (!fs.existsSync(examplePath)) fail("backend/.env.example is missing, so .env can't be created.");
    const text = fs.readFileSync(examplePath, "utf8");
    fs.writeFileSync(envPath, keyLine.test(text) ? text.replace(keyLine, `ENCRYPTION_KEY=${newKey()}`) : `${text}\nENCRYPTION_KEY=${newKey()}\n`);
    console.log("Created backend/.env with a new ENCRYPTION_KEY.");
    return;
  }

  const text = fs.readFileSync(envPath, "utf8");
  const match = text.match(keyLine);
  if (match && /^[0-9a-fA-F]{64}$/.test(match[1].trim())) {
    console.log("backend/.env already has a valid ENCRYPTION_KEY — leaving it alone.");
    return;
  }
  // Missing, empty, or still the placeholder from .env.example.
  const updated = match ? text.replace(keyLine, `ENCRYPTION_KEY=${newKey()}`) : `${text.replace(/\s*$/, "\n")}ENCRYPTION_KEY=${newKey()}\n`;
  fs.writeFileSync(envPath, updated);
  console.log("backend/.env had no valid ENCRYPTION_KEY — generated one.");
}

const major = Number(process.versions.node.split(".")[0]);
if (major < MIN_NODE_MAJOR) {
  fail(
    `Node.js ${MIN_NODE_MAJOR} or newer is required (this is ${process.versions.node}). ` +
      `If you use nvm: "nvm install ${MIN_NODE_MAJOR} && nvm use ${MIN_NODE_MAJOR}", then run this again.`
  );
}

step("Installing backend dependencies");
run(BACKEND, ["install"], "Backend install");

step("Installing frontend dependencies");
run(FRONTEND, ["install"], "Frontend install");

step("Building the frontend");
run(FRONTEND, ["run", "build"], "Frontend build");

step("Setting up backend/.env");
setupEnv();

step("Checking for data to import");
{
  // Not fatal: a problem here shouldn't block an otherwise finished setup.
  const args = ["scripts/import-data.js", ...(importPath ? [path.resolve(importPath)] : ["--quiet"])];
  const result = spawnSync(process.execPath, args, { cwd: BACKEND, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  const output = (result.stdout || "").trim();
  if (output) console.log(output);
  if (result.error || result.status !== 0) {
    console.warn("⚠ The data import check didn't finish (see above). Setup itself is done; you can re-run it with: cd backend && npm run import-data");
  } else if (!output) {
    console.log("Nothing to recover — existing data in backend/data is already in place.");
  }
}

console.log("\n✔ Setup complete.");
if (startAfter) {
  step("Starting the server (Ctrl+C to stop)");
  run(BACKEND, ["start"], "Server");
} else {
  console.log("  Start it with:  cd backend && npm start   (or re-run: node setup.js --start)");
  console.log("  Then open http://localhost:8787");
}
