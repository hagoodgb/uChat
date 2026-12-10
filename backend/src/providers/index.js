import * as openaiCompatible from "./openaiCompatible.js";
import * as anthropicNative from "./anthropic.js";
import { resolvePreset } from "./presets.js";
import { ALL_SETTINGS, schemaForPreset, buildRequestSettings as buildSettingsForPreset } from "./schemas.js";

const ADAPTERS = {
  "openai-compatible": openaiCompatible,
  "anthropic-native": anthropicNative,
};

// Builds the runtime profile object adapters expect, from a stored
// connection_profiles row (+ decrypted key).
export function buildProfile(row, apiKey, protocolOverride) {
  const preset = resolvePreset(row.provider_type);
  const protocol = protocolOverride || preset.protocol;
  return {
    protocol,
    baseUrl: row.base_url || preset.defaultBaseUrl,
    authHeader: preset.authHeader,
    authPrefix: preset.authPrefix,
    extraHeaders: row.extra_headers_json ? JSON.parse(row.extra_headers_json) : undefined,
    preset,
  };
}

export function getAdapter(protocol) {
  const adapter = ADAPTERS[protocol];
  if (!adapter) throw new Error(`Unknown provider protocol: ${protocol}`);
  return adapter;
}

// Reduces the raw Settings-menu values to what this connection's provider
// actually accepts (supported params only, clamped to its ranges, neutral
// defaults omitted) — so one saved set of values works on any provider.
export function buildRequestSettings(profile, rawSettings = {}) {
  return buildSettingsForPreset(profile.preset, rawSettings);
}

export { schemaForPreset, ALL_SETTINGS };
