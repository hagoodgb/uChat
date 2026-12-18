// Dev tool: bring data from another uChat data folder into this install.
//
//   cd backend
//   npm run import-data -- <path-to-old-data-folder> [--dry-run] [--connections]
//   npm run import-data                         (no path: only re-scan this install's own avatars)
//   (setup.js runs the no-path form for you, with --quiet)
//
// Why dropping files into data/avatars/ isn't enough: avatars are just the
// pictures. Characters, personas, lorebooks and chats live as rows in
// data/studio.db, so an avatar with no matching row never shows up in the
// app. This script does two things:
//
//  1. MERGE — if the old folder has a studio.db, copy its rows (characters,
//     personas, lorebooks + attachments, chats + messages, settings
//     profiles) into the current database and copy any avatar files that
//     are missing here. Rows whose id already exists are left untouched, so
//     it's safe to run more than once.
//  2. RECOVER — any character avatar in this install's avatars folder with
//     no database row is checked for an embedded character card (cards
//     imported from PNG keep theirs). If found, the character (and its
//     embedded lorebook) is recreated. Avatars without one — e.g. persona
//     pictures, or characters made in the editor — hold no name or text, so
//     they can only be reported, not rebuilt; that data lives in studio.db.
//
// --connections also copies saved API connections. Their keys are encrypted
// with the old install's ENCRYPTION_KEY, so only ones that decrypt with THIS
// install's key are copied (copy the old .env's key over to keep them).
// --dry-run reports what would happen and changes nothing.
//
// Tip: if the old folder came from a running server, copy studio.db together
// with studio.db-wal / studio.db-shm if they exist, or stop the old server
// first, so recent changes aren't left behind.

import fs from "fs";
import path from "path";
import "dotenv/config";
import { db } from "../src/db/db.js";
import { decryptSecret } from "../src/utils/crypto.js";
import { extractCardFromPng, fromCard, isPng } from "../src/utils/pngCard.js";
import { saveCharacterRow, autoImportLorebook } from "../src/routes/characters.js";
import { nanoid } from "nanoid";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const withConnections = args.includes("--connections");
const quiet = args.includes("--quiet"); // say nothing when there is nothing to report (used by setup.js)
const oldDirArg = args.find((a) => !a.startsWith("--"));

const AVATAR_DIR = path.join(process.cwd(), "data", "avatars");
const log = (...m) => console.log(...m);

function mergeTable(table, columnsFilter) {
  const mainCols = db.prepare(`PRAGMA main.table_info(${table})`).all().map((c) => c.name);
  const oldCols = db.prepare(`PRAGMA old.table_info(${table})`).all().map((c) => c.name);
  if (oldCols.length === 0) return 0; // table doesn't exist in the old DB
  const cols = mainCols.filter((c) => oldCols.includes(c));
  const list = cols.map((c) => `"${c}"`).join(", ");
  const where = columnsFilter ? ` WHERE ${columnsFilter}` : "";
  const info = db.prepare(`INSERT OR IGNORE INTO main.${table} (${list}) SELECT ${list} FROM old.${table}${where}`).run();
  return info.changes;
}

function copyMissingAvatars(oldAvatarDir) {
  if (!fs.existsSync(oldAvatarDir)) return 0;
  let copied = 0;
  for (const f of fs.readdirSync(oldAvatarDir)) {
    const dest = path.join(AVATAR_DIR, f);
    if (fs.existsSync(dest)) continue;
    if (!dryRun) fs.copyFileSync(path.join(oldAvatarDir, f), dest);
    copied++;
  }
  return copied;
}

