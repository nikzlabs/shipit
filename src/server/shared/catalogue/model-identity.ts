// Families follow training lineage, not service or model generation.
export const MODEL_FAMILY_IDS = [
  "claude",
  "gpt",
  "deepseek",
  "glm",
  "gemini",
  "grok",
  "kimi",
  "qwen",
  "ox",
] as const;

export type ModelFamily = (typeof MODEL_FAMILY_IDS)[number];

export interface ModelIdentity {
  /** Stable across service aliases and context-window suffixes. */
  canonicalModelKey: string;
  family: ModelFamily;
}

function identity<K extends string, F extends ModelFamily>(
  canonicalModelKey: K,
  family: F,
): { readonly canonicalModelKey: K; readonly family: F } {
  return { canonicalModelKey, family } as const;
}

// Reuse these pairs in service rows; an additional offering does not add an identity.
export const MODEL_IDENTITIES = {
  opus55: identity("claude-opus-5.5", "claude"),
  opus56: identity("claude-opus-5.6", "claude"),
  opus5: identity("claude-opus-5", "claude"),
  sonnet5: identity("claude-sonnet-5", "claude"),
  sonnet55: identity("claude-sonnet-5.5", "claude"),
  sonnet56: identity("claude-sonnet-5.6", "claude"),
  haiku45: identity("claude-haiku-4.5", "claude"),
  haiku55: identity("claude-haiku-5.5", "claude"),
  fable5: identity("claude-fable-5", "claude"),
  fable51: identity("claude-fable-5.1", "claude"),
  fable52: identity("claude-fable-5.2", "claude"),

  gpt61sol: identity("gpt-6.1-sol", "gpt"),
  gpt6sol: identity("gpt-6-sol", "gpt"),
  gpt6luna: identity("gpt-6-luna", "gpt"),
  gpt6astra: identity("gpt-6-astra", "gpt"),
  gpt63astra: identity("gpt-6.3-astra", "gpt"),

  deepseekV4Flash: identity("deepseek-v4-flash", "deepseek"),
  // V4.1 Flash is a DISTINCT canonical model, not a spelling of V4 Flash — the
  // same reasoning as the GLM-5.2/5.3 pair. Both stay declared: DeepSeek retired
  // V4 Flash at its own endpoint (`services.ts`) while the gateways still serve
  // those weights. `deepseek-flash`, the vendor's current id, is aliased below.
  deepseekV41Flash: identity("deepseek-v4.1-flash", "deepseek"),

  glm52: identity("glm-5.2", "glm"),
  glm53: identity("glm-5.3", "glm"),

  gemini38flash: identity("gemini-3.8-flash", "gemini"),
  gemini4neon: identity("gemini-4-neon", "gemini"),
  gemini4carbon: identity("gemini-4-carbon", "gemini"),
  gemini4hydrogen: identity("gemini-4-hydrogen", "gemini"),
  geminiHelium: identity("gemini-helium", "gemini"),
  // The vendor's id carries "-preview"; kept in the key because the GA model,
  // when it lands, is a separate row with its own measurements, not a spelling.
  gemini31proPreview: identity("gemini-3.1-pro-preview", "gemini"),
  grok46: identity("grok-4.6", "grok"),
  grok43: identity("grok-4.3", "grok"),
  grok45: identity("grok-4.5", "grok"),
  grok420Reasoning: identity("grok-4.20-0309-reasoning", "grok"),
  grok420NonReasoning: identity("grok-4.20-0309-non-reasoning", "grok"),
  kimiK3: identity("kimi-k3", "kimi"),
  qwen38max: identity("qwen3.8-max", "qwen"),
  oxAlpha: identity("ox-alpha", "ox"),
} as const;

// Verified aliases that namespace/suffix normalization cannot resolve.
export const MODEL_ID_ALIASES: Record<string, string> = {
  haiku: "claude-haiku-4.5",
  "claude-haiku-4-5": "claude-haiku-4.5",
  "claude-haiku-5-5": "claude-haiku-5.5",
  "claude-fable-5-1": "claude-fable-5.1",
  "claude-fable-5-2": "claude-fable-5.2",
  "claude-opus-5-5": "claude-opus-5.5",
  "claude-sonnet-5-5": "claude-sonnet-5.5",
  "claude-opus-5-6": "claude-opus-5.6",
  "claude-sonnet-5-6": "claude-sonnet-5.6",
  "x-preview-f-free": "ox-alpha",
  "ox-alpha-free": "ox-alpha",
  // DeepSeek's own version-free id for V4.1 Flash, which OpenCode Go copies,
  // where the gateways spell it `deepseek/deepseek-v4.1-flash`. The vendor's
  // model table names this id's MODEL VERSION as DeepSeek-V4.1-Flash outright
  // (2026-09-10) — a read fact, not a guess from the word "flash".
  "deepseek-flash": "deepseek-v4.1-flash",
};

export function normalizeModelIdForIdentity(id: string): string {
  const withoutNamespace = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
  return withoutNamespace.replace(/\[[^\]]*\]$/, "");
}

export type CanonicalModelKey =
  (typeof MODEL_IDENTITIES)[keyof typeof MODEL_IDENTITIES]["canonicalModelKey"];

export const MODEL_IDENTITY_BY_KEY: Record<string, ModelIdentity> = Object.fromEntries(
  Object.values(MODEL_IDENTITIES).map((entry) => [entry.canonicalModelKey, entry]),
);

export function sameCanonicalModel(a: ModelIdentity | undefined, b: ModelIdentity | undefined): boolean {
  if (!a || !b) return false;
  return a.canonicalModelKey === b.canonicalModelKey;
}

export function sameModelFamily(a: ModelIdentity | undefined, b: ModelIdentity | undefined): boolean {
  if (!a || !b) return false;
  return a.family === b.family;
}
