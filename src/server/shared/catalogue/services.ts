// docs/318 — every install reads these model rows from `models.json` on `main`,
// within an hour of a merge: after changing a row, run `npm run catalogue:export`.
import { MODEL_IDENTITIES } from "./model-identity.js";
import type { ServiceDef } from "./types.js";

const A_MSG = "anthropic-messages" as const;
const O_RESP = "openai-responses" as const;
const O_CC = "openai-chat-completions" as const;
const G_GC = "gemini-generate-content" as const;

// USD per million tokens. Rates below are estimates; gateway rates can differ from upstream.
// Anthropic pricing and prompt-caching docs, 2026-08-09; 5-minute cache writes.
const ANTHROPIC_PRICES = {
  // Anthropic Opus 5.5 pricing, 2026-09-22; cache reads cost 5% of input.
  opus55: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  opus5: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  // Pricing page, 2026-09-29: the planned rise to $3/$15 was cancelled; $2/$10 is standard.
  sonnet5: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  // Anthropic Sonnet 5.5 model page and pricing, 2026-09-29.
  sonnet55: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  // Anthropic Opus 5.6 and Sonnet 5.6 model pages and pricing, 2026-12-21.
  opus56: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  sonnet56: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  haiku45: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  // Pricing page, 2026-10-12: a request whose prompt (input + cache reads + cache writes) is
  // over 100,000 tokens pays every rate 5×, output included; each request is priced on its own.
  haiku55: {
    input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125,
    longPrompt: { aboveTokens: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
  },
  fable5: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  // Pricing page, 2026-09-01: Fable 5.1 uses a 0.025× cache-read multiplier.
  fable51: { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
  // Fable 5.2 model page and pricing, 2026-11-09; the same 0.025× cache-read multiplier.
  fable52: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
} as const;

// OpenAI model/pricing docs: 2026-08-09; Astra 2026-09-04.
const OPENAI_PRICES = {
  // https://developers.openai.com/api/docs/models/gpt-6.1-sol, 2026-09-29.
  gpt61sol: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  // https://developers.openai.com/api/docs/models/gpt-6-{sol,luna}, 2026-09-22.
  gpt6sol: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  gpt6luna: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  gpt6astra: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra, 2026-12-11: above 272K input
  // tokens the long-context rates apply to the whole request; cache writes are the 30-minute rate.
  gpt63astra: {
    input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10,
    longPrompt: { aboveTokens: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 },
  },
} as const;

// api-docs.deepseek.com/quick_start/pricing, 2026-09-10.
// Use peak rates to avoid understating costs; off-peak rates are half.
const DEEPSEEK_PRICES = {
  v41flash: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
} as const;

// z.ai/model-api, 2026-08-09.
const GLM_PRICES = {
  glm52: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4 },
  // No published GLM-5.3 rate (2026-08-17); provisional carry-over from GLM-5.2.
  glm53Provisional: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4 },
} as const;

// https://openrouter.ai/api/v1/models, 2026-08-16. Missing cache-write rates use input.
const OPENROUTER_PRICES = {
  // Copied verbatim 2026-12-01: Google's hourly storage pricing makes write lower than read on
  // some rows. Carbon and Helium read 2026-12-19, with no cache-write rate listed, so it uses input.
  gemini38flash: { input: 0.825, output: 4.125, cacheRead: 0.0825, cacheWrite: 0.041667 },
  gemini4neon: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0.083333 },
  gemini4carbon: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4 },
  gemini4hydrogen: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0.083333 },
  geminiHelium: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 },
  grok46: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 2 },
  kimiK3: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 },
  qwen38max: { input: 2, output: 6, cacheRead: 0.25, cacheWrite: 2.5 },
  v4flash: { input: 0.06146, output: 0.12292, cacheRead: 0.012292, cacheWrite: 0.06146 },
  glm52: { input: 0.308, output: 0.968, cacheRead: 0.0572, cacheWrite: 0.308 },
  oxAlpha: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as const;

// https://ai-gateway.vercel.sh/v1/models, 2026-08-16.
const VERCEL_PRICES = {
  // Gemini rows 2026-12-01, Carbon and Helium 2026-12-19; no cache-write rate is listed, so it uses input.
  gemini38flash: { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 },
  gemini4neon: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 3 },
  gemini4carbon: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4 },
  gemini4hydrogen: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 },
  geminiHelium: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 },
  grok46: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 2 },
  kimiK3: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 },
  qwen38max: { input: 2, output: 6, cacheRead: 0.25, cacheWrite: 2.5 },
  v4flash: { input: 0.2, output: 0.4, cacheRead: 0.04, cacheWrite: 0.2 },
  glm52: { input: 1.1, output: 3.851, cacheRead: 0.275, cacheWrite: 1.1 },
  // 2026-09-10. The one DERIVED figure in this file: Vercel headlines the
  // OFF-peak rate (0.15/0.6/0.003) plus `peak_pricing.multiplier: 2`, so this is
  // its own published rate on the peak tier {@link DEEPSEEK_PRICES} explains.
  // It lands on DeepSeek's published peak rate exactly.
  v41flash: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
} as const;

// models.dev and opencode.ai/docs/zen, 2026-08-17; upstream constants reused only when checked equal.
const OPENCODE_ZEN_PRICES = {
  sonnet5: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  v4flash: { input: 0.14, output: 0.28, cacheRead: 0.028, cacheWrite: 0.14 },
  glm52: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4 },
  kimiK3: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 },
  // opencode.ai/docs/zen, 2026-10-13: GPT-6 rates; the over-272K tier is longPrompt.
  gpt6sol: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, longPrompt: { aboveTokens: 272_000, input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 } },
  gpt6astra: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5, longPrompt: { aboveTokens: 272_000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 } },
  gpt6luna: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, longPrompt: { aboveTokens: 272_000, input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 } },
  grok46: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
  oxAlpha: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as const;

// Same sources/date as Zen; Go's subscription comparison rates differ.
const OPENCODE_GO_PRICES = {
  v4flash: { input: 0.22, output: 0.66, cacheRead: 0.007, cacheWrite: 0.22 },
  // 2026-09-10, live models.dev. Go publishes ONE rate per model rather than a
  // peak/off-peak pair, so there is no tier to choose — verbatim, even though it
  // equals DeepSeek's off-peak figure.
  v41flash: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 },
  glm5x: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4 },
  kimiK3: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 },
  // Same figures as Zen's GPT-6 Luna row (opencode.ai/docs/go, 2026-10-13).
  gpt6luna: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, longPrompt: { aboveTokens: 272_000, input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 } },
  oxAlpha: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as const;

