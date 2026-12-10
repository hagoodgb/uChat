import { Router } from "express";
import multer from "multer";
import fs from "fs";
import path from "path";
import { nanoid } from "nanoid";
import { db } from "../db/db.js";
import { toCardV2, fromCard, embedCardInPng, extractCardFromPng, isPng } from "../utils/pngCard.js";
import { generatePlaceholderAvatar } from "../utils/placeholderAvatar.js";
import { fetchRemote, looksLikeHtml, RemoteImportError, HTML_PAGE_MESSAGE } from "../utils/fetchRemote.js";
import { normalizeBook, toPublic as lorebookToPublic } from "./lorebooks.js";

export const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

const AVATAR_DIR = path.join(process.cwd(), "data", "avatars");

function toPublic(row) {
  const data = JSON.parse(row.data_json);
  return {
    id: row.id,
    name: row.name,
    avatarUrl: row.avatar_path ? `/data/avatars/${row.avatar_path}` : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...data,
  };
}

export function saveCharacterRow(id, fields, avatarFilename) {
  const now = new Date().toISOString();
  const data = { ...fields };
  delete data.id;
  delete data.avatarUrl;
  const exists = db.prepare("SELECT id FROM characters WHERE id = ?").get(id);
  if (exists) {
    db.prepare(
      `UPDATE characters SET name = ?, data_json = ?, avatar_path = COALESCE(?, avatar_path), updated_at = datetime('now') WHERE id = ?`
    ).run(fields.name, JSON.stringify(data), avatarFilename || null, id);
  } else {
    db.prepare(
      `INSERT INTO characters (id, name, data_json, avatar_path) VALUES (?, ?, ?, ?)`
    ).run(id, fields.name, JSON.stringify(data), avatarFilename || null);
  }
}

// If an imported card came with an embedded lorebook (SillyTavern's
// `character_book` field in the V2 spec), create it as a real lorebook and
// attach it to the newly imported character automatically — mirroring how
// SillyTavern itself offers to bring a card's lorebook along with it.
export function autoImportLorebook(characterId, characterName, characterBook) {
  if (!characterBook || !Array.isArray(characterBook.entries) || characterBook.entries.length === 0) return null;
  const book = normalizeBook(characterBook);
  const lorebookId = nanoid();
  const name = characterBook.name || `${characterName}'s Lorebook`;
  db.prepare("INSERT INTO lorebooks (id, name, book_json) VALUES (?, ?, ?)").run(
    lorebookId,
    name,
    JSON.stringify(book)
  );
  db.prepare("INSERT OR IGNORE INTO character_lorebooks (character_id, lorebook_id) VALUES (?, ?)").run(
    characterId,
    lorebookId
  );
  return { id: lorebookId, name };
}

function firstAttachedLorebook(characterId) {
  const row = db
    .prepare(
      `SELECT l.* FROM lorebooks l JOIN character_lorebooks cl ON cl.lorebook_id = l.id WHERE cl.character_id = ? LIMIT 1`
    )
    .get(characterId);
  return row ? lorebookToPublic(row) : null;
}

router.get("/", (req, res) => {
  const rows = db.prepare("SELECT * FROM characters ORDER BY updated_at DESC").all();
  res.json(rows.map(toPublic));
});

router.get("/:id", (req, res) => {
  const row = db.prepare("SELECT * FROM characters WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "not found" });
  res.json(toPublic(row));
});

// Create/update a character from plain form fields (the in-app editor).
router.post("/", (req, res) => {
  const fields = req.body;
  if (!fields.name) return res.status(400).json({ error: "name is required" });
  const id = nanoid();

  // No avatar uploaded yet — generate a placeholder so cards always render.
  const filename = `${id}.png`;
  fs.writeFileSync(path.join(AVATAR_DIR, filename), generatePlaceholderAvatar(fields.name));

  saveCharacterRow(id, fields, filename);
  res.status(201).json(toPublic(db.prepare("SELECT * FROM characters WHERE id = ?").get(id)));
});

router.put("/:id", (req, res) => {
  const row = db.prepare("SELECT * FROM characters WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "not found" });
  const existing = JSON.parse(row.data_json);
  const merged = { ...existing, name: row.name, ...req.body };
  saveCharacterRow(req.params.id, merged, null);
  res.json(toPublic(db.prepare("SELECT * FROM characters WHERE id = ?").get(req.params.id)));
});

router.delete("/:id", (req, res) => {
  const row = db.prepare("SELECT * FROM characters WHERE id = ?").get(req.params.id);
  if (row?.avatar_path) {
    fs.rm(path.join(AVATAR_DIR, row.avatar_path), { force: true }, () => {});
  }
  db.prepare("DELETE FROM characters WHERE id = ?").run(req.params.id);
  db.prepare("DELETE FROM character_lorebooks WHERE character_id = ?").run(req.params.id);
  res.status(204).end();
});

router.post("/:id/avatar", upload.single("avatar"), (req, res) => {
  const row = db.prepare("SELECT * FROM characters WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "not found" });
  if (!req.file) return res.status(400).json({ error: "no file uploaded" });
  if (!isPng(req.file.buffer)) return res.status(400).json({ error: "Avatar must be a PNG image." });
  const filename = `${req.params.id}.png`;
  fs.writeFileSync(path.join(AVATAR_DIR, filename), req.file.buffer);
  db.prepare("UPDATE characters SET avatar_path = ?, updated_at = datetime('now') WHERE id = ?").run(
    filename,
    req.params.id
  );
  res.json(toPublic(db.prepare("SELECT * FROM characters WHERE id = ?").get(req.params.id)));
});

// Import a character card from an uploaded PNG (SillyTavern-style embed).
router.post("/import-png", upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "no file uploaded" });
  try {
    const cardRaw = extractCardFromPng(req.file.buffer);
    if (!cardRaw) return res.status(400).json({ error: "No character data found embedded in this PNG." });
    const fields = fromCard(cardRaw);
    const id = nanoid();
    const filename = `${id}.png`;
    fs.writeFileSync(path.join(AVATAR_DIR, filename), req.file.buffer);
    saveCharacterRow(id, fields, filename);
    const importedLorebook = autoImportLorebook(id, fields.name, fields.characterBook);
    res.status(201).json({ ...toPublic(db.prepare("SELECT * FROM characters WHERE id = ?").get(id)), importedLorebook });
  } catch (err) {
    res.status(500).json({ error: `Failed to import card: ${err.message}` });
  }
});

