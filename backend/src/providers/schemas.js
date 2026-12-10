// Every tunable parameter this app knows about, with its widest sensible
// range. This is the master list — the app keeps a value for every one of
// these regardless of which provider is connected.
//
// What actually gets SHOWN in the Settings menu and SENT on a request is
// decided per provider preset (see `params` in presets.js): a preset lists
// only the parameters its API accepts, and may narrow a parameter's range
// (e.g. Anthropic caps temperature at 1), rename the field it's sent as, or
// tweak its description. `schemaForPreset` merges the two.
//
// `omitAtDefault`: a "neutral" value (top_k 0, penalties 0, top_p 1...) means
// "don't touch this", so it's left out of the request entirely rather than
// sent explicitly — strict APIs reject unfamiliar fields even at their
// no-op value, and leaving them out is equivalent everywhere else.

export const ALL_SETTINGS = [
  {
    key: "temperature",
    label: "Temperature",
    min: 0,
    max: 2,
    step: 0.01,
    default: 1,
    description: "Higher = more random, lower = more deterministic.",
  },
  {
    key: "top_p",
    omitAtDefault: true,
    label: "Top P",
    min: 0,
    max: 1,
    step: 0.01,
    default: 1,
    description: "Nucleus sampling cutoff.",
  },
  {
    key: "top_k",
    omitAtDefault: true,
    label: "Top K",
    min: 0,
    max: 200,
    step: 1,
    default: 0,
    description: "Restrict sampling to the K most likely tokens (0 = off).",
  },
  {
    key: "max_tokens",
    label: "Max Tokens",
    min: 16,
    max: 8192,
    step: 16,
    default: 1024,
    description: "Maximum length of the response.",
  },
  {
    key: "frequency_penalty",
    omitAtDefault: true,
    label: "Frequency Penalty",
    min: -2,
    max: 2,
    step: 0.01,
    default: 0,
    description: "Penalize tokens proportional to how often they've appeared.",
  },
  {
    key: "presence_penalty",
    omitAtDefault: true,
    label: "Presence Penalty",
    min: -2,
    max: 2,
    step: 0.01,
    default: 0,
    description: "Penalize tokens that have appeared at all so far.",
  },
  {
    key: "repetition_penalty",
    omitAtDefault: true,
    label: "Repetition Penalty",
    min: 0.5,
    max: 2,
    step: 0.01,
    default: 1,
    description: "Common on local/open-source model servers.",
  },
];

// The settings list for one provider preset: only the parameters it
// supports, with any per-provider range/description overrides applied.
export function schemaForPreset(preset) {
  const params = preset?.params || {};
  return ALL_SETTINGS.filter((s) => params[s.key]).map((s) => {
    const { omitAtDefault, ...base } = s; // request-shaping detail, not UI
    const { min, max, description } = params[s.key];
    return {
      ...base,
      ...(min !== undefined && { min }),
      ...(max !== undefined && { max }),
      ...(description !== undefined && { description }),
    };
  });
}

// Turns the raw values from the Settings menu into the request fields this
// provider should actually receive: drops unsupported parameters, clamps
// the rest into the provider's allowed range, omits neutral defaults,
// renames fields where the provider expects a different name, and resolves
// any parameter pairs the provider won't accept together.
export function buildRequestSettings(preset, rawSettings = {}) {
  const params = preset?.params || {};
  const out = {};
  for (const def of ALL_SETTINGS) {
    const spec = params[def.key];
    if (!spec) continue;
    let value = rawSettings[def.key];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    const min = spec.min ?? def.min;
    const max = spec.max ?? def.max;
    value = Math.min(max, Math.max(min, value));
    const omit = spec.omitAtDefault ?? def.omitAtDefault;
    if (omit && value === def.default) continue;
    out[spec.sendAs || def.key] = value;
  }
  for (const [keep, drop] of preset?.exclusive || []) {
    if (keep in out && drop in out) delete out[drop];
  }
  return out;
}