// docs.x.ai/docs/models and /v1/models, 2026-08-18. Long-prompt tier re-read 2026-10-12 from
// the page's model data (default cluster): every model's longContextThreshold is 200000 and
// every rate doubles above it, output included. xAI publishes no cache-write rate, so it
// doubles with input. The page does not say whether cached tokens count toward the prompt
// size; the prompt is taken as input + cache reads + cache writes (docs/329-tiered-model-pricing).
const XAI_PRICES = {
  grok46: {
    input: 2, output: 6, cacheRead: 0.5, cacheWrite: 2,
    longPrompt: { aboveTokens: 200_000, input: 4, output: 12, cacheRead: 1, cacheWrite: 4 },
  },
  // Re-read 2026-08-19: 4.5 has a different cache-read rate.
  grok45: {
    input: 2, output: 6, cacheRead: 0.3, cacheWrite: 2,
    longPrompt: { aboveTokens: 200_000, input: 4, output: 12, cacheRead: 0.6, cacheWrite: 4 },
  },
  grok43: {
    input: 1.25, output: 2.5, cacheRead: 0.2, cacheWrite: 1.25,
    longPrompt: { aboveTokens: 200_000, input: 2.5, output: 5, cacheRead: 0.4, cacheWrite: 2.5 },
  },
  grok420: {
    input: 1.25, output: 2.5, cacheRead: 0.2, cacheWrite: 1.25,
    longPrompt: { aboveTokens: 200_000, input: 2.5, output: 5, cacheRead: 0.4, cacheWrite: 2.5 },
  },
} as const;

// ai.google.dev/gemini-api/docs/pricing, 2026-09-13 — provenance in docs/302's plan.
// Introductory rates billed through 2026-12-31; Flash doubles to 1.5/7.5 from
// 2027-01-01. Cache write is 0 because Google bills cache STORAGE per hour, which a
// token count cannot express. Pro's tier re-read 2026-10-12: prompts over 200K tokens
// pay 4 input, 18 output (thinking included) and 0.4 cache reads. The page does not say
// whether cached tokens count toward the prompt size; the prompt is taken as input +
// cache reads + cache writes (docs/329-tiered-model-pricing).
// Gemini 4 rows read 2026-12-01 (the page moved to aistudio.google.com/docs/pricing): Carbon
// and Argon doubled that day; no long-prompt tier; implicit caching only. Helium read
// 2026-12-19. From 2027-01-12 Gemini 4 cache writes cost 1.25x input (same page).
const GEMINI_PRICES = {
  gemini4neon: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
  gemini4carbon: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
  gemini4hydrogen: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
  geminiHelium: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
  gemini38flash: { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 },
  gemini31proPreview: {
    input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0,
    longPrompt: { aboveTokens: 200_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0 },
  },
} as const;
// Google's published limit for the Gemini 3 and 4 lines; the gateway Gemini rows keep theirs.
const GEMINI_WINDOW = { default: 1_048_576 } as const;
// antigravity.google/docs/models: "Up to 512K tokens" on an account, Neon 2026-12-01, Helium 2026-12-19.
const ACCOUNT_512K_WINDOW = { default: 512_000 } as const;
// `antigravity models` lists gemini-3.1-pro-{high,low} only — no medium tier.
const PRO_EFFORTS = ["low", "high"];
// `antigravity models` 1.6.1: only Neon and Hydrogen add xhigh. Helium does too (antigravity.google/docs/models).
const GEMINI_EFFORTS = ["low", "medium", "high"];
const GEMINI_XHIGH_EFFORTS = [...GEMINI_EFFORTS, "xhigh"];

// Match the app-server's assigned window, not the larger advertised API maximum.
const CODEX_WINDOW = { default: 272_000 } as const;
const ONE_M = { default: 1_000_000 } as const;
const HALF_M = { default: 500_000 } as const;