function mergeFromOld(oldDir) {
  const oldDb = path.join(oldDir, "studio.db");
  if (!fs.existsSync(oldDb)) {
    log(`No studio.db in ${oldDir} — skipping the database merge (avatars only).`);
  } else {
    db.prepare("ATTACH DATABASE ? AS old").run(oldDb);
    const run = db.transaction(() => {
      const counts = {};
      for (const t of ["characters", "personas", "lorebooks", "settings_profiles", "chats"]) counts[t] = mergeTable(t);
      counts.character_lorebooks = mergeTable("character_lorebooks");
      counts.chat_lorebooks = mergeTable("chat_lorebooks");
      // Only messages whose chat exists here (new, or already present).
      counts.messages = mergeTable("messages", "chat_id IN (SELECT id FROM main.chats)");

      if (withConnections) {
        const rows = db.prepare("SELECT id, api_key_encrypted FROM old.connection_profiles").all();
        const usable = [];
        let skipped = 0;
        for (const r of rows) {
          try {
            if (r.api_key_encrypted) decryptSecret(r.api_key_encrypted);
            usable.push(r.id);
          } catch {
            skipped++;
          }
        }
        const ids = usable.map((id) => `'${id.replace(/'/g, "''")}'`).join(",");
        counts.connection_profiles = usable.length ? mergeTable("connection_profiles", `id IN (${ids})`) : 0;
        if (skipped) log(`  ${skipped} connection(s) skipped: their API keys don't decrypt with this install's ENCRYPTION_KEY.`);
      }
      if (dryRun) throw Object.assign(new Error("dry-run"), { counts });
      return counts;
    });
    let counts;
    try {
      counts = run();
    } catch (err) {
      if (err.message !== "dry-run") throw err;
      counts = err.counts; // rolled back on purpose
    }
    db.exec("DETACH DATABASE old");
    log(`${dryRun ? "Would add" : "Added"} from old database:`);
    for (const [t, n] of Object.entries(counts)) log(`  ${t}: ${n}`);
  }
  const copied = copyMissingAvatars(path.join(oldDir, "avatars"));
  log(`${dryRun ? "Would copy" : "Copied"} ${copied} avatar file(s).`);
}

function recoverOrphanAvatars() {
  const known = new Set(
    [
      ...db.prepare("SELECT id, avatar_path FROM characters").all().flatMap((r) => [r.id, r.avatar_path]),
      ...db.prepare("SELECT avatar_path FROM personas").all().map((r) => r.avatar_path),
    ].filter(Boolean)
  );
  const recovered = [];
  const unrecoverable = [];
  for (const f of fs.existsSync(AVATAR_DIR) ? fs.readdirSync(AVATAR_DIR) : []) {
    if (!f.toLowerCase().endsWith(".png") || known.has(f)) continue;
    const id = f.slice(0, -4);
    let card = null;
    try {
      const buf = fs.readFileSync(path.join(AVATAR_DIR, f));
      if (isPng(buf) && !f.startsWith("persona-")) card = extractCardFromPng(buf);
    } catch {
      // unreadable / malformed PNG — treated as having no card
    }
    if (!card) {
      unrecoverable.push(f);
      continue;
    }
    const fields = fromCard(card);
    if (!dryRun) {
      saveCharacterRow(id, fields, f);
      autoImportLorebook(id, fields.name, fields.characterBook);
    }
    recovered.push(`${fields.name} (${f})`);
  }
  if (quiet && !recovered.length && !unrecoverable.length) return;
  if (recovered.length || !quiet) {
    log(`${dryRun ? "Would recover" : "Recovered"} ${recovered.length} character(s) from embedded cards in avatars/:`);
    recovered.forEach((r) => log(`  + ${r}`));
  }
  if (unrecoverable.length) {
    log(`${unrecoverable.length} avatar file(s) have no database row and no embedded card, so can't be rebuilt:`);
    unrecoverable.forEach((f) => log(`  ? ${f}`));
    log("  (Their names/text live in the old studio.db — run this with the old data folder to bring them over.)");
  }
}

if (oldDirArg) {
  const oldDir = path.resolve(oldDirArg);
  if (!fs.existsSync(oldDir) || !fs.statSync(oldDir).isDirectory()) {
    console.error(`Not a folder: ${oldDir}`);
    process.exit(1);
  }
  if (oldDir === path.join(process.cwd(), "data")) {
    console.error("That's this install's own data folder — omit the path to just re-scan it.");
    process.exit(1);
  }
  log(`Importing from ${oldDir}${dryRun ? " (dry run)" : ""}`);
  mergeFromOld(oldDir);
}
if (dryRun && oldDirArg) {
  log("(Dry run: the avatar-recovery scan is skipped here because it depends on the merge actually happening.)");
} else {
  recoverOrphanAvatars();
}
if (dryRun) log("\nDry run — nothing was changed.");
