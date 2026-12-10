import fetch from "node-fetch";

// Downloads a user-supplied URL for the character/lorebook "import from URL"
// features. Any http(s) address is allowed (new card-hosting sites should
// just work, with no code change) — the limits here only keep a bad link
// from hanging the app or filling memory, and every failure is turned into
// a plain-language message the person can act on.

export const MAX_IMPORT_BYTES = 50 * 1024 * 1024; // 50 MB
export const IMPORT_TIMEOUT_MS = 20_000;

// Thrown with a message that's safe and useful to show directly in the UI.
export class RemoteImportError extends Error {}

function describeStatus(status) {
  if (status === 404 || status === 410)
    return `The link wasn't found (HTTP ${status}). It may be mistyped, or the card may have been removed.`;
  if (status === 401 || status === 403)
    return `The site refused access (HTTP ${status}). The card may be private or need a login — try downloading the file yourself and importing it instead.`;
  if (status === 429) return "The site is rate-limiting requests (HTTP 429). Wait a minute and try again.";
  if (status >= 500) return `The site had a problem on its end (HTTP ${status}). Try again later.`;
  return `The site returned an error (HTTP ${status}).`;
}

export function looksLikeHtml(buffer, contentType = "") {
  if (contentType.toLowerCase().includes("text/html")) return true;
  const head = buffer.subarray(0, 512).toString("utf8").trimStart().toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html");
}

// Returns { buffer, contentType }.
export async function fetchRemote(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl).trim());
  } catch {
    throw new RemoteImportError(
      "That doesn't look like a valid web address. Paste the full link, starting with http:// or https://."
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new RemoteImportError("Only http:// and https:// links can be imported.");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMPORT_TIMEOUT_MS);
  const tooLarge = () =>
    new RemoteImportError(`That file is larger than the ${MAX_IMPORT_BYTES / 1024 / 1024} MB import limit.`);

  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new RemoteImportError(describeStatus(res.status));

    const declared = Number(res.headers.get("content-length"));
    if (declared > MAX_IMPORT_BYTES) throw tooLarge();

    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > MAX_IMPORT_BYTES) {
        controller.abort();
        throw tooLarge();
      }
      chunks.push(chunk);
    }
    return { buffer: Buffer.concat(chunks), contentType: res.headers.get("content-type") || "" };
  } catch (err) {
    if (err instanceof RemoteImportError) throw err;
    if (err.name === "AbortError") {
      throw new RemoteImportError(
        `The site didn't finish responding within ${IMPORT_TIMEOUT_MS / 1000} seconds. Check the link, or try again later.`
      );
    }
    const code = err.code || err.cause?.code || "";
    if (code === "ENOTFOUND" || code === "EAI_AGAIN")
      throw new RemoteImportError(`Couldn't find "${url.hostname}". Check the link for typos and your internet connection.`);
    if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "ETIMEDOUT")
      throw new RemoteImportError(`Couldn't connect to "${url.hostname}". The site may be down, or the link may be wrong.`);
    if (String(code).startsWith("CERT") || String(code).includes("SSL") || /certificate/i.test(err.message))
      throw new RemoteImportError(`"${url.hostname}" has a security-certificate problem, so the import was blocked.`);
    throw new RemoteImportError(`Couldn't download that link: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

export const HTML_PAGE_MESSAGE =
  "That link opens a web page, not a card file. Look for the site's direct download link (it should end in .png or .json), or download the card and use Import PNG instead.";
