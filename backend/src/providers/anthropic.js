import fetch from "node-fetch";

const ANTHROPIC_VERSION = "2023-06-01";

function buildHeaders(profile, apiKey) {
  const headers = {
    "Content-Type": "application/json",
    "anthropic-version": ANTHROPIC_VERSION,
  };
  if (apiKey) headers["x-api-key"] = apiKey;
  if (profile.extraHeaders) Object.assign(headers, profile.extraHeaders);
  return headers;
}

// Anthropic has no /models list-with-auth-only-check quite like OpenAI's,
// but it does expose GET /v1/models for account-scoped listing.
export async function testConnection(profile, apiKey) {
  try {
    const res = await fetch(`${profile.baseUrl.replace(/\/$/, "")}/v1/models`, {
      headers: buildHeaders(profile, apiKey),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, message: `HTTP ${res.status}: ${text.slice(0, 300)}` };
    }
    const data = await res.json();
    const count = Array.isArray(data?.data) ? data.data.length : "unknown";
    return { ok: true, message: `Connected. ${count} model(s) available.` };
  } catch (err) {
    return { ok: false, message: `Connection failed: ${err.message}` };
  }
}

export async function listModels(profile, apiKey) {
  const res = await fetch(`${profile.baseUrl.replace(/\/$/, "")}/v1/models`, {
    headers: buildHeaders(profile, apiKey),
  });
  if (!res.ok) throw new Error(`Failed to list models: HTTP ${res.status}`);
  const data = await res.json();
  const list = Array.isArray(data?.data) ? data.data : [];
  const models = list
    .map((m) => m.id)
    .filter(Boolean)
    .sort();
  const contextLengths = {};
  for (const m of list) {
    if (!m.id) continue;
    const len = m.context_length ?? m.context_window ?? m.max_context_length ?? null;
    if (typeof len === "number" && len > 0) contextLengths[m.id] = len;
  }
  return { models, contextLengths };
}

// ---------------------------------------------------------------------------
// Turning the app's neutral message list into a valid Anthropic request.
//
// The rest of the app builds one provider-neutral list of
// { role: 'system'|'user'|'assistant', content } messages. OpenAI-style
// APIs take that as-is; Anthropic is stricter, so the conversion lives here
// (and only here — nothing about other providers changes):
//   - system text goes in a separate top-level `system` field, not in messages
//   - the first turn must be `user`, and roles must alternate (no two
//     `user` or two `assistant` messages in a row)
//   - empty messages are rejected
// ---------------------------------------------------------------------------

// Inserted before an opening assistant turn (e.g. a character's greeting),
// since the conversation must begin with the user.
export const OPENING_TURN = "(The conversation begins.)";

// Used when continuing a message on a model that rejects assistant prefill.
export const CONTINUE_PROMPT =
  "Continue your previous message from exactly where it left off. Reply with only the continuation — do not repeat any of the text above.";

export function toAnthropicRequest(messages) {
  const systemParts = [];
  const lateInstructions = [];
  const turns = [];
  let seenTurn = false;

  for (const m of messages) {
    const content = typeof m.content === "string" ? m.content : "";
    if (m.role === "system") {
      if (!content.trim()) continue;
      // System text before any chat turn is the system prompt. System text
      // placed AFTER the history (post-history instructions, the
      // "never speak for the user" guard) is meant to sit right next to
      // generation, so it's kept apart and attached to the last user turn.
      (seenTurn ? lateInstructions : systemParts).push(content);
      continue;
    }
    if (!content.trim()) continue; // Anthropic rejects empty messages
    seenTurn = true;
    const prev = turns[turns.length - 1];
    if (prev && prev.role === m.role) prev.content += `\n\n${content}`;
    else turns.push({ role: m.role, content });
  }

  if (lateInstructions.length) {
    const last = turns[turns.length - 1];
    if (last && last.role === "user") {
      last.content += `\n\n[Instructions for your next reply]\n${lateInstructions.join("\n\n")}`;
    } else {
      // Nothing to attach to (e.g. the turn being continued is the
      // assistant's own) — fall back to the top-level system prompt.
      systemParts.push(...lateInstructions);
    }
  }

  if (turns.length === 0 || turns[0].role === "assistant") turns.unshift({ role: "user", content: OPENING_TURN });

  return { system: systemParts.join("\n\n") || undefined, messages: turns };
}

// Models that reject temperature/top_p/top_k are remembered for the life of
// the server, so only the first request to such a model pays for a retry.
const SAMPLING_KEYS = ["temperature", "top_p", "top_k"];
const modelsRejectingSampling = new Set();

async function postMessages({ profile, apiKey, body, signal }) {
  return fetch(`${profile.baseUrl.replace(/\/$/, "")}/v1/messages`, {
    method: "POST",
    headers: buildHeaders(profile, apiKey),
    body: JSON.stringify(body),
    signal,
  });
}

export async function streamChat({ profile, apiKey, model, messages, settings, stopSequences, onToken, signal }) {
  const { system, messages: turns } = toAnthropicRequest(messages);
  const body = {
    model,
    messages: turns,
    stream: true,
    max_tokens: settings.max_tokens || 1024,
    ...settings,
  };
  if (system) body.system = system;
  if (stopSequences?.length) body.stop_sequences = stopSequences;
  if (modelsRejectingSampling.has(model)) for (const k of SAMPLING_KEYS) delete body[k];

  // Some Claude models refuse requests older ones accept. Rather than hard-
  // code which, react to the specific 400 and retry once per problem:
  //  - sampling controls (temperature/top_p/top_k) -> resend without them
  //  - a conversation ending on an assistant turn ("prefill", which is how
  //    Continue works) -> resend with an explicit "continue" user turn
  let res = await postMessages({ profile, apiKey, body, signal });
  let droppedSampling = false;
  let replacedPrefill = false;
  while (res.status === 400) {
    const errText = await res.text().catch(() => "");
    const hasSampling = SAMPLING_KEYS.some((k) => k in body);
    const endsOnAssistant = body.messages[body.messages.length - 1].role === "assistant";

    if (!droppedSampling && hasSampling && /temperature|top_p|top_k/i.test(errText)) {
      for (const k of SAMPLING_KEYS) delete body[k];
      modelsRejectingSampling.add(model);
      droppedSampling = true;
      console.warn(`[anthropic] ${model} rejected sampling parameters; sending without them from now on.`);
    } else if (!replacedPrefill && endsOnAssistant) {
      body.messages = [...body.messages, { role: "user", content: CONTINUE_PROMPT }];
      replacedPrefill = true;
    } else {
      throw new Error(`HTTP 400: ${errText.slice(0, 500)}`);
    }
    res = await postMessages({ profile, apiKey, body, signal });
  }

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`);
  }

  let full = "";
  let buffer = "";
  for await (const chunk of res.body) {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      let json;
      try {
        json = JSON.parse(payload);
      } catch {
        continue; // ignore malformed/partial SSE lines
      }
      if (json.type === "error") throw new Error(json.error?.message || "The API reported an error mid-stream.");
      if (json.type === "content_block_delta" && json.delta?.text) {
        full += json.delta.text;
        onToken?.(json.delta.text);
      }
    }
  }
  return full;
}
