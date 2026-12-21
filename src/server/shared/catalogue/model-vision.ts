import type { CanonicalModelKey } from "./model-identity.js";

/** Only "no" blocks attachments; unverified models may receive images. */
export type VisionSupport = "yes" | "no" | "unverified";

// Model-level verdicts: OpenRouter and Vercel model endpoints, 2026-08-23.
// Gateway agreement does not prove that every service transports images correctly.
export const MODEL_VISION: Record<CanonicalModelKey, VisionSupport> = {
  "claude-opus-5": "yes",
  // Anthropic Opus 5.5 model page, 2026-09-22.
  "claude-opus-5.5": "yes",
  "claude-sonnet-5": "yes",
  // Anthropic Sonnet 5.5 model page, 2026-09-29.
  "claude-sonnet-5.5": "yes",
  // Anthropic Opus 5.6 and Sonnet 5.6 model pages, 2026-12-21.
  "claude-opus-5.6": "yes",
  "claude-sonnet-5.6": "yes",
  "claude-haiku-4.5": "yes",
  // Anthropic Haiku 5.5 model page, 2026-10-12.
  "claude-haiku-5.5": "yes",
  "claude-fable-5": "yes",
  "claude-fable-5.1": "yes",
  // Anthropic Fable 5.2 model page, 2026-11-09.
  "claude-fable-5.2": "yes",

  // Verified from OpenAI's model page and Codex 0.153.2 metadata, 2026-09-04.
  "gpt-6-astra": "yes",
  // OpenAI model page, 2026-09-29.
  "gpt-6.1-sol": "yes",
  // OpenAI model page, 2026-12-11.
  "gpt-6.3-astra": "yes",
  // OpenAI model pages, 2026-09-22.
  "gpt-6-sol": "yes",
  "gpt-6-luna": "yes",

  "deepseek-v4-flash": "no",
  "glm-5.2": "no",
  "glm-5.3": "no",

  // The successor to the row above, and the opposite verdict. The only MEASURED
  // entry in this table: a 16x16 solid-red PNG sent to `deepseek-flash` at
  // DeepSeek's own endpoint came back "Red" (2026-09-10). Both public sources
  // agree, as does the vendor's own table (Vision ✓ here, ✗ for V4 Pro).
  "deepseek-v4.1-flash": "yes",

  // Google's model pages describe the Gemini 3 line as natively multimodal
  // with image input (2026-09-13); not measured through any ShipIt harness.
  "gemini-3.8-flash": "yes",
  "gemini-3.1-pro-preview": "yes",
  // Image input on each model page, 2026-12-01; not measured through a harness.
  "gemini-4-neon": "yes",
  "gemini-4-carbon": "yes",
  "gemini-4-hydrogen": "yes",
  // Image input on its model page, 2026-12-19; not measured through a harness.
  "gemini-helium": "yes",

  "grok-4.6": "yes",
  "grok-4.5": "yes",
  "grok-4.3": "yes",
  "grok-4.20-0309-reasoning": "yes",
  "grok-4.20-0309-non-reasoning": "yes",

  "kimi-k3": "yes",
  "qwen3.8-max": "yes",
  // OpenRouter only.
  "ox-alpha": "yes",
};
