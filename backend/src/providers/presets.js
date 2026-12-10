// Presets pre-fill sensible defaults for known providers, but every field
// (base URL, headers, protocol) stays user-editable — "custom" starts blank.
//
// `params` lists the generation parameters (see schemas.js) that provider's
// API accepts — only these are shown in Settings and sent on requests. Each
// entry can narrow the range (`min`/`max`), rename the request field
// (`sendAs`), force-send or omit the neutral default (`omitAtDefault`), or
// override the help text. `exclusive` lists [keep, drop] pairs the provider
// won't accept together: if both end up in a request, `drop` is removed.
// Adjust these as providers change what they accept.

const P = {}; // shorthand: a supported parameter with no overrides

const OPENAI_STYLE = {
  temperature: P,
  top_p: P,
  max_tokens: P,
  frequency_penalty: P,
  presence_penalty: P,
};

export const PROVIDER_PRESETS = {
  openai: {
    label: "OpenAI",
    protocol: "openai-compatible",
    defaultBaseUrl: "https://api.openai.com/v1",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    // Current OpenAI models take max_completion_tokens; max_tokens is
    // rejected by the newer ones.
    params: { ...OPENAI_STYLE, max_tokens: { sendAs: "max_completion_tokens" } },
  },
  openrouter: {
    label: "OpenRouter",
    protocol: "openai-compatible",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    params: { ...OPENAI_STYLE, top_k: P, repetition_penalty: P },
  },
  deepseek: {
    label: "DeepSeek",
    protocol: "openai-compatible",
    defaultBaseUrl: "https://api.deepseek.com",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    params: { ...OPENAI_STYLE },
  },
  groq: {
    label: "Groq",
    protocol: "openai-compatible",
    defaultBaseUrl: "https://api.groq.com/openai/v1",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    params: { ...OPENAI_STYLE },
  },
  local: {
    label: "Local server (LM Studio / text-gen-webui / llama.cpp)",
    protocol: "openai-compatible",
    defaultBaseUrl: "http://localhost:1234/v1",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    apiKeyOptional: true,
    params: { ...OPENAI_STYLE, top_k: P, repetition_penalty: P },
  },
  anthropic: {
    label: "Anthropic (Claude)",
    protocol: "anthropic-native",
    defaultBaseUrl: "https://api.anthropic.com",
    authHeader: "x-api-key",
    authPrefix: "",
    params: {
      // Claude's temperature range is 0-1 (the app-wide slider goes to 2).
      // Its default is 1, so it's left out of the request until changed.
      temperature: {
        max: 1,
        omitAtDefault: true,
        description:
          "Higher = more random, lower = more deterministic. Some newer Claude models don't accept sampling controls (Temperature, Top P, Top K) — if one is rejected, they're dropped automatically for that model.",
      },
      top_p: {
        description:
          "Nucleus sampling cutoff. Newer Claude models don't accept Temperature and Top P together — if both are changed from their defaults, Top P is ignored.",
      },
      top_k: P,
      max_tokens: P,
    },
    exclusive: [["temperature", "top_p"]],
  },
  custom: {
    label: "Custom / manual endpoint",
    protocol: "openai-compatible", // user can flip to anthropic-native in the UI
    defaultBaseUrl: "",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    // Unknown endpoint: offer everything; neutral values are never sent, so
    // anything left untouched doesn't reach the server.
    params: { ...OPENAI_STYLE, top_k: P, repetition_penalty: P },
  },
};

export function resolvePreset(providerType) {
  return PROVIDER_PRESETS[providerType] || PROVIDER_PRESETS.custom;
}
