import fetch from "node-fetch";

function buildHeaders(profile, apiKey) {
  const headers = { "Content-Type": "application/json" };
  const authHeader = profile.authHeader || "Authorization";
  const authPrefix = profile.authPrefix ?? "Bearer ";
  if (apiKey) headers[authHeader] = `${authPrefix}${apiKey}`;
  if (profile.extraHeaders) Object.assign(headers, profile.extraHeaders);
  return headers;
}

export async function testConnection(profile, apiKey) {
  try {
    const res = await fetch(`${profile.baseUrl.replace(/\/$/, "")}/models`, {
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
  const res = await fetch(`${profile.baseUrl.replace(/\/$/, "")}/models`, {
    headers: buildHeaders(profile, apiKey),
  });
  if (!res.ok) throw new Error(`Failed to list models: HTTP ${res.status}`);
  const data = await res.json();
  const list = Array.isArray(data?.data) ? data.data : [];
  const models = list
    .map((m) => m.id)
    .filter(Boolean)
    .sort();
  // Providers that expose a context window per model (OpenRouter's
  // `context_length` is the common one) let the Settings menu default the
  // Context Limit slider to the actual max for whichever model is active,
  // rather than a guessed fallback.
  const contextLengths = {};
  for (const m of list) {
    if (!m.id) continue;
    const len = m.context_length ?? m.context_window ?? m.max_context_length ?? null;
    if (typeof len === "number" && len > 0) contextLengths[m.id] = len;
  }
  return { models, contextLengths };
}

// messages: [{ role: 'system'|'user'|'assistant', content: string }]
// settings: already filtered to keys this protocol supports
export async function streamChat({ profile, apiKey, model, messages, settings, stopSequences, onToken, signal }) {
  const body = { model, messages, stream: true, ...settings };
  if (stopSequences?.length) body.stop = stopSequences;

  const res = await fetch(`${profile.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: buildHeaders(profile, apiKey),
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`);
  }

  let full = "";
  let buffer = "";
  // Everything below besides `full` is only kept to explain an empty reply.
  const diag = { chunks: 0, finishReason: null, nativeFinishReason: null, provider: null, upstreamModel: null, reasoningChars: 0 };
  for await (const chunk of res.body) {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === "[DONE]") continue;
      let json;
      try {
        json = JSON.parse(payload);
      } catch {
        continue; // ignore malformed/partial SSE lines
      }
      // Some gateways (OpenRouter) report a failure mid-stream as a normal
      // data line carrying an `error` object, not as an HTTP error.
      if (json?.error) {
        throw new Error(`The provider reported an error mid-reply: ${json.error.message || JSON.stringify(json.error).slice(0, 300)}`);
      }
      diag.chunks++;
      if (json.provider) diag.provider = json.provider;
      if (json.model) diag.upstreamModel = json.model;
      const choice = json?.choices?.[0];
      if (choice?.finish_reason) diag.finishReason = choice.finish_reason;
      if (choice?.native_finish_reason) diag.nativeFinishReason = choice.native_finish_reason;
      const d = choice?.delta;
      const reasoning = d?.reasoning ?? d?.reasoning_content;
      if (typeof reasoning === "string") diag.reasoningChars += reasoning.length;
      const delta = d?.content;
      if (delta) {
        full += delta;
        onToken?.(delta);
      }
    }
  }

  if (!full.trim()) {
    // The provider ended the stream without any reply text. Say what it did
    // send, so it's clear whether this is the model, the provider, or us.
    const bits = [
      diag.provider && `provider ${diag.provider}`,
      `finish reason "${diag.nativeFinishReason || diag.finishReason || "none"}"`,
      full.length ? `only whitespace (${full.length} character${full.length === 1 ? "" : "s"})` : "no reply text",
      diag.reasoningChars ? `${diag.reasoningChars} characters of hidden reasoning` : null,
    ].filter(Boolean);
    console.warn(
      `[openai-compatible] empty reply from ${model}: ${bits.join(", ")}; chunks=${diag.chunks}; upstream model=${diag.upstreamModel}; stop sequences sent=${JSON.stringify(stopSequences || [])}`
    );
    throw new Error(`The model returned an empty reply (${bits.join(", ")}). Try Reroll.`);
  }
  return full;
}