// Import a character card from a URL — either a raw JSON card or a PNG
// with an embedded card (e.g. a chub.ai / janitorai-style direct link).
router.post("/import-url", async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: "Paste a link to import from." });
  try {
    const { buffer, contentType } = await fetchRemote(url);

    let fields, avatarBuffer;
    if (isPng(buffer)) {
      let cardRaw;
      try {
        cardRaw = extractCardFromPng(buffer);
      } catch {
        throw new RemoteImportError("That image couldn't be read — it may be corrupted or not a real PNG.");
      }
      if (!cardRaw) throw new RemoteImportError("That PNG doesn't contain any embedded character card data.");
      fields = fromCard(cardRaw);
      avatarBuffer = buffer;
    } else if (looksLikeHtml(buffer, contentType)) {
      throw new RemoteImportError(HTML_PAGE_MESSAGE);
    } else {
      let json;
      try {
        json = JSON.parse(buffer.toString("utf8"));
      } catch {
        throw new RemoteImportError(
          "That link isn't a PNG card or a JSON card file, so it couldn't be imported."
        );
      }
      const named = json?.data?.name || json?.name;
      if (!named) throw new RemoteImportError("That file doesn't look like a character card (no character name found).");
      fields = fromCard(json);
    }

    const id = nanoid();
    const filename = `${id}.png`;
    fs.writeFileSync(
      path.join(AVATAR_DIR, filename),
      avatarBuffer || generatePlaceholderAvatar(fields.name)
    );
    saveCharacterRow(id, fields, filename);
    const importedLorebook = autoImportLorebook(id, fields.name, fields.characterBook);
    res.status(201).json({ ...toPublic(db.prepare("SELECT * FROM characters WHERE id = ?").get(id)), importedLorebook });
  } catch (err) {
    if (err instanceof RemoteImportError) return res.status(400).json({ error: err.message });
    res.status(500).json({ error: `Something went wrong importing that link: ${err.message}` });
  }
});

// Export a character as a SillyTavern-compatible PNG card.
router.get("/:id/export-png", (req, res) => {
  const row = db.prepare("SELECT * FROM characters WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "not found" });
  const lorebook = firstAttachedLorebook(req.params.id);
  const fields = {
    id: row.id,
    ...JSON.parse(row.data_json),
    name: row.name,
    characterBook: lorebook
      ? { name: lorebook.name, description: lorebook.description, entries: lorebook.entries }
      : undefined,
  };
  const card = toCardV2(fields);

  const basePngPath = row.avatar_path
    ? path.join(AVATAR_DIR, row.avatar_path)
    : null;
  // Avatars saved before uploads were validated may not actually be PNGs
  // (e.g. a JPEG saved as .png) — fall back to the placeholder rather than
  // failing the whole export.
  const storedPng = basePngPath && fs.existsSync(basePngPath) ? fs.readFileSync(basePngPath) : null;
  const basePng = isPng(storedPng) ? storedPng : generatePlaceholderAvatar(row.name);

  const outPng = embedCardInPng(basePng, card);
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Content-Disposition", `attachment; filename="${row.name.replace(/[^a-z0-9]/gi, "_")}.png"`);
  res.send(outPng);
});

// Export as plain JSON card (V2 spec) for tools that don't want a PNG.
router.get("/:id/export-json", (req, res) => {
  const row = db.prepare("SELECT * FROM characters WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "not found" });
  const lorebook = firstAttachedLorebook(req.params.id);
  const fields = {
    id: row.id,
    ...JSON.parse(row.data_json),
    name: row.name,
    characterBook: lorebook
      ? { name: lorebook.name, description: lorebook.description, entries: lorebook.entries }
      : undefined,
  };
  res.json(toCardV2(fields));
});