export const SERVICES = [
  {
    id: "anthropic",
    name: "Anthropic",
    modes: [
      {
        kind: "sub",
        endpoints: { [A_MSG]: "https://api.anthropic.com" },
        quota: "anthropic-oauth-usage",
        credentials: [
          // Login fan-out tests guard account compatibility when harness styles expand.
          { via: "account", login: "anthropic-oauth" },
          {
            via: "string",
            storageEnv: "ANTHROPIC_AUTH_TOKEN",
            targetOverride: { claude: { kind: "env", name: "ANTHROPIC_AUTH_TOKEN" } },
            carriers: ["claude"],
            // No directCall: the token is restricted to Claude Code, and the
            // Consumer Terms permit automated access only under an API key.
          },
        ],
        retired: [{ id: "claude-fable-5", styles: [A_MSG], successors: { [A_MSG]: "claude-fable-5-1" } }],
        models: [
          { id: "claude-opus-5-6", label: "Opus 5.6", ...MODEL_IDENTITIES.opus56, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.opus56, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "claude-opus-5-5", label: "Opus 5.5", ...MODEL_IDENTITIES.opus55, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.opus55, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "claude-opus-5", label: "Opus 5", ...MODEL_IDENTITIES.opus5, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.opus5 },
          { id: "claude-sonnet-5", label: "Sonnet 5", ...MODEL_IDENTITIES.sonnet5, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.sonnet5 },
          { id: "claude-sonnet-5-5", label: "Sonnet 5.5", ...MODEL_IDENTITIES.sonnet55, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.sonnet55, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "claude-sonnet-5-6", label: "Sonnet 5.6", ...MODEL_IDENTITIES.sonnet56, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.sonnet56, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          // The row id is Claude Code's alias, which names Haiku 5.5 from 2.1.293, so every call sends the vendor id.
          { id: "haiku", apiId: "claude-haiku-4-5", label: "Haiku 4.5", ...MODEL_IDENTITIES.haiku45, styles: [A_MSG], contextWindow: { default: 200_000 }, price: ANTHROPIC_PRICES.haiku45 },
          { id: "claude-haiku-5-5", label: "Haiku 5.5", ...MODEL_IDENTITIES.haiku55, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.haiku55, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "claude-fable-5-1", label: "Fable 5.1", ...MODEL_IDENTITIES.fable51, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.fable51 },
          { id: "claude-fable-5-2", label: "Fable 5.2", ...MODEL_IDENTITIES.fable52, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.fable52, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
        ],
      },
      {
        kind: "key",
        endpoints: { [A_MSG]: "https://api.anthropic.com" },
        // An API key is the credential the Consumer Terms name for automated access.
        credentials: [{ via: "string", storageEnv: "ANTHROPIC_API_KEY", directCall: {} }],
        retired: [{ id: "claude-fable-5", styles: [A_MSG], successors: { [A_MSG]: "claude-fable-5-1" } }],
        models: [
          { id: "claude-opus-5-6", label: "Opus 5.6", ...MODEL_IDENTITIES.opus56, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.opus56, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "claude-opus-5-5", label: "Opus 5.5", ...MODEL_IDENTITIES.opus55, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.opus55, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "claude-opus-5", label: "Opus 5", ...MODEL_IDENTITIES.opus5, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.opus5 },
          { id: "claude-sonnet-5", label: "Sonnet 5", ...MODEL_IDENTITIES.sonnet5, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.sonnet5 },
          { id: "claude-sonnet-5-5", label: "Sonnet 5.5", ...MODEL_IDENTITIES.sonnet55, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.sonnet55, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "claude-sonnet-5-6", label: "Sonnet 5.6", ...MODEL_IDENTITIES.sonnet56, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.sonnet56, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          // The row id is Claude Code's alias, which names Haiku 5.5 from 2.1.293, so every call sends the vendor id.
          { id: "haiku", apiId: "claude-haiku-4-5", label: "Haiku 4.5", ...MODEL_IDENTITIES.haiku45, styles: [A_MSG], contextWindow: { default: 200_000 }, price: ANTHROPIC_PRICES.haiku45 },
          { id: "claude-haiku-5-5", label: "Haiku 5.5", ...MODEL_IDENTITIES.haiku55, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.haiku55, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "claude-fable-5-1", label: "Fable 5.1", ...MODEL_IDENTITIES.fable51, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.fable51 },
          { id: "claude-fable-5-2", label: "Fable 5.2", ...MODEL_IDENTITIES.fable52, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.fable52, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
        ],
      },
    ],
  },
  {
    id: "openai",
    name: "OpenAI",
    modes: [
      {
        kind: "sub",
        endpoints: { [O_RESP]: "https://api.openai.com/v1" },
        quota: "openai-chatgpt-usage",
        credentials: [{ via: "account", login: "openai-chatgpt", carriers: ["codex", "opencode2", "opencode"] }],
        // Pre-GPT-6 rows left the catalogue (req 13): each id moves to a GPT-6 successor on this route.
        retired: [
          { id: "gpt-5.6", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
          { id: "gpt-5.6-sol", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
          { id: "gpt-5.6-terra", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
          { id: "gpt-5.6-luna", styles: [O_RESP], successors: { [O_RESP]: "gpt-6-luna" } },
          { id: "gpt-5.5", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
          { id: "gpt-5.4", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
          { id: "gpt-5.4-mini", styles: [O_RESP], successors: { [O_RESP]: "gpt-6-luna" } },
          { id: "gpt-5.3-codex", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
          { id: "gpt-5.3-codex-spark", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
          { id: "gpt-5.2", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
        ],
        models: [
          // `harnesses` here tracks OpenCode's own ChatGPT-route model filter,
          // transcribed and checked against the pinned binary by
          // `opencode-subscription-models.test.ts`. Absent means every carrier.
          // Keep Sol first: Astra may be hidden by account entitlement.
          { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", ...MODEL_IDENTITIES.gpt61sol, styles: [O_RESP], contextWindow: { default: 1_050_000 }, price: OPENAI_PRICES.gpt61sol, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", ...MODEL_IDENTITIES.gpt63astra, styles: [O_RESP], contextWindow: { default: 1_050_000 }, price: OPENAI_PRICES.gpt63astra, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "gpt-6-astra", label: "GPT-6 Astra", ...MODEL_IDENTITIES.gpt6astra, styles: [O_RESP], contextWindow: CODEX_WINDOW, price: OPENAI_PRICES.gpt6astra, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "gpt-6-sol", label: "GPT-6 Sol", ...MODEL_IDENTITIES.gpt6sol, styles: [O_RESP], contextWindow: { default: 1_050_000 }, price: OPENAI_PRICES.gpt6sol, reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"] },
          { id: "gpt-6-luna", label: "GPT-6 Luna", ...MODEL_IDENTITIES.gpt6luna, styles: [O_RESP], contextWindow: { default: 1_050_000 }, price: OPENAI_PRICES.gpt6luna, reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"] },
        ],
      },
      {
        kind: "key",
        endpoints: { [O_RESP]: "https://api.openai.com/v1", [O_CC]: "https://api.openai.com/v1" },
        credentials: [{ via: "string", storageEnv: "OPENAI_API_KEY", directCall: {} }],
        // Responses only: no GPT-6 row speaks chat-completions, so a retired
        // chat-completions route moves to its Responses successor instead.
        retired: [
          { id: "gpt-5.6", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
          { id: "gpt-5.6-sol", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
          { id: "gpt-5.6-terra", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
          { id: "gpt-5.6-luna", styles: [O_RESP], successors: { [O_RESP]: "gpt-6-luna" } },
          { id: "gpt-5.5", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
          { id: "gpt-5.4", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
          { id: "gpt-5.4-mini", styles: [O_RESP], successors: { [O_RESP]: "gpt-6-luna" } },
          { id: "gpt-5.3-codex", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
          { id: "gpt-5.2", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
        ],
        models: [
          // GPT-6 reasoning with tools requires Responses.
          { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", ...MODEL_IDENTITIES.gpt61sol, styles: [O_RESP], contextWindow: { default: 1_050_000 }, price: OPENAI_PRICES.gpt61sol, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", ...MODEL_IDENTITIES.gpt63astra, styles: [O_RESP], contextWindow: { default: 1_050_000 }, price: OPENAI_PRICES.gpt63astra, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "gpt-6-astra", label: "GPT-6 Astra", ...MODEL_IDENTITIES.gpt6astra, styles: [O_RESP], contextWindow: CODEX_WINDOW, price: OPENAI_PRICES.gpt6astra, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "gpt-6-sol", label: "GPT-6 Sol", ...MODEL_IDENTITIES.gpt6sol, styles: [O_RESP], contextWindow: { default: 1_050_000 }, price: OPENAI_PRICES.gpt6sol, reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"] },
          { id: "gpt-6-luna", label: "GPT-6 Luna", ...MODEL_IDENTITIES.gpt6luna, styles: [O_RESP], contextWindow: { default: 1_050_000 }, price: OPENAI_PRICES.gpt6luna, reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"] },
        ],
      },
    ],
  },
  {
    id: "xai",
    name: "xAI",
    modes: [
      {
        // Prefer the subscription, despite its different model set.
        kind: "sub",
        quota: "xai-plan-usage",
        endpoints: {
          [O_RESP]: "https://cli-chat-proxy.grok.com/v1",
        },
        credentials: [{ via: "account", login: "xai-oauth", carriers: ["grok"] }],
        retired: [],
        models: [
          { id: "grok-4.6", label: "Grok 4.6", ...MODEL_IDENTITIES.grok46, styles: [O_RESP], contextWindow: HALF_M, price: XAI_PRICES.grok46, reasoningEfforts: ["xhigh", "high", "medium", "low"] },
          { id: "grok-4.5", label: "Grok 4.5", ...MODEL_IDENTITIES.grok45, styles: [O_RESP], contextWindow: HALF_M, price: XAI_PRICES.grok45, reasoningEfforts: ["high", "medium", "low"] },
        ],
      },
      {
        kind: "key",
        endpoints: {
          [O_CC]: "https://api.x.ai/v1",
          [O_RESP]: "https://api.x.ai/v1",
        },
        credentials: [{ via: "string", storageEnv: "XAI_API_KEY", directCall: {} }],
        retired: [],
        models: [
          { id: "grok-4.6", label: "Grok 4.6", ...MODEL_IDENTITIES.grok46, styles: [O_CC, O_RESP], contextWindow: HALF_M, price: XAI_PRICES.grok46 },
          { id: "grok-4.3", label: "Grok 4.3", ...MODEL_IDENTITIES.grok43, styles: [O_CC, O_RESP], contextWindow: ONE_M, price: XAI_PRICES.grok43 },
          { id: "grok-4.20-0309-reasoning", label: "Grok 4.20 (reasoning)", ...MODEL_IDENTITIES.grok420Reasoning, styles: [O_CC, O_RESP], contextWindow: ONE_M, price: XAI_PRICES.grok420 },
          { id: "grok-4.20-0309-non-reasoning", label: "Grok 4.20", ...MODEL_IDENTITIES.grok420NonReasoning, styles: [O_CC, O_RESP], contextWindow: ONE_M, price: XAI_PRICES.grok420 },
        ],
      },
    ],
  },
  {
    id: "google",
    name: "Gemini (Google)",
    modes: [
      {
        // The Antigravity entitlement of a Google account (docs/301 req 2). Google publishes no usage route for it, so
        // the quota id has no reader and the account shows no meters.
        kind: "sub",
        endpoints: { [G_GC]: "https://generativelanguage.googleapis.com" },
        quota: "google-antigravity-usage",
        credentials: [{ via: "account", login: "google-antigravity-oauth", carriers: ["antigravity"] }],
        // Gone from every personal plan (antigravity.google/docs/models, 2026-12-01).
        // Hydrogen succeeds both: it is the one Gemini 4 model every plan includes.
        retired: [
          { id: "gemini-3.8-flash", styles: [G_GC], successors: { [G_GC]: "gemini-4-hydrogen" } },
          { id: "gemini-3.1-pro-preview", styles: [G_GC], successors: { [G_GC]: "gemini-4-hydrogen" } },
        ],
        // Account mode also offers third-party models (Claude). They are left out:
        // ShipIt would misdescribe their wire format, and the vendor's Additional
        // Terms put them under their own vendor's terms. Hydrogen is first because
        // Neon and Carbon need a paid plan. Helium is on every plan too, but comes
        // second so the default does not move to a row no account turn has run.
        models: [
          { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", ...MODEL_IDENTITIES.gemini4hydrogen, styles: [G_GC], contextWindow: GEMINI_WINDOW, price: GEMINI_PRICES.gemini4hydrogen, reasoningEfforts: GEMINI_XHIGH_EFFORTS },
          // Id from the docs' `--model gemini-helium-xhigh` example (2026-12-19); not measured.
          { id: "gemini-helium", label: "Gemini Helium", ...MODEL_IDENTITIES.geminiHelium, styles: [G_GC], contextWindow: ACCOUNT_512K_WINDOW, price: GEMINI_PRICES.geminiHelium, reasoningEfforts: GEMINI_XHIGH_EFFORTS },
          { id: "gemini-4-neon", label: "Gemini 4 Neon", ...MODEL_IDENTITIES.gemini4neon, styles: [G_GC], contextWindow: ACCOUNT_512K_WINDOW, price: GEMINI_PRICES.gemini4neon, reasoningEfforts: GEMINI_XHIGH_EFFORTS },
          { id: "gemini-4-carbon", label: "Gemini 4 Carbon", ...MODEL_IDENTITIES.gemini4carbon, styles: [G_GC], contextWindow: GEMINI_WINDOW, price: GEMINI_PRICES.gemini4carbon, reasoningEfforts: GEMINI_EFFORTS },
        ],
      },
      {
        kind: "key",
        endpoints: { [G_GC]: "https://generativelanguage.googleapis.com" },
        // The key permits a direct call; no client speaks G_GC yet, so
        // resolveDirectCall still answers no (docs/302 req 5).
        credentials: [{ via: "string", storageEnv: "GEMINI_API_KEY", directCall: {} }],
        // Google serves Argon requests with Carbon since 2026-12-15 (deprecations page; measured 2026-12-19).
        retired: [{ id: "gemini-4-argon", styles: [G_GC], successors: { [G_GC]: "gemini-4-carbon" } }],
        // Model ids are Google's own, 2026-12-01. The Gemini 3 rows stay first so the
        // published list does not move the default of an install whose older CLI
        // refuses Gemini 4 (1.1.27 does; measured 2026-12-01). No Helium row: CLI 1.6.1 with
        // a key does not list it and refuses `--model gemini-helium` (measured 2026-12-19).
        models: [
          { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", ...MODEL_IDENTITIES.gemini38flash, styles: [G_GC], contextWindow: GEMINI_WINDOW, price: GEMINI_PRICES.gemini38flash, reasoningEfforts: GEMINI_EFFORTS },
          { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro (preview)", ...MODEL_IDENTITIES.gemini31proPreview, styles: [G_GC], contextWindow: GEMINI_WINDOW, price: GEMINI_PRICES.gemini31proPreview, reasoningEfforts: PRO_EFFORTS },
          { id: "gemini-4-neon", label: "Gemini 4 Neon", ...MODEL_IDENTITIES.gemini4neon, styles: [G_GC], contextWindow: GEMINI_WINDOW, price: GEMINI_PRICES.gemini4neon, reasoningEfforts: GEMINI_XHIGH_EFFORTS },
          { id: "gemini-4-carbon", label: "Gemini 4 Carbon", ...MODEL_IDENTITIES.gemini4carbon, styles: [G_GC], contextWindow: GEMINI_WINDOW, price: GEMINI_PRICES.gemini4carbon, reasoningEfforts: GEMINI_EFFORTS },
          { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", ...MODEL_IDENTITIES.gemini4hydrogen, styles: [G_GC], contextWindow: GEMINI_WINDOW, price: GEMINI_PRICES.gemini4hydrogen, reasoningEfforts: GEMINI_XHIGH_EFFORTS },
        ],
      },
    ],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    modes: [
      {
        kind: "key",
        endpoints: {
          [O_CC]: "https://api.deepseek.com",
          [O_RESP]: "https://api.deepseek.com/v1",
          [A_MSG]: "https://api.deepseek.com/anthropic",
        },
        credentials: [{ via: "string", storageEnv: "DEEPSEEK_API_KEY", directCall: {} }],
        // ✅ 2026-09-10 — V4 Flash is RETIRED at DeepSeek's own endpoint, per the
        // vendor table these prices come from: the old id is "still accepted",
        // served by V4.1 Flash and billed at its rate. That is why the row could
        // not simply be left alone — a pin on it kept taking turns while ShipIt
        // named the wrong model, priced it at a retired rate and refused images
        // V4.1 can read. A retirement record fixes all three (req 13).
        // V4 Pro left the same day; both point at V4.1 Flash, the only row left.
        // The vendor routes `deepseek-v4-pro` there itself from 2026-09-14.
        retired: [
          {
            id: "deepseek-v4-flash",
            styles: [O_CC, O_RESP, A_MSG],
            successors: {
              [O_CC]: "deepseek-flash",
              [O_RESP]: "deepseek-flash",
              [A_MSG]: "deepseek-flash",
            },
          },
          {
            id: "deepseek-v4-pro",
            styles: [O_CC, O_RESP, A_MSG],
            successors: {
              [O_CC]: "deepseek-flash",
              [O_RESP]: "deepseek-flash",
              [A_MSG]: "deepseek-flash",
            },
          },
        ],
        // ✅ 2026-09-10 — `deepseek-flash` MEASURED on all three styles against
        // the real endpoint: all 200, with an impossible id answering 400 on
        // every one, so each is validated routing and not a silent default.
        // Evidence: `pair-verification.md`.
        models: [
          { id: "deepseek-flash", label: "V4.1 Flash", ...MODEL_IDENTITIES.deepseekV41Flash, styles: [O_CC, O_RESP, A_MSG], contextWindow: ONE_M, price: DEEPSEEK_PRICES.v41flash },
        ],
      },
    ],
  },
  {
    id: "zai",
    name: "GLM (Z.ai)",
    modes: [
      {
        kind: "sub",
        quota: "zai-plan-usage",
        // The coding plan must not use the general api/paas/v4 endpoint.
        endpoints: { [A_MSG]: "https://api.z.ai/api/anthropic" },
        credentials: [
          {
            via: "string",
            storageEnv: "ZAI_CODING_PLAN_KEY",
            // The plan requires Bearer; OpenCode's x-api-key path cannot carry it.
            targetOverride: { claude: { kind: "env", name: "ANTHROPIC_AUTH_TOKEN" } },
            carriers: ["claude"],
            // No directCall: Z.AI's own documentation restricts the coding plan
            // to supported tools.
          },
        ],
        retired: [],
        models: [
          // [1m] selects Claude Code's full context window.
          { id: "glm-5.3[1m]", label: "GLM-5.3", ...MODEL_IDENTITIES.glm53, styles: [A_MSG], contextWindow: ONE_M, price: GLM_PRICES.glm53Provisional },
          { id: "glm-5.2[1m]", label: "GLM-5.2", ...MODEL_IDENTITIES.glm52, styles: [A_MSG], contextWindow: ONE_M, price: GLM_PRICES.glm52 },
        ],
      },
      {
        kind: "key",
        endpoints: {
          [O_CC]: "https://api.z.ai/api/paas/v4",
          [A_MSG]: "https://api.z.ai/api/anthropic",
        },
        credentials: [{ via: "string", storageEnv: "ZAI_API_KEY", directCall: {} }],
        retired: [],
        models: [
          // Only the Anthropic path was verified for 5.3; Chat Completions probes hung.
          { id: "glm-5.3", label: "GLM-5.3", ...MODEL_IDENTITIES.glm53, styles: [A_MSG], contextWindow: ONE_M, price: GLM_PRICES.glm53Provisional },
          { id: "glm-5.2", label: "GLM-5.2", ...MODEL_IDENTITIES.glm52, styles: [O_CC, A_MSG], contextWindow: ONE_M, price: GLM_PRICES.glm52 },
        ],
      },
    ],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    modes: [
      {
        kind: "key",
        endpoints: {
          [O_CC]: "https://openrouter.ai/api/v1",
          [O_RESP]: "https://openrouter.ai/api/v1",
          [A_MSG]: "https://openrouter.ai/api",
        },
        credentials: [{ via: "string", storageEnv: "OPENROUTER_API_KEY", directCall: {} }],
        retired: [
          {
            id: "anthropic/claude-fable-5",
            styles: [A_MSG, O_CC],
            successors: { [A_MSG]: "anthropic/claude-fable-5.1", [O_CC]: "anthropic/claude-fable-5.1" },
          },
          // Google serves 3.7 Flash requests with 3.8 Flash (deprecations page, 2026-12-01).
          { id: "google/gemini-3.7-flash", styles: [A_MSG, O_CC], successors: { [A_MSG]: "google/gemini-3.8-flash", [O_CC]: "google/gemini-3.8-flash" } },
          // V4 Pro left on 2026-09-10; Flash carries all three of its styles here.
          {
            id: "deepseek/deepseek-v4-pro",
            styles: [A_MSG, O_CC, O_RESP],
            successors: {
              [A_MSG]: "deepseek/deepseek-v4-flash",
              [O_CC]: "deepseek/deepseek-v4-flash",
              [O_RESP]: "deepseek/deepseek-v4-flash",
            },
          },
        ],
        // Gateway styles were probed per model; see docs/252-custom-models/pair-verification.md.
        models: [
          // Listed by the gateway 2026-12-21 at Anthropic's rates; styles carried over from Opus 5.5, not probed.
          { id: "anthropic/claude-opus-5.6", label: "Opus 5.6", ...MODEL_IDENTITIES.opus56, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: ANTHROPIC_PRICES.opus56, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          // Listed by the gateway 2026-12-14 at Anthropic's rates; styles carried over from Opus 5, not probed.
          { id: "anthropic/claude-opus-5.5", label: "Opus 5.5", ...MODEL_IDENTITIES.opus55, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: ANTHROPIC_PRICES.opus55, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "anthropic/claude-opus-5", label: "Opus 5", ...MODEL_IDENTITIES.opus5, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: ANTHROPIC_PRICES.opus5 },
          { id: "anthropic/claude-sonnet-5", label: "Sonnet 5", ...MODEL_IDENTITIES.sonnet5, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: ANTHROPIC_PRICES.sonnet5 },
          // Listed by the gateway 2026-12-21 at Anthropic's rates; styles carried over from Sonnet 5, not probed.
          { id: "anthropic/claude-sonnet-5.6", label: "Sonnet 5.6", ...MODEL_IDENTITIES.sonnet56, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: ANTHROPIC_PRICES.sonnet56, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          // Styles carried over from the 5.0 probe, not re-measured for 5.1 (2026-09-01).
          { id: "anthropic/claude-fable-5.1", label: "Fable 5.1", ...MODEL_IDENTITIES.fable51, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: ANTHROPIC_PRICES.fable51 },
          // Listed by the gateway 2026-11-09 at Anthropic's rates; styles carried over from 5.1, not probed.
          { id: "anthropic/claude-fable-5.2", label: "Fable 5.2", ...MODEL_IDENTITIES.fable52, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: ANTHROPIC_PRICES.fable52, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          // ❌ 2026-09-10 — `deepseek/deepseek-v4.1-flash` is absent by
          // measurement, not oversight: OpenRouter lists it, but a live request
          // 404s on "Paid model training violation (account settings)" where the
          // two rows below answered 200 on the same key. Every provider fronting
          // it there trains on prompts, which the default privacy setting
          // excludes. Add it when a non-training provider serves the model.
          { id: "deepseek/deepseek-v4-flash", label: "DeepSeek V4 Flash", ...MODEL_IDENTITIES.deepseekV4Flash, styles: [A_MSG, O_CC, O_RESP], contextWindow: ONE_M, price: OPENROUTER_PRICES.v4flash },
          { id: "z-ai/glm-5.2", label: "GLM-5.2", ...MODEL_IDENTITIES.glm52, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: OPENROUTER_PRICES.glm52 },
          { id: "x-ai/grok-4.6", label: "Grok 4.6", ...MODEL_IDENTITIES.grok46, styles: [A_MSG, O_CC], contextWindow: HALF_M, price: OPENROUTER_PRICES.grok46 },
          // Listed by the gateway 2026-12-01; styles carried over from 3.7 Flash, not probed.
          { id: "google/gemini-3.8-flash", label: "Gemini 3.8 Flash", ...MODEL_IDENTITIES.gemini38flash, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: OPENROUTER_PRICES.gemini38flash },
          { id: "google/gemini-4-neon", label: "Gemini 4 Neon", ...MODEL_IDENTITIES.gemini4neon, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: OPENROUTER_PRICES.gemini4neon },
          { id: "google/gemini-4-carbon", label: "Gemini 4 Carbon", ...MODEL_IDENTITIES.gemini4carbon, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: OPENROUTER_PRICES.gemini4carbon },
          { id: "google/gemini-4-hydrogen", label: "Gemini 4 Hydrogen", ...MODEL_IDENTITIES.gemini4hydrogen, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: OPENROUTER_PRICES.gemini4hydrogen },
          // Listed by the gateway 2026-12-19; styles carried over from Hydrogen, not probed.
          { id: "google/gemini-helium", label: "Gemini Helium", ...MODEL_IDENTITIES.geminiHelium, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: OPENROUTER_PRICES.geminiHelium },
          { id: "moonshotai/kimi-k3", label: "Kimi K3", ...MODEL_IDENTITIES.kimiK3, styles: [A_MSG, O_CC, O_RESP], contextWindow: ONE_M, price: OPENROUTER_PRICES.kimiK3 },
          { id: "qwen/qwen3.8-max", label: "Qwen3.8 Max", ...MODEL_IDENTITIES.qwen38max, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: OPENROUTER_PRICES.qwen38max },
          { id: "stealth/ox-alpha", label: "Ox Alpha", ...MODEL_IDENTITIES.oxAlpha, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: OPENROUTER_PRICES.oxAlpha, reasoningEfforts: ["high", "low"] },
        ],
      },
    ],
  },
  {
    id: "vercel",
    name: "Vercel AI Gateway",
    modes: [
      {
        kind: "key",
        endpoints: {
          [O_CC]: "https://ai-gateway.vercel.sh/v1",
          [O_RESP]: "https://ai-gateway.vercel.sh/v1",
          [A_MSG]: "https://ai-gateway.vercel.sh",
        },
        credentials: [{ via: "string", storageEnv: "VERCEL_AI_GATEWAY_API_KEY", directCall: {} }],
        retired: [
          {
            id: "anthropic/claude-fable-5",
            styles: [A_MSG, O_CC],
            successors: { [A_MSG]: "anthropic/claude-fable-5.1", [O_CC]: "anthropic/claude-fable-5.1" },
          },
          // O_RESP takes GLM-5.2, not Flash: Pro's third style is a measurement and
          // the Flash row here carries only two. The one cross-vendor successor.
          {
            id: "deepseek/deepseek-v4-pro",
            styles: [A_MSG, O_CC, O_RESP],
            successors: {
              [A_MSG]: "deepseek/deepseek-v4-flash",
              [O_CC]: "deepseek/deepseek-v4-flash",
              [O_RESP]: "zai/glm-5.2",
            },
          },
          // Google serves 3.7 Flash requests with 3.8 Flash (deprecations page, 2026-12-01).
          { id: "google/gemini-3.7-flash", styles: [O_CC, O_RESP], successors: { [O_CC]: "google/gemini-3.8-flash", [O_RESP]: "google/gemini-3.8-flash" } },
          // GPT-5.6 rows left the gateway for GPT-6 (req 13). Both styles have a successor on the same row set.
          { id: "openai/gpt-5.6-sol", styles: [O_RESP, O_CC], successors: { [O_RESP]: "openai/gpt-6-sol", [O_CC]: "openai/gpt-6-sol" } },
          { id: "openai/gpt-5.6-terra", styles: [O_RESP, O_CC], successors: { [O_RESP]: "openai/gpt-6-sol", [O_CC]: "openai/gpt-6-sol" } },
        ],
        // Vercel's translation differs from OpenRouter's: Gemini failed A_MSG; Fable failed O_RESP.
        models: [
          // Listed by the gateway 2026-12-21 at Anthropic's rates; styles carried over from Opus 5.5, not probed.
          { id: "anthropic/claude-opus-5.6", label: "Opus 5.6", ...MODEL_IDENTITIES.opus56, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: ANTHROPIC_PRICES.opus56, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          // Listed by the gateway 2026-12-14 at Anthropic's rates; styles carried over from Opus 5, not probed.
          { id: "anthropic/claude-opus-5.5", label: "Opus 5.5", ...MODEL_IDENTITIES.opus55, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: ANTHROPIC_PRICES.opus55, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "anthropic/claude-opus-5", label: "Opus 5", ...MODEL_IDENTITIES.opus5, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: ANTHROPIC_PRICES.opus5 },
          { id: "anthropic/claude-sonnet-5", label: "Sonnet 5", ...MODEL_IDENTITIES.sonnet5, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: ANTHROPIC_PRICES.sonnet5 },
          // Listed by the gateway 2026-12-21 at Anthropic's rates; styles carried over from Sonnet 5, not probed.
          { id: "anthropic/claude-sonnet-5.6", label: "Sonnet 5.6", ...MODEL_IDENTITIES.sonnet56, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: ANTHROPIC_PRICES.sonnet56, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          // Styles carried over from 5.0, not re-measured for 5.1 (2026-09-01).
          { id: "anthropic/claude-fable-5.1", label: "Fable 5.1", ...MODEL_IDENTITIES.fable51, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: ANTHROPIC_PRICES.fable51 },
          // Listed by the gateway 2026-11-09 at Anthropic's rates; styles carried over from 5.1, not probed.
          { id: "anthropic/claude-fable-5.2", label: "Fable 5.2", ...MODEL_IDENTITIES.fable52, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: ANTHROPIC_PRICES.fable52, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          // Vercel's changelog lists these two GPT-6 ids; no GPT-6 rate is published there, so OpenAI's list rates stand in.
          { id: "openai/gpt-6-sol", label: "GPT-6 Sol", ...MODEL_IDENTITIES.gpt6sol, styles: [O_RESP, O_CC], contextWindow: { default: 1_050_000 }, price: OPENAI_PRICES.gpt6sol },
          { id: "openai/gpt-6-luna", label: "GPT-6 Luna", ...MODEL_IDENTITIES.gpt6luna, styles: [O_RESP, O_CC], contextWindow: { default: 1_050_000 }, price: OPENAI_PRICES.gpt6luna },
          { id: "deepseek/deepseek-v4-flash", label: "DeepSeek V4 Flash", ...MODEL_IDENTITIES.deepseekV4Flash, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: VERCEL_PRICES.v4flash },
          // Styles carried over from V4 Flash; probes returned 402 (2026-09-10).
          { id: "deepseek/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", ...MODEL_IDENTITIES.deepseekV41Flash, styles: [A_MSG, O_CC], contextWindow: ONE_M, price: VERCEL_PRICES.v41flash },
          { id: "zai/glm-5.2", label: "GLM-5.2", ...MODEL_IDENTITIES.glm52, styles: [A_MSG, O_CC, O_RESP], contextWindow: ONE_M, price: VERCEL_PRICES.glm52 },
          { id: "xai/grok-4.6", label: "Grok 4.6", ...MODEL_IDENTITIES.grok46, styles: [A_MSG, O_CC, O_RESP], contextWindow: HALF_M, price: VERCEL_PRICES.grok46 },
          // Listed by the gateway 2026-12-01; styles carried over from 3.7 Flash, not probed.
          { id: "google/gemini-3.8-flash", label: "Gemini 3.8 Flash", ...MODEL_IDENTITIES.gemini38flash, styles: [O_CC, O_RESP], contextWindow: ONE_M, price: VERCEL_PRICES.gemini38flash },
          { id: "google/gemini-4-neon", label: "Gemini 4 Neon", ...MODEL_IDENTITIES.gemini4neon, styles: [O_CC, O_RESP], contextWindow: ONE_M, price: VERCEL_PRICES.gemini4neon },
          { id: "google/gemini-4-carbon", label: "Gemini 4 Carbon", ...MODEL_IDENTITIES.gemini4carbon, styles: [O_CC, O_RESP], contextWindow: ONE_M, price: VERCEL_PRICES.gemini4carbon },
          { id: "google/gemini-4-hydrogen", label: "Gemini 4 Hydrogen", ...MODEL_IDENTITIES.gemini4hydrogen, styles: [O_CC, O_RESP], contextWindow: ONE_M, price: VERCEL_PRICES.gemini4hydrogen },
          // Listed by the gateway 2026-12-19; styles carried over from Hydrogen, not probed.
          { id: "google/gemini-helium", label: "Gemini Helium", ...MODEL_IDENTITIES.geminiHelium, styles: [O_CC, O_RESP], contextWindow: ONE_M, price: VERCEL_PRICES.geminiHelium },
          { id: "moonshotai/kimi-k3", label: "Kimi K3", ...MODEL_IDENTITIES.kimiK3, styles: [A_MSG, O_CC, O_RESP], contextWindow: ONE_M, price: VERCEL_PRICES.kimiK3 },
          { id: "alibaba/qwen3.8-max", label: "Qwen3.8 Max", ...MODEL_IDENTITIES.qwen38max, styles: [A_MSG, O_CC, O_RESP], contextWindow: ONE_M, price: VERCEL_PRICES.qwen38max },
        ],
      },
    ],
  },
  {
    id: "opencode",
    name: "OpenCode",
    modes: [
      {
        kind: "key",
        endpoints: {
          [A_MSG]: "https://opencode.ai/zen",
          [O_CC]: "https://opencode.ai/zen/v1",
          [O_RESP]: "https://opencode.ai/zen/v1",
        },
        credentials: [
          {
            via: "string",
            // Distinct from the CLI's auto-detected OPENCODE_API_KEY, which spawn routing scrubs.
            storageEnv: "OPENCODE_ZEN_API_KEY",
            // Claude Code's context_management request field is rejected by Zen.
            carriers: ["opencode2", "opencode", "codex"],
            directCall: {},
          },
        ],
        // V4 Pro left on 2026-09-10; these rows are `openai-chat-completions` only.
        retired: [
          {
            id: "deepseek-v4-pro",
            styles: [O_CC],
            successors: { [O_CC]: "deepseek-v4-flash" },
          },
          // GPT-5.6 rows left Zen for GPT-6 (req 13); Zen's GPT endpoint is Responses only.
          { id: "gpt-5.6-sol", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
          { id: "gpt-5.6-terra", styles: [O_RESP], successors: { [O_RESP]: "gpt-6.1-sol" } },
          { id: "gpt-5.6-luna", styles: [O_RESP], successors: { [O_RESP]: "gpt-6-luna" } },
        ],
        // Zen does not translate styles; use each model's published endpoint.
        models: [
          // Zen's runtime list carries Opus and Sonnet 5.6 at Anthropic's rates, over Messages (2026-12-21); no keyed turn run.
          { id: "claude-opus-5-6", label: "Opus 5.6", ...MODEL_IDENTITIES.opus56, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.opus56, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          // Zen's runtime list carries 5.5 at Anthropic's rates, over Messages (2026-12-14); no keyed turn run.
          { id: "claude-opus-5-5", label: "Opus 5.5", ...MODEL_IDENTITIES.opus55, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.opus55, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "claude-opus-5", label: "Opus 5", ...MODEL_IDENTITIES.opus5, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.opus5 },
          { id: "claude-sonnet-5", label: "Sonnet 5", ...MODEL_IDENTITIES.sonnet5, styles: [A_MSG], contextWindow: ONE_M, price: OPENCODE_ZEN_PRICES.sonnet5 },
          { id: "claude-sonnet-5-6", label: "Sonnet 5.6", ...MODEL_IDENTITIES.sonnet56, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.sonnet56, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          // 2026-09-01: live model validation rejects 5.1 despite models.dev listing it.
          { id: "claude-fable-5", label: "Fable 5", ...MODEL_IDENTITIES.fable5, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.fable5 },
          // Zen's runtime list carries 5.2 at Anthropic's rates (2026-11-09); no keyed turn run.
          { id: "claude-fable-5-2", label: "Fable 5.2", ...MODEL_IDENTITIES.fable52, styles: [A_MSG], contextWindow: ONE_M, price: ANTHROPIC_PRICES.fable52, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
          { id: "claude-haiku-4-5", label: "Haiku 4.5", ...MODEL_IDENTITIES.haiku45, styles: [A_MSG], contextWindow: { default: 200_000 }, price: ANTHROPIC_PRICES.haiku45 },
          { id: "kimi-k3", label: "Kimi K3", ...MODEL_IDENTITIES.kimiK3, styles: [O_CC], contextWindow: ONE_M, price: OPENCODE_ZEN_PRICES.kimiK3 },
          { id: "deepseek-v4-flash", label: "DeepSeek V4 Flash", ...MODEL_IDENTITIES.deepseekV4Flash, styles: [O_CC], contextWindow: ONE_M, price: OPENCODE_ZEN_PRICES.v4flash },
          { id: "glm-5.2", label: "GLM-5.2", ...MODEL_IDENTITIES.glm52, styles: [O_CC], contextWindow: ONE_M, price: OPENCODE_ZEN_PRICES.glm52 },
          { id: "x-preview-f-free", label: "Ox Alpha Free", ...MODEL_IDENTITIES.oxAlpha, styles: [O_CC], contextWindow: ONE_M, price: OPENCODE_ZEN_PRICES.oxAlpha, reasoningEfforts: ["max", "high", "low"] },
          { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", ...MODEL_IDENTITIES.gpt61sol, styles: [O_RESP], contextWindow: { default: 1_050_000 }, price: OPENCODE_ZEN_PRICES.gpt6sol },
          { id: "gpt-6-astra", label: "GPT-6 Astra", ...MODEL_IDENTITIES.gpt6astra, styles: [O_RESP], contextWindow: { default: 1_050_000 }, price: OPENCODE_ZEN_PRICES.gpt6astra },
          { id: "gpt-6-sol", label: "GPT-6 Sol", ...MODEL_IDENTITIES.gpt6sol, styles: [O_RESP], contextWindow: { default: 1_050_000 }, price: OPENCODE_ZEN_PRICES.gpt6sol },
          { id: "gpt-6-luna", label: "GPT-6 Luna", ...MODEL_IDENTITIES.gpt6luna, styles: [O_RESP], contextWindow: { default: 1_050_000 }, price: OPENCODE_ZEN_PRICES.gpt6luna },
          { id: "grok-4.6", label: "Grok 4.6", ...MODEL_IDENTITIES.grok46, styles: [O_RESP], contextWindow: HALF_M, price: OPENCODE_ZEN_PRICES.grok46 },
        ],
      },
      {
        kind: "sub",
        quota: "opencode-go-usage",
        endpoints: {
          [O_CC]: "https://opencode.ai/zen/go/v1",
          [O_RESP]: "https://opencode.ai/zen/go/v1",
        },
        credentials: [
          {
            via: "string",
            // Same secret as Zen, separate delivery name for the subscription route.
            storageEnv: "OPENCODE_GO_KEY",
            carriers: ["opencode2", "opencode", "codex"],
            // Go refused a generic HTTP-library agent with 403/1010 and a
            // session-less request with 400 MissingSessionID when docs/252
            // measured it, so a direct call names ShipIt and carries a session.
            // Probed again 2026-09-13: both now answer 401 before either check,
            // so the headers cannot be re-verified without a live key. The
            // session id identifies one conversation, so it is minted per call.
            directCall: {
              headers: { "User-Agent": "ShipIt" },
              perCallIdHeaders: ["x-opencode-session"],
            },
          },
        ],
        // V4 Pro left on 2026-09-10; these rows are `openai-chat-completions` only.
        retired: [
          {
            id: "deepseek-v4-pro",
            styles: [O_CC],
            successors: { [O_CC]: "deepseek-v4-flash" },
          },
          { id: "gpt-5.6-luna", styles: [O_RESP], successors: { [O_RESP]: "gpt-6-luna" } },
        ],
        // Qwen omitted pending a wire probe: vendor docs and models.dev disagree on its style.
        models: [
          { id: "glm-5.3", label: "GLM-5.3", ...MODEL_IDENTITIES.glm53, styles: [O_CC], contextWindow: ONE_M, price: OPENCODE_GO_PRICES.glm5x },
          { id: "glm-5.2", label: "GLM-5.2", ...MODEL_IDENTITIES.glm52, styles: [O_CC], contextWindow: ONE_M, price: OPENCODE_GO_PRICES.glm5x },
          { id: "kimi-k3", label: "Kimi K3", ...MODEL_IDENTITIES.kimiK3, styles: [O_CC], contextWindow: ONE_M, price: OPENCODE_GO_PRICES.kimiK3 },
          { id: "deepseek-v4-flash", label: "DeepSeek V4 Flash", ...MODEL_IDENTITIES.deepseekV4Flash, styles: [O_CC], contextWindow: ONE_M, price: OPENCODE_GO_PRICES.v4flash },
          // ✅ 2026-09-10 — MEASURED: a live chat-completions turn on `/zen/go/v1`
          // returned 200, against an impossible-id control answering 401 on the
          // same route. Go's own model list names "DeepSeek V4.1 Flash" too. Go
          // rejects a request lacking a named user agent or an `x-opencode-session`
          // header before it looks at the model — `pair-verification.md`.
          { id: "deepseek-flash", label: "DeepSeek V4.1 Flash", ...MODEL_IDENTITIES.deepseekV41Flash, styles: [O_CC], contextWindow: ONE_M, price: OPENCODE_GO_PRICES.v41flash },
          { id: "ox-alpha-free", label: "Ox Alpha Free", ...MODEL_IDENTITIES.oxAlpha, styles: [O_CC], contextWindow: ONE_M, price: OPENCODE_GO_PRICES.oxAlpha, reasoningEfforts: ["max", "high", "low"] },
          { id: "gpt-6-luna", label: "GPT-6 Luna", ...MODEL_IDENTITIES.gpt6luna, styles: [O_RESP], contextWindow: { default: 1_050_000 }, price: OPENCODE_GO_PRICES.gpt6luna },
        ],
      },
    ],
  },
] as const satisfies readonly ServiceDef[];

export type ServiceId = (typeof SERVICES)[number]["id"];
