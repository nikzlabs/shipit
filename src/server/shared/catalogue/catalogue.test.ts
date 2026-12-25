import { describe, it, expect } from "vitest";
import {
  SERVICES,
  HARNESSES,
  allHarnesses,
  allServices,
  catalogueEntriesForHarness,
  getHarness,
  getService,
  knownAgentId,
  reasoningOptionsFor,
  selectionHonoursEffort,
  catalogueContextWindows,
  catalogueModelLabels,
  contextWindowFor,
  credentialModeForStorageEnv,
  credentialStorageEnvNames,
  getMode,
  getModel,
  modeReportsQuota,
  subQuotaRefreshable,
  MODEL_FAMILY_IDS,
  MODEL_ID_ALIASES,
  MODEL_IDENTITIES,
  MODEL_IDENTITY_BY_KEY,
  modelIdentityFor,
  normalizeModelIdForIdentity,
  modesOfferingModel,
  catalogueModelIdsForHarness,
  eligibleEntriesForHarness,
  harnessCanCarry,
  harnessCredentialTarget,
  harnessServiceSupport,
  harnessSupportsMode,
  harnessSendsReasoningEffort,
  isSelectionEligible,
  resolveSpawnShaping,
  spawnCredentialTarget,
  parseSelection,
  resolveEndpoint,
  resolveModelSelection,
  resolveRetiredModelId,
  resolveStyle,
  retirementSuccessor,
  sameCredentialOwner,
  sameSelection,
  selectionExists,
  serializeSelection,
  storageEnvFor,
  allLoginIntegrations,
  credentialHarnessForLogin,
  harnessesForLoginIntegration,
  harnessForNativeService,
  loginIntegrationForService,
  serviceForLoginIntegration,
  visionSupportFor,
} from "./index.js";
import type {
  ApiStyle,
  BillingMode,
  BillingModeDef,
  HarnessId,
  ModelDef,
  ModelSelection,
  ServiceDef,
} from "./index.js";
import { formatModelName } from "../../../client/utils/format-model.js";
import { modelContextWindows } from "../model-windows.js";
import type { AgentCapabilities } from "../types/agent-types.js";

// Widen literal rows so invariant checks can index all API styles.
const CATALOGUE: readonly ServiceDef[] = SERVICES;

function everyRow(): { service: ServiceDef; mode: BillingModeDef; model: ModelDef }[] {
  return CATALOGUE.flatMap((service) =>
    service.modes.flatMap((mode) => mode.models.map((model) => ({ service, mode, model }))),
  );
}

describe("every shipped row carries real figures", () => {
  it.each(everyRow().map((r) => [`${r.service.id}/${r.mode.kind}/${r.model.id}`, r] as const))(
    "%s has a real price",
    (_label, row) => {
      const { longPrompt, ...flat } = row.model.price;
      for (const rate of Object.values({ ...flat, ...(longPrompt ? { longPrompt: Object.values(longPrompt) } : {}) }).flat()) {
        expect(rate).toBeGreaterThanOrEqual(0);
      }
    },
  );

  it.each(everyRow().map((r) => [`${r.service.id}/${r.mode.kind}/${r.model.id}`, r] as const))(
    "%s has a real context window",
    (_label, row) => {
      const { default: main, byHarness } = row.model.contextWindow;
      for (const tokens of [main, ...Object.values(byHarness ?? {})]) expect(tokens).toBeGreaterThan(0);
    },
  );

  it("prices are per million tokens and output is never cheaper than input", () => {
    for (const { service, mode, model } of everyRow()) {
      const where = `${service.id}/${mode.kind}/${model.id}`;
      if (model.price.input > 0) expect(model.price.input, where).toBeGreaterThan(0.001);
      expect(model.price.input, where).toBeLessThan(1000);
      expect(model.price.output, where).toBeGreaterThanOrEqual(model.price.input);
      expect(model.price.cacheRead, where).toBeLessThanOrEqual(model.price.input);
      expect(model.price.cacheWrite, where).toBeGreaterThanOrEqual(0);
    }
  });

  it("a gateway prices a model independently of the vendor that makes it", () => {
    const or = (modelId: string) => getModel({ serviceId: "openrouter", billingMode: "key", modelId });
    const vercel = (modelId: string) => getModel({ serviceId: "vercel", billingMode: "key", modelId });

    // On GLM-5.2: no DeepSeek model is on the vendor and both gateways any more.
    const zai = (modelId: string) => getModel({ serviceId: "zai", billingMode: "key", modelId });
    expect(or("z-ai/glm-5.2")?.price.input).not.toBe(zai("glm-5.2")!.price.input);
    expect(vercel("zai/glm-5.2")?.price.input).not.toBe(zai("glm-5.2")!.price.input);
    expect(or("deepseek/deepseek-v4-flash")?.price.input).not.toBe(
      vercel("deepseek/deepseek-v4-flash")?.price.input,
    );
    expect(or("google/gemini-3.8-flash")?.price.input).not.toBe(
      vercel("google/gemini-3.8-flash")?.price.input,
    );
  });
});

describe("a model's declared styles are reachable", () => {
  it("every model style has an endpoint on its own mode", () => {
    for (const { service, mode, model } of everyRow()) {
      for (const style of model.styles) {
        expect(
          mode.endpoints[style],
          `${service.id}/${mode.kind}/${model.id} declares ${style} with no endpoint`,
        ).toBeTruthy();
      }
    }
  });

  it("every model declares at least one style", () => {
    for (const { service, mode, model } of everyRow()) {
      expect(model.styles.length, `${service.id}/${mode.kind}/${model.id}`).toBeGreaterThan(0);
    }
  });
});

describe("model identity and lineage (docs/261 req 4)", () => {
  it("every offering declares both fields, from the declared sets", () => {
    for (const { service, mode, model } of everyRow()) {
      const where = `${service.id}/${mode.kind}/${model.id}`;
      expect(model.canonicalModelKey, `${where} has no canonicalModelKey`).toBeTruthy();
      expect(MODEL_FAMILY_IDS, `${where} declares an unknown family`).toContain(model.family);
    }
  });

  it("every authored pair is one the shared declaration carries", () => {
    for (const { service, mode, model } of everyRow()) {
      const declared = MODEL_IDENTITY_BY_KEY[model.canonicalModelKey];
      const where = `${service.id}/${mode.kind}/${model.id}`;
      expect(declared, `${where} names an undeclared canonical model`).toBeTruthy();
      expect(declared?.family, `${where} disagrees with the declared family`).toBe(model.family);
    }
  });

  it("every row's id reduces to its own canonical key, or is a declared alias", () => {
    for (const { service, mode, model } of everyRow()) {
      const where = `${service.id}/${mode.kind}/${model.id}`;
      const alias = MODEL_ID_ALIASES[model.id];
      if (alias !== undefined) {
        expect(alias, `${where} is declared an alias of a different model`).toBe(
          model.canonicalModelKey,
        );
        continue;
      }
      expect(
        normalizeModelIdForIdentity(model.id),
        `${where} names an identity its id does not match — either the wrong `
          + `MODEL_IDENTITIES entry was spread, or it needs a MODEL_ID_ALIASES entry`,
      ).toBe(model.canonicalModelKey);
    }
  });

  it("no billing mode offers the same canonical model twice", () => {
    for (const service of CATALOGUE) {
      for (const mode of service.modes) {
        const keys = mode.models.map((m) => m.canonicalModelKey);
        expect(
          new Set(keys).size,
          `${service.id}/${mode.kind} offers one canonical model under two rows`,
        ).toBe(keys.length);
      }
    }
  });

  it("declares no alias for a row that does not exist", () => {
    const ids = new Set(everyRow().map((r) => r.model.id));
    for (const id of Object.keys(MODEL_ID_ALIASES)) {
      expect(ids, `${id} is aliased and offered nowhere`).toContain(id);
    }
  });

  it("every member of a canonicalModelKey group agrees on its family", () => {
    const byKey = new Map<string, { family: string; where: string }>();
    for (const { service, mode, model } of everyRow()) {
      const where = `${service.id}/${mode.kind}/${model.id}`;
      const seen = byKey.get(model.canonicalModelKey);
      if (!seen) {
        byKey.set(model.canonicalModelKey, { family: model.family, where });
        continue;
      }
      expect(model.family, `${where} disagrees with ${seen.where}`).toBe(seen.family);
    }
  });

  it("a gateway-served model IS the vendor-served one", () => {
    const direct = getModel({ serviceId: "anthropic", billingMode: "sub", modelId: "claude-opus-5" });
    const gateway = getModel({
      serviceId: "openrouter",
      billingMode: "key",
      modelId: "anthropic/claude-opus-5",
    });
    expect(direct?.canonicalModelKey).toBe(gateway?.canonicalModelKey);
    expect(direct?.id).not.toBe(gateway?.id);
  });

  it("GLM's two spellings are one model", () => {
    const plan = getModel({ serviceId: "zai", billingMode: "sub", modelId: "glm-5.2[1m]" });
    const key = getModel({ serviceId: "zai", billingMode: "key", modelId: "glm-5.2" });
    expect(plan?.canonicalModelKey).toBe(key?.canonicalModelKey);
  });

  it("siblings share a family and differ as models", () => {
    const opus = getModel({ serviceId: "anthropic", billingMode: "sub", modelId: "claude-opus-5" });
    const sonnet = getModel({ serviceId: "anthropic", billingMode: "sub", modelId: "claude-sonnet-5" });
    expect(opus?.family).toBe(sonnet?.family);
    expect(opus?.canonicalModelKey).not.toBe(sonnet?.canonicalModelKey);
  });

  it("one model under two gateway namespaces stays one model", () => {
    const pairs = [
      { or: "x-ai/grok-4.6", vercel: "xai/grok-4.6", key: "grok-4.6", family: "grok" },
      {
        or: "qwen/qwen3.8-max",
        vercel: "alibaba/qwen3.8-max",
        key: "qwen3.8-max",
        family: "qwen",
      },
    ] as const;
    for (const pair of pairs) {
      const or = getModel({ serviceId: "openrouter", billingMode: "key", modelId: pair.or });
      const vercel = getModel({ serviceId: "vercel", billingMode: "key", modelId: pair.vercel });
      expect(or?.canonicalModelKey, `${pair.or} is missing or misidentified`).toBe(pair.key);
      expect(vercel?.canonicalModelKey, `${pair.vercel} is missing or misidentified`).toBe(pair.key);
      expect(or?.family).toBe(pair.family);
      expect(vercel?.family).toBe(pair.family);
      expect(or?.id).not.toBe(vercel?.id);
    }
  });

  it("declares no identity no row uses", () => {
    const used = new Set(everyRow().map((r) => r.model.canonicalModelKey));
    for (const entry of Object.values(MODEL_IDENTITIES)) {
      expect(used, `${entry.canonicalModelKey} is declared and unused`).toContain(
        entry.canonicalModelKey,
      );
    }
  });

  it("reports a selection's identity, and nothing for a triple naming no row", () => {
    expect(
      modelIdentityFor({ serviceId: "deepseek", billingMode: "key", modelId: "deepseek-flash" }),
    ).toEqual({ canonicalModelKey: "deepseek-v4.1-flash", family: "deepseek" });
    expect(
      modelIdentityFor({ serviceId: "deepseek", billingMode: "key", modelId: "nope" }),
    ).toBeUndefined();
  });

});

describe("the selection triple names exactly one row", () => {
  it("a service holds at most one mode per kind", () => {
    for (const service of CATALOGUE) {
      const kinds = service.modes.map((m) => m.kind);
      expect(new Set(kinds).size, `${service.id} has duplicate billing modes`).toBe(kinds.length);
    }
  });

  it("a mode holds no duplicate model id", () => {
    for (const service of CATALOGUE) {
      for (const mode of service.modes) {
        const ids = mode.models.map((m) => m.id);
        expect(new Set(ids).size, `${service.id}/${mode.kind} has a duplicate model id`).toBe(ids.length);
      }
    }
  });

  it("service ids are unique", () => {
    const ids = SERVICES.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("every mode can be authenticated", () => {
  it("declares at least one credential shape", () => {
    for (const service of CATALOGUE) {
      for (const mode of service.modes) {
        expect(mode.credentials.length, `${service.id}/${mode.kind}`).toBeGreaterThan(0);
      }
    }
  });

  it("a subscription mode names the reader that fills its indicator", () => {
    for (const service of CATALOGUE) {
      for (const mode of service.modes) {
        if (mode.kind !== "sub") continue;
        expect(Object.hasOwn(mode, "quota"), `${service.id}/sub declares no quota field`).toBe(true);
        expect(typeof mode.quota, `${service.id}/sub quota must be a reader id`).toBe("string");
      }
    }
  });
});

describe("quota integrations that are implemented, and those that can be re-read (planning#339)", () => {
  it.each([
    ["anthropic", true, true],
    ["openai", true, false],
    ["zai", true, true],
    ["opencode", false, false],
    ["xai", true, true],
  ])("%s: reports quota %s, refreshable %s", (serviceId, reports, refreshable) => {
    expect(modeReportsQuota(serviceId, "sub")).toBe(reports);
    expect(subQuotaRefreshable(serviceId)).toBe(refreshable);
  });

  it("a key mode never reports a quota and is never refreshable", () => {
    for (const service of CATALOGUE) {
      if (!service.modes.some((mode) => mode.kind === "key")) continue;
      expect(modeReportsQuota(service.id, "key"), `${service.id}/key`).toBe(false);
      if (!service.modes.some((mode) => mode.kind === "sub")) {
        expect(subQuotaRefreshable(service.id), service.id).toBe(false);
      }
    }
  });

  it("nothing is refreshable without also reporting", () => {
    for (const service of CATALOGUE) {
      if (subQuotaRefreshable(service.id)) {
        expect(modeReportsQuota(service.id, "sub"), service.id).toBe(true);
      }
    }
  });
});

describe("retirement records keep a session able to take a turn (req 13)", () => {
  it("names a successor for every style the retired model was declared under", () => {
    for (const service of CATALOGUE) {
      for (const mode of service.modes) {
        for (const retired of mode.retired) {
          expect(retired.styles.length, `${service.id}/${mode.kind}/${retired.id}`).toBeGreaterThan(0);
          for (const style of retired.styles) {
            const successorId = retired.successors[style];
            expect(
              successorId,
              `${service.id}/${mode.kind}: ${retired.id} has no successor for ${style}`,
            ).toBeTruthy();
          }
        }
      }
    }
  });

  it("resolves each successor to a current model of the SAME mode, under that style", () => {
    for (const service of CATALOGUE) {
      for (const mode of service.modes) {
        for (const retired of mode.retired) {
          for (const [style, successorId] of Object.entries(retired.successors)) {
            const successor = mode.models.find((m) => m.id === successorId);
            expect(
              successor,
              `${service.id}/${mode.kind}: successor ${successorId} is not a current model of this mode`,
            ).toBeDefined();
            expect(
              successor?.styles.includes(style as ApiStyle),
              `${service.id}/${mode.kind}: successor ${successorId} is not declared under ${style}`,
            ).toBe(true);
          }
        }
      }
    }
  });

  it("never retires an id that is still a current model of the same mode", () => {
    for (const service of CATALOGUE) {
      for (const mode of service.modes) {
        for (const retired of mode.retired) {
          expect(
            mode.models.some((m) => m.id === retired.id),
            `${service.id}/${mode.kind}: ${retired.id} is both retired and current`,
          ).toBe(false);
        }
      }
    }
  });
});

describe("resolving a retired model (req 13, phase 8)", () => {
  const RETIRED: ModelSelection = { serviceId: "openai", billingMode: "sub", modelId: "gpt-5.6" };

  it("moves a pinned selection onto the successor of its OWN service and mode", () => {
    expect(retirementSuccessor("codex", RETIRED)).toEqual({
      serviceId: "openai",
      billingMode: "sub",
      modelId: "gpt-6.1-sol",
    });
    expect(retirementSuccessor("codex", { ...RETIRED, billingMode: "key" })).toEqual({
      serviceId: "openai",
      billingMode: "key",
      modelId: "gpt-6.1-sol",
    });
  });

  it("never crosses the service or the billing mode", () => {
    for (const harness of HARNESSES) {
      for (const service of CATALOGUE) {
        for (const mode of service.modes) {
          for (const retired of mode.retired) {
            const successor = retirementSuccessor(harness.id, {
              serviceId: service.id,
              billingMode: mode.kind,
              modelId: retired.id,
            });
            if (!successor) continue;
            expect(successor.serviceId, `${service.id}/${mode.kind}`).toBe(service.id);
            expect(successor.billingMode, `${service.id}/${mode.kind}`).toBe(mode.kind);
          }
        }
      }
    }
  });

  it("only ever lands on a model the harness can actually run", () => {
    for (const harness of HARNESSES) {
      for (const service of CATALOGUE) {
        for (const mode of service.modes) {
          for (const retired of mode.retired) {
            const successor = retirementSuccessor(harness.id, {
              serviceId: service.id,
              billingMode: mode.kind,
              modelId: retired.id,
            });
            if (!successor) continue;
            const model = getModel(successor);
            expect(model, `${harness.id}: ${successor.modelId}`).toBeDefined();
            expect(
              resolveStyle(harness.id, model!),
              `${harness.id} cannot speak to successor ${successor.modelId}`,
            ).toBeDefined();
          }
        }
      }
    }
  });

  it("leaves NO mode that offered a retired model without a record for it", () => {
    // The invariant loops iterate `mode.retired`, so an omitted record passes in
    // silence — two of these five did. Named by hand for that reason; Vercel's
    // pair is also the per-style split.
    const RETIRED_V4_PRO: { serviceId: string; billingMode: BillingMode; harness: HarnessId; to: string }[] = [
      { serviceId: "deepseek", billingMode: "key", harness: "claude", to: "deepseek-flash" },
      { serviceId: "deepseek", billingMode: "key", harness: "codex", to: "deepseek-flash" },
      { serviceId: "openrouter", billingMode: "key", harness: "claude", to: "deepseek/deepseek-v4-flash" },
      { serviceId: "openrouter", billingMode: "key", harness: "codex", to: "deepseek/deepseek-v4-flash" },
      { serviceId: "vercel", billingMode: "key", harness: "claude", to: "deepseek/deepseek-v4-flash" },
      { serviceId: "vercel", billingMode: "key", harness: "codex", to: "zai/glm-5.2" },
      // OpenCode is `openai-chat-completions` only, which Claude Code does not speak.
      { serviceId: "opencode", billingMode: "key", harness: "opencode", to: "deepseek-v4-flash" },
      { serviceId: "opencode", billingMode: "sub", harness: "opencode", to: "deepseek-v4-flash" },
    ];
    for (const { serviceId, billingMode, harness, to } of RETIRED_V4_PRO) {
      const modelId = serviceId === "openrouter" || serviceId === "vercel"
        ? "deepseek/deepseek-v4-pro"
        : "deepseek-v4-pro";
      expect(
        retirementSuccessor(harness, { serviceId, billingMode, modelId }),
        `${serviceId}/${billingMode} offers ${harness} no successor for ${modelId}`,
      ).toEqual({ serviceId, billingMode, modelId: to });
    }
  });

  it("offers nothing to a harness that speaks none of the retired model's styles", () => {
    expect(retirementSuccessor("claude", RETIRED)).toBeUndefined();
  });

  it("says nothing about a model that is still current, or that never existed", () => {
    expect(
      retirementSuccessor("codex", { ...RETIRED, modelId: "gpt-6.1-sol" }),
    ).toBeUndefined();
    expect(retirementSuccessor("codex", { ...RETIRED, modelId: "nope" })).toBeUndefined();
    expect(
      retirementSuccessor("codex", { ...RETIRED, serviceId: "nope" }),
    ).toBeUndefined();
  });

  it("resolves a BARE retired id for a caller that has no service", () => {
    expect(resolveRetiredModelId("codex", "gpt-5.6", "openai")).toEqual({
      serviceId: "openai",
      billingMode: "sub",
      modelId: "gpt-6.1-sol",
    });
    expect(resolveRetiredModelId("claude", "gpt-5.6", "openai")).toBeUndefined();
    expect(resolveRetiredModelId("codex", undefined)).toBeUndefined();
  });

  it("does not answer for a service other than the one asked about", () => {
    const CONTESTED = "claude-fable-5";
    expect(
      CATALOGUE.find((s) => s.id === "anthropic")!
        .modes.some((m) => m.retired.some((r) => r.id === CONTESTED)),
    ).toBe(true);
    expect(
      CATALOGUE.find((s) => s.id === "opencode")!
        .modes.some((m) => m.models.some((model) => model.id === CONTESTED)),
    ).toBe(true);

    expect(
      retirementSuccessor("claude", { serviceId: "opencode", billingMode: "key", modelId: CONTESTED }),
    ).toBeUndefined();
    expect(
      retirementSuccessor("claude", { serviceId: "anthropic", billingMode: "sub", modelId: CONTESTED }),
    ).toEqual({ serviceId: "anthropic", billingMode: "sub", modelId: "claude-fable-5-1" });

    expect(retirementSuccessor("codex", { serviceId: "anthropic", billingMode: "sub", modelId: "gpt-5.6" })).toBeUndefined();
  });
});

describe("harnesses", () => {
  it("declare at least one style and one credential destination", () => {
    for (const harness of HARNESSES) {
      expect(harness.styles.length, harness.id).toBeGreaterThan(0);
      const targets = harness.spawn.credential;
      expect(
        Boolean(targets.string ?? targets.account),
        `${harness.id} can authenticate nothing at all`,
      ).toBe(true);
    }
  });

  it("name a native service that exists", () => {
    for (const harness of HARNESSES) {
      if (!harness.nativeService) continue;
      expect(
        SERVICES.some((s) => s.id === harness.nativeService),
        `${harness.id} names unknown native service ${harness.nativeService}`,
      ).toBe(true);
    }
  });

  it("resolve a style for every model they join with, and an endpoint with it", () => {
    for (const harness of HARNESSES) {
      for (const entry of catalogueEntriesForHarness(harness.id)) {
        const style = resolveStyle(harness.id, entry.model);
        expect(style, `${harness.id} joined ${entry.model.id} with no style`).toBeDefined();
        expect(
          resolveEndpoint(harness.id, entry.selection),
          `${harness.id}/${entry.service.id}/${entry.model.id} has no endpoint`,
        ).toBeTruthy();
      }
    }
  });
});

describe("the harness\u00d7service join", () => {
  it("leads with the harness's own vendor, in the order the picker had", () => {
    expect(catalogueModelIdsForHarness("claude").slice(0, 9)).toEqual([
      "claude-opus-5-6",
      "claude-opus-5-5",
      "claude-opus-5",
      "claude-sonnet-5",
      "claude-sonnet-5-5",
      "claude-sonnet-5-6",
      "haiku",
      "claude-haiku-5-5",
      "claude-fable-5-1",
    ]);
    expect(catalogueModelIdsForHarness("codex").slice(0, 5)).toEqual([
      "gpt-6.1-sol",
      "gpt-6.3-astra",
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna",
    ]);
  });

  it("offers Opus 5.5 under both Anthropic billing modes behind Opus 5.6", () => {
    for (const billingMode of ["sub", "key"] as const) {
      const selection = { serviceId: "anthropic", billingMode, modelId: "claude-opus-5-5" };
      expect(getModel(selection)).toMatchObject({
        label: "Opus 5.5", canonicalModelKey: "claude-opus-5.5", family: "claude",
        contextWindow: { default: 1_000_000 },
        price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
      });
      expect(resolveSpawnShaping("claude", selection)?.style).toBe("anthropic-messages");
      expect(visionSupportFor(selection)).toBe("yes");
      expect(reasoningOptionsFor("claude", selection).map((option) => option.value))
        .toEqual(["low", "medium", "high", "xhigh", "max"]);
      if (billingMode === "key") {
        expect(reasoningOptionsFor("opencode", selection).map((option) => option.value))
          .toEqual(["low", "medium", "high", "xhigh", "max"]);
      }
      expect(resolveSpawnShaping("codex", selection)).toBeUndefined();
      expect(getMode("anthropic", billingMode)?.models[1]?.id).toBe("claude-opus-5-5");
    }
    expect(MODEL_ID_ALIASES["claude-opus-5-5"]).toBe("claude-opus-5.5");
  });

  it("offers Sonnet 5.5 under both Anthropic billing modes without replacing the default", () => {
    for (const billingMode of ["sub", "key"] as const) {
      const selection = { serviceId: "anthropic", billingMode, modelId: "claude-sonnet-5-5" };
      expect(getModel(selection)).toMatchObject({
        label: "Sonnet 5.5", canonicalModelKey: "claude-sonnet-5.5", family: "claude",
        contextWindow: { default: 1_000_000 },
        price: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
      });
      expect(resolveSpawnShaping("claude", selection)?.style).toBe("anthropic-messages");
      expect(visionSupportFor(selection)).toBe("yes");
      expect(reasoningOptionsFor("claude", selection).map((option) => option.value))
        .toEqual(["low", "medium", "high", "xhigh", "max"]);
      if (billingMode === "key") {
        expect(reasoningOptionsFor("opencode", selection).map((option) => option.value))
          .toEqual(["low", "medium", "high", "xhigh", "max"]);
      }
      expect(resolveSpawnShaping("codex", selection)).toBeUndefined();
    }
    expect(catalogueModelIdsForHarness("claude")[0]).toBe("claude-opus-5-6");
    expect(MODEL_ID_ALIASES["claude-sonnet-5-5"]).toBe("claude-sonnet-5.5");
  });

  it("offers Haiku 5.5 under both Anthropic billing modes beside Haiku 4.5", () => {
    for (const billingMode of ["sub", "key"] as const) {
      const selection = { serviceId: "anthropic", billingMode, modelId: "claude-haiku-5-5" };
      expect(getModel(selection)).toMatchObject({
        label: "Haiku 5.5", canonicalModelKey: "claude-haiku-5.5", family: "claude",
        contextWindow: { default: 1_000_000 },
        price: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
      });
      expect(resolveSpawnShaping("claude", selection)?.style).toBe("anthropic-messages");
      expect(visionSupportFor(selection)).toBe("yes");
      expect(reasoningOptionsFor("claude", selection).map((option) => option.value))
        .toEqual(["low", "medium", "high", "xhigh", "max"]);
      if (billingMode === "key") {
        expect(reasoningOptionsFor("opencode", selection).map((option) => option.value))
          .toEqual(["low", "medium", "high", "xhigh", "max"]);
      }
      expect(resolveSpawnShaping("codex", selection)).toBeUndefined();
      expect(getModel({ serviceId: "anthropic", billingMode, modelId: "haiku" })?.label).toBe("Haiku 4.5");
    }
    expect(catalogueModelIdsForHarness("claude")[0]).toBe("claude-opus-5-6");
    expect(MODEL_ID_ALIASES["claude-haiku-5-5"]).toBe("claude-haiku-5.5");
  });

  it("offers Fable 5.2 beside Fable 5.1 at Anthropic, both gateways and Zen", () => {
    const price = { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 };
    for (const billingMode of ["sub", "key"] as const) {
      const selection = { serviceId: "anthropic", billingMode, modelId: "claude-fable-5-2" };
      expect(getModel(selection)).toMatchObject({
        label: "Fable 5.2", canonicalModelKey: "claude-fable-5.2", family: "claude",
        contextWindow: { default: 1_000_000 }, price,
      });
      expect(resolveSpawnShaping("claude", selection)?.style).toBe("anthropic-messages");
      expect(visionSupportFor(selection)).toBe("yes");
      expect(reasoningOptionsFor("claude", selection).map((option) => option.value))
        .toEqual(["low", "medium", "high", "xhigh", "max"]);
      expect(getModel({ serviceId: "anthropic", billingMode, modelId: "claude-fable-5-1" })?.label).toBe("Fable 5.1");
    }
    for (const serviceId of ["openrouter", "vercel"]) {
      expect(getModel({ serviceId, billingMode: "key", modelId: "anthropic/claude-fable-5.2" })).toMatchObject({
        label: "Fable 5.2", canonicalModelKey: "claude-fable-5.2", price,
      });
    }
    expect(modesOfferingModel("claude-fable-5-2")).toEqual([
      { serviceId: "anthropic", billingMode: "sub" },
      { serviceId: "anthropic", billingMode: "key" },
      { serviceId: "opencode", billingMode: "key" },
    ]);
    expect(resolveModelSelection("claude-fable-5-2")?.serviceId).toBe("anthropic");
    expect(reasoningOptionsFor("opencode", { serviceId: "opencode", billingMode: "key", modelId: "claude-fable-5-2" })
      .map((option) => option.value)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(catalogueModelIdsForHarness("claude")[0]).toBe("claude-opus-5-6");
    expect(MODEL_ID_ALIASES["claude-fable-5-2"]).toBe("claude-fable-5.2");
  });

  it("offers Opus 5.5 at both gateways and Zen, at Anthropic's rates, behind Opus 5.6", () => {
    const price = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
    const efforts = ["low", "medium", "high", "xhigh", "max"];
    for (const serviceId of ["openrouter", "vercel"]) {
      const selection = { serviceId, billingMode: "key" as const, modelId: "anthropic/claude-opus-5.5" };
      expect(getModel(selection)).toMatchObject({
        label: "Opus 5.5", canonicalModelKey: "claude-opus-5.5", price,
        styles: ["anthropic-messages", "openai-chat-completions"], contextWindow: { default: 1_000_000 },
      });
      expect(visionSupportFor(selection)).toBe("yes");
      expect(getMode(serviceId, "key")?.models[1]?.id).toBe("anthropic/claude-opus-5.5");
    }
    const zen = { serviceId: "opencode", billingMode: "key" as const, modelId: "claude-opus-5-5" };
    expect(getModel(zen)).toMatchObject({ label: "Opus 5.5", price, styles: ["anthropic-messages"] });
    expect(getMode("opencode", "key")?.models[1]?.id).toBe("claude-opus-5-5");
    expect(reasoningOptionsFor("opencode", zen).map((option) => option.value)).toEqual(efforts);
    expect(modesOfferingModel("claude-opus-5-5")).toEqual([
      { serviceId: "anthropic", billingMode: "sub" },
      { serviceId: "anthropic", billingMode: "key" },
      { serviceId: "opencode", billingMode: "key" },
    ]);
    expect(resolveModelSelection("claude-opus-5-5")?.serviceId).toBe("anthropic");
  });

  it("offers Opus 5.6 and Sonnet 5.6 at Anthropic, both gateways and Zen, with Opus 5.6 the default", () => {
    const efforts = ["low", "medium", "high", "xhigh", "max"];
    const rows = [
      { id: "claude-opus-5-6", gatewayId: "anthropic/claude-opus-5.6", label: "Opus 5.6", key: "claude-opus-5.6",
        price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } },
      { id: "claude-sonnet-5-6", gatewayId: "anthropic/claude-sonnet-5.6", label: "Sonnet 5.6", key: "claude-sonnet-5.6",
        price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } },
    ];
    for (const row of rows) {
      for (const billingMode of ["sub", "key"] as const) {
        const selection = { serviceId: "anthropic", billingMode, modelId: row.id };
        expect(getModel(selection)).toMatchObject({
          label: row.label, canonicalModelKey: row.key, family: "claude",
          contextWindow: { default: 1_000_000 }, price: row.price,
        });
        expect(resolveSpawnShaping("claude", selection)?.style).toBe("anthropic-messages");
        expect(visionSupportFor(selection)).toBe("yes");
        expect(reasoningOptionsFor("claude", selection).map((option) => option.value)).toEqual(efforts);
        expect(resolveSpawnShaping("codex", selection)).toBeUndefined();
        expect(getMode("anthropic", billingMode)?.models[0]?.id).toBe("claude-opus-5-6");
      }
      for (const serviceId of ["openrouter", "vercel"]) {
        const selection = { serviceId, billingMode: "key" as const, modelId: row.gatewayId };
        expect(getModel(selection)).toMatchObject({
          label: row.label, canonicalModelKey: row.key, price: row.price,
          styles: ["anthropic-messages", "openai-chat-completions"], contextWindow: { default: 1_000_000 },
        });
        expect(visionSupportFor(selection)).toBe("yes");
        expect(getMode(serviceId, "key")?.models[0]?.id).toBe("anthropic/claude-opus-5.6");
      }
      const zen = { serviceId: "opencode", billingMode: "key" as const, modelId: row.id };
      expect(getModel(zen)).toMatchObject({ label: row.label, price: row.price, styles: ["anthropic-messages"] });
      expect(reasoningOptionsFor("opencode", zen).map((option) => option.value)).toEqual(efforts);
      expect(modesOfferingModel(row.id)).toEqual([
        { serviceId: "anthropic", billingMode: "sub" },
        { serviceId: "anthropic", billingMode: "key" },
        { serviceId: "opencode", billingMode: "key" },
      ]);
      expect(resolveModelSelection(row.id)?.serviceId).toBe("anthropic");
      expect(MODEL_ID_ALIASES[row.id]).toBe(row.key);
    }
    expect(getMode("opencode", "key")?.models[0]?.id).toBe("claude-opus-5-6");
    expect(catalogueModelIdsForHarness("claude")[0]).toBe("claude-opus-5-6");
  });

  it("offers GPT-6 Astra through both OpenAI billing modes without making it the default", () => {
    const selections = (["sub", "key"] as const).map((billingMode) => ({
      billingMode,
      model: getModel({ serviceId: "openai", billingMode, modelId: "gpt-6-astra" }),
    }));

    for (const { billingMode, model } of selections) {
      expect(model, `openai/${billingMode}`).toMatchObject({
        label: "GPT-6 Astra",
        canonicalModelKey: "gpt-6-astra",
        family: "gpt",
        contextWindow: { default: 272_000 },
        price: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
        reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      });
      expect(model?.styles).toEqual(["openai-responses"]);
    }
    const keySelection = {
      serviceId: "openai",
      billingMode: "key" as const,
      modelId: "gpt-6-astra",
    };
    expect(reasoningOptionsFor("codex", keySelection).map((option) => option.value))
      .toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(reasoningOptionsFor("grok", keySelection)).toEqual([]);
    expect(catalogueModelIdsForHarness("codex")[0]).toBe("gpt-6.1-sol");
    expect(visionSupportFor({ serviceId: "openai", billingMode: "sub", modelId: "gpt-6-astra" }))
      .toBe("yes");
  });

  it.each([
    ["gpt-6-sol", "GPT-6 Sol", { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }],
    ["gpt-6-luna", "GPT-6 Luna", { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }],
  ] as const)("offers %s with reasoning and tools on both OpenAI billing modes", (modelId, label, price) => {
    for (const billingMode of ["sub", "key"] as const) {
      const selection = { serviceId: "openai", billingMode, modelId };
      expect(getModel(selection)).toMatchObject({
        label, canonicalModelKey: modelId, family: "gpt", price,
        styles: ["openai-responses"], contextWindow: { default: 1_050_000 },
      });
      expect(visionSupportFor(selection)).toBe("yes");
      for (const harness of ["codex", "opencode"] as const) {
        expect(catalogueEntriesForHarness(harness).some((entry) => sameSelection(entry.selection, selection))).toBe(true);
        expect(resolveStyle(harness, getModel(selection)!, billingMode === "sub" ? "account" : "string"))
          .toBe("openai-responses");
        expect(reasoningOptionsFor(harness, selection).map((option) => option.value))
          .toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
        expect(selectionHonoursEffort(harness, selection, "minimal")).toBe(false);
      }
      if (billingMode === "key") expect(reasoningOptionsFor("grok", selection)).toEqual([]);
    }
  });

  it("offers GPT-6.1 Sol on both OpenAI billing modes without none reasoning or replacing the default", () => {
    for (const billingMode of ["sub", "key"] as const) {
      const selection = { serviceId: "openai", billingMode, modelId: "gpt-6.1-sol" };
      expect(getModel(selection)).toMatchObject({
        label: "GPT-6.1 Sol", canonicalModelKey: "gpt-6.1-sol", family: "gpt",
        price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
        styles: ["openai-responses"], contextWindow: { default: 1_050_000 },
      });
      expect(visionSupportFor(selection)).toBe("yes");
      for (const harness of ["codex", "opencode"] as const) {
        expect(catalogueEntriesForHarness(harness).some((entry) => sameSelection(entry.selection, selection))).toBe(true);
        expect(resolveStyle(harness, getModel(selection)!, billingMode === "sub" ? "account" : "string"))
          .toBe("openai-responses");
        expect(reasoningOptionsFor(harness, selection).map((option) => option.value))
          .toEqual(["low", "medium", "high", "xhigh", "max"]);
        expect(selectionHonoursEffort(harness, selection, "none")).toBe(false);
      }
    }
    expect(catalogueModelIdsForHarness("codex")[0]).toBe("gpt-6.1-sol");
  });

  it("offers GPT-6.3 Astra on both OpenAI billing modes with long-prompt pricing, after the default", () => {
    for (const billingMode of ["sub", "key"] as const) {
      const selection = { serviceId: "openai", billingMode, modelId: "gpt-6.3-astra" };
      expect(getModel(selection)).toMatchObject({
        label: "GPT-6.3 Astra", canonicalModelKey: "gpt-6.3-astra", family: "gpt",
        price: {
          input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10,
          longPrompt: { aboveTokens: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 },
        },
        styles: ["openai-responses"], contextWindow: { default: 1_050_000 },
      });
      expect(visionSupportFor(selection)).toBe("yes");
      for (const harness of ["codex", "opencode", "opencode2"] as const) {
        expect(catalogueEntriesForHarness(harness).some((entry) => sameSelection(entry.selection, selection))).toBe(true);
        expect(reasoningOptionsFor(harness, selection).map((option) => option.value))
          .toEqual(["low", "medium", "high", "xhigh", "max"]);
        expect(selectionHonoursEffort(harness, selection, "none")).toBe(false);
      }
    }
    expect(catalogueModelIdsForHarness("codex").slice(0, 2)).toEqual(["gpt-6.1-sol", "gpt-6.3-astra"]);
  });

  it("reaches services the harness shares a style with, and no others", () => {
    expect(catalogueModelIdsForHarness("claude")).toContain("deepseek-flash");
    expect(catalogueModelIdsForHarness("codex")).toContain("deepseek-flash");
    expect(catalogueModelIdsForHarness("codex")).toContain("openai/gpt-6-sol");
    expect(catalogueModelIdsForHarness("claude")).toContain("anthropic/claude-opus-5");
    expect(catalogueModelIdsForHarness("codex")).toContain("deepseek/deepseek-v4-flash");
    expect(catalogueModelIdsForHarness("codex")).not.toContain("anthropic/claude-opus-5");
    expect(catalogueModelIdsForHarness("codex")).not.toContain("z-ai/glm-5.2");
  });
});

describe("eligibility (req 8)", () => {
  const deepseekKey = { serviceId: "deepseek", billingMode: "key" as const, via: "string" as const };
  const anthropicAccount = {
    serviceId: "anthropic",
    billingMode: "sub" as const,
    via: "account" as const,
  };

  it("offers nothing at all when no credential is configured", () => {
    expect(eligibleEntriesForHarness("claude", [])).toEqual([]);
    expect(eligibleEntriesForHarness("codex", [])).toEqual([]);
  });

  it("req 2: a DeepSeek key alone makes Claude Code runnable, with no Anthropic row", () => {
    const entries = eligibleEntriesForHarness("claude", [deepseekKey]);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((e) => e.selection.serviceId === "deepseek")).toBe(true);
    expect(
      isSelectionEligible(
        "claude",
        { serviceId: "anthropic", billingMode: "sub", modelId: "claude-opus-5" },
        [deepseekKey],
      ),
    ).toBe(false);
  });

  it("correlates the CONFIGURED route's shape with what the harness can carry", () => {
    expect(harnessCanCarry("claude", anthropicAccount)).toBe(true);
    expect(
      harnessCanCarry("claude", { serviceId: "deepseek", billingMode: "key", via: "account" }),
    ).toBe(false);
  });
});

describe("support before a credential exists (the add-service table)", () => {
  it("answers per service what the join and the credential shapes allow", () => {
    expect(harnessServiceSupport("claude", "zai")).not.toBe("none");
    expect(harnessServiceSupport("codex", "zai")).toBe("none");
    expect(harnessServiceSupport("claude", "openrouter")).not.toBe("none");
    expect(harnessServiceSupport("codex", "openrouter")).not.toBe("none");
    expect(harnessServiceSupport("codex", "openai")).not.toBe("none");
    expect(harnessServiceSupport("claude", "openai")).toBe("none");
    expect(harnessServiceSupport("claude", "deepseek")).not.toBe("none");
    expect(harnessServiceSupport("codex", "deepseek")).not.toBe("none");
  });

  it("is the SAME answer eligibility gives once that credential is added", () => {
    for (const service of allServices()) {
      for (const mode of service.modes) {
        for (const harness of allHarnesses()) {
          const credentials = mode.credentials.map((c) => ({
            serviceId: service.id,
            billingMode: mode.kind,
            via: c.via,
          }));
          expect(harnessSupportsMode(harness.id, service.id, mode.kind)).toBe(
            eligibleEntriesForHarness(harness.id, credentials).length > 0,
          );
        }
      }
    }
  });

  it("is not hiding a per-shape difference behind one mode cell", () => {
    // docs/340: OpenCode 2 reaches a Claude subscription through the login, never a pasted
    // token, which Anthropic restricts to Claude Code.
    const splitByDesign = new Set(["anthropic/sub/opencode2"]);
    for (const service of allServices()) {
      for (const harness of allHarnesses()) {
        for (const mode of service.modes) {
          if (splitByDesign.has(`${service.id}/${mode.kind}/${harness.id}`)) continue;
          const answers = new Set<boolean>();
          for (const credential of mode.credentials) {
            answers.add(
              eligibleEntriesForHarness(harness.id, [
                { serviceId: service.id, billingMode: mode.kind, via: credential.via },
              ]).length > 0,
            );
          }
          expect({ service: service.id, harness: harness.id, mode: mode.kind, answers: answers.size }).toEqual({
            service: service.id,
            harness: harness.id,
            mode: mode.kind,
            answers: 1,
          });
        }
      }
    }
  });

  it("the tri-state service cell matches the per-mode truth, and disagreement is real (docs/268)", () => {
    for (const service of allServices()) {
      for (const harness of allHarnesses()) {
        const answers = service.modes.map((mode) =>
          harnessSupportsMode(harness.id, service.id, mode.kind),
        );
        const expected = answers.every(Boolean) ? "all" : answers.some(Boolean) ? "some" : "none";
        expect({ service: service.id, harness: harness.id, support: harnessServiceSupport(harness.id, service.id) })
          .toEqual({ service: service.id, harness: harness.id, support: expected });
      }
    }
    expect(harnessServiceSupport("opencode", "anthropic")).toBe("some");
    expect(harnessServiceSupport("opencode", "openai")).toBe("all");
    expect(harnessSupportsMode("opencode", "anthropic", "sub")).toBe(false);
    expect(harnessSupportsMode("opencode2", "anthropic", "sub")).toBe(true);
    expect(harnessSupportsMode("opencode", "anthropic", "key")).toBe(true);
    expect(harnessSupportsMode("opencode", "zai", "sub")).toBe(false);
    expect(harnessSupportsMode("opencode", "zai", "key")).toBe(true);
    expect(harnessServiceSupport("opencode", "zai")).toBe("some");
    expect(harnessServiceSupport("claude", "anthropic")).toBe("all");
  });

  it("a harness that cannot override its endpoint joins only its own vendor", () => {
    // No current harness declares "none"; adding one must not expose foreign endpoints.
    for (const harness of allHarnesses()) {
      if (harness.spawn.endpoint.kind !== "none") continue;
      for (const entry of catalogueEntriesForHarness(harness.id)) {
        expect(entry.selection.serviceId).toBe(harness.nativeService);
      }
    }
  });

  it("never overrides a credential destination for a harness that has no default one", () => {
    for (const service of allServices()) {
      for (const mode of service.modes) {
        for (const credential of mode.credentials) {
          if (credential.via !== "string") continue;
          for (const harnessId of Object.keys(credential.targetOverride ?? {})) {
            expect(harnessCredentialTarget(harnessId as HarnessId, "string")).toBeDefined();
          }
        }
      }
    }
  });

  it("says no about a service or mode the catalogue does not have", () => {
    expect(harnessServiceSupport("claude", "not-a-service")).toBe("none");
    expect(harnessSupportsMode("claude", "deepseek", "sub")).toBe(false);
  });
});

describe("spawn shaping", () => {
  it("materializes DeepSeek's key into Claude Code's own variable, at DeepSeek's endpoint", () => {
    const shaping = resolveSpawnShaping("claude", {
      serviceId: "deepseek",
      billingMode: "key",
      modelId: "deepseek-flash",
    });
    expect(shaping?.style).toBe("anthropic-messages");
    expect(shaping?.endpoint.url).toBe("https://api.deepseek.com/anthropic");
    expect(shaping?.credential).toEqual({
      sourceEnv: "DEEPSEEK_API_KEY",
      target: { kind: "env", name: "ANTHROPIC_API_KEY" },
    });
  });

  it("materializes DeepSeek's key into Codex's own variable, at its Responses endpoint", () => {
    const shaping = resolveSpawnShaping("codex", {
      serviceId: "deepseek",
      billingMode: "key",
      modelId: "deepseek-flash",
    });
    expect(shaping?.style).toBe("openai-responses");
    expect(shaping?.endpoint.url).toBe("https://api.deepseek.com/v1");
    expect(shaping?.credential).toEqual({
      sourceEnv: "DEEPSEEK_API_KEY",
      target: { kind: "env", name: "OPENAI_API_KEY" },
    });
  });

  it("points Codex at OpenRouter's Responses base, which is NOT its Anthropic one", () => {
    const codex = resolveSpawnShaping("codex", {
      serviceId: "openrouter",
      billingMode: "key",
      modelId: "deepseek/deepseek-v4-flash",
    });
    expect(codex?.style).toBe("openai-responses");
    expect(codex?.endpoint.url).toBe("https://openrouter.ai/api/v1");
    expect(codex?.credential).toEqual({
      sourceEnv: "OPENROUTER_API_KEY",
      target: { kind: "env", name: "OPENAI_API_KEY" },
    });

    const claude = resolveSpawnShaping("claude", {
      serviceId: "openrouter",
      billingMode: "key",
      modelId: "deepseek/deepseek-v4-flash",
    });
    expect(claude?.style).toBe("anthropic-messages");
    expect(claude?.endpoint.url).toBe("https://openrouter.ai/api");
  });

  it("honours a mode's targetOverride — GLM's plan is a bearer token, not an x-api-key", () => {
    const shaping = resolveSpawnShaping("claude", {
      serviceId: "zai",
      billingMode: "sub",
      modelId: "glm-5.2[1m]",
    });
    expect(shaping?.credential).toEqual({
      sourceEnv: "ZAI_CODING_PLAN_KEY",
      target: { kind: "env", name: "ANTHROPIC_AUTH_TOKEN" },
    });
  });

  it("keeps Anthropic's subscription token a bearer token, not an x-api-key (planning#354)", () => {
    const shaping = resolveSpawnShaping("claude", {
      serviceId: "anthropic",
      billingMode: "sub",
      modelId: "claude-opus-5",
    });
    expect(shaping?.credential).toEqual({
      sourceEnv: "ANTHROPIC_AUTH_TOKEN",
      target: { kind: "env", name: "ANTHROPIC_AUTH_TOKEN" },
    });
    expect(spawnCredentialTarget("claude", "anthropic", "sub")).toEqual({
      kind: "env",
      name: "ANTHROPIC_AUTH_TOKEN",
    });
  });

  it("has nothing to shape for a selection the harness shares no style with", () => {
    expect(
      resolveSpawnShaping("codex", {
        serviceId: "openrouter",
        billingMode: "key",
        modelId: "anthropic/claude-opus-5",
      }),
    ).toBeUndefined();
  });

  it("keeps the first-frame context windows the old table reported", () => {
    const windows = catalogueContextWindows();
    expect(windows["claude-opus-5"]).toBe(1_000_000);
    expect(windows["claude-sonnet-5"]).toBe(1_000_000);
    expect(windows["claude-fable-5"]).toBe(1_000_000);
    expect(windows["claude-fable-5-1"]).toBe(1_000_000);
    expect(windows.haiku).toBe(200_000);
    expect(windows["gpt-6-astra"]).toBe(272_000);
    expect(modelContextWindows()["gpt-5.6-sol"]).toBe(272_000);
    expect(modelContextWindows()["gpt-5.2"]).toBe(272_000);
  });

  it("keeps EVERY display label the client's hand-kept record reported", () => {
    const labels = catalogueModelLabels();
    const PRE_CATALOGUE_LABELS: Record<string, string> = {
      "claude-opus-5": "Opus 5",
      "claude-sonnet-5": "Sonnet 5",
      "haiku": "Haiku 4.5",
      "claude-fable-5": "Fable 5",
      "gpt-5.6-sol": "GPT-5.6 Sol",
      "gpt-5.6-terra": "GPT-5.6 Terra",
      "gpt-5.6-luna": "GPT-5.6 Luna",
      "gpt-5.3-codex-spark": "GPT-5.3 Codex Spark",
      "gpt-5.5": "GPT-5.5",
      "gpt-5.4": "GPT-5.4",
      "gpt-5.4-mini": "GPT-5.4 Mini",
      "gpt-5.3-codex": "GPT-5.3 Codex",
      "gpt-5.2": "GPT-5.2",
    };
    // Rows removed from the picker keep their label only in the client's legacy record.
    const LEFT_THE_CATALOGUE = new Set([
      "gpt-5.3-codex-spark", "gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex", "gpt-5.2",
      "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
    ]);
    for (const [id, label] of Object.entries(PRE_CATALOGUE_LABELS)) {
      if (!LEFT_THE_CATALOGUE.has(id)) expect(labels[id], id).toBe(label);
      expect(formatModelName(id), id).toBe(label);
    }
  });

  it("keeps the labels for ids the catalogue has no row for", () => {
    expect(formatModelName("sonnet")).toBe("Sonnet 5");
    expect(formatModelName("claude-opus-4-8")).toBe("Opus 4.8");
    expect(formatModelName("gpt-5.6")).toBe("GPT-5.6 Sol");
  });
});

describe("the launch catalogue is a requirement, not a capability (req 15)", () => {
  it("ships every service req 15 names", () => {
    const ids = SERVICES.map((s) => s.id);
    expect(ids).toContain("anthropic");
    expect(ids).toContain("openai");
    expect(ids).toContain("deepseek");
    expect(ids).toContain("openrouter");
    expect(ids).toContain("vercel");
    expect(ids).toContain("zai");
  });

  it("gives GLM both billing modes, so the mechanism ships exercised on a custom service", () => {
    const zai = CATALOGUE.find((s) => s.id === "zai");
    expect(zai?.modes.map((m) => m.kind).sort()).toEqual(["key", "sub"]);
  });

  it("carries Anthropic and OpenAI as ordinary rows with both modes", () => {
    for (const id of ["anthropic", "openai"]) {
      const service = CATALOGUE.find((s) => s.id === id);
      expect(service?.modes.map((m) => m.kind).sort(), id).toEqual(["key", "sub"]);
    }
  });

  it("carries OpenCode's two products as two modes of one service (docs/272)", () => {
    const opencode = CATALOGUE.find((s) => s.id === "opencode");
    expect(opencode?.name).toBe("OpenCode");
    expect(opencode?.modes.map((m) => m.kind).sort()).toEqual(["key", "sub"]);
    expect(resolveEndpoint("opencode", { serviceId: "opencode", billingMode: "key", modelId: "claude-opus-5" }))
      .toBe("https://opencode.ai/zen");
    expect(resolveEndpoint("opencode", { serviceId: "opencode", billingMode: "key", modelId: "glm-5.2" }))
      .toBe("https://opencode.ai/zen/v1");
    expect(resolveEndpoint("opencode", { serviceId: "opencode", billingMode: "sub", modelId: "glm-5.3" }))
      .toBe("https://opencode.ai/zen/go/v1");
    expect(resolveEndpoint("codex", { serviceId: "opencode", billingMode: "key", modelId: "gpt-6.1-sol" }))
      .toBe("https://opencode.ai/zen/v1");
    expect(resolveEndpoint("codex", { serviceId: "opencode", billingMode: "sub", modelId: "gpt-6-luna" }))
      .toBe("https://opencode.ai/zen/go/v1");
  });

  it("serves Codex only the models each OpenCode product actually has (docs/272 §7)", () => {
    const idsFor = (billingMode: "key" | "sub") =>
      catalogueEntriesForHarness("codex")
        .filter((e) => e.service.id === "opencode" && e.mode.kind === billingMode)
        .map((e) => e.model.id);
    expect(idsFor("key").sort()).toEqual(["gpt-6-astra", "gpt-6-luna", "gpt-6-sol", "gpt-6.1-sol", "grok-4.6"]);
    expect(idsFor("sub")).toEqual(["gpt-6-luna"]);
    for (const entry of catalogueEntriesForHarness("codex").filter((e) => e.service.id === "opencode")) {
      expect(entry.model.styles, entry.model.id).toEqual(["openai-responses"]);
    }
  });

  it("prices OpenCode's models as OpenCode, not as the vendors that make them", () => {
    const zen = (modelId: string) => getModel({ serviceId: "opencode", billingMode: "key", modelId });
    const go = (modelId: string) => getModel({ serviceId: "opencode", billingMode: "sub", modelId });
    expect(zen("grok-4.6")!.price.cacheWrite).toBeLessThan(
      getModel({ serviceId: "xai", billingMode: "key", modelId: "grok-4.6" })!.price.cacheWrite,
    );
    // On Go: Zen lists no V4.1 row, so the vendor comparison is stated there.
    expect(go("deepseek-flash")!.price.input).not.toBe(
      getModel({ serviceId: "deepseek", billingMode: "key", modelId: "deepseek-flash" })!.price.input,
    );
    expect(go("deepseek-v4-flash")!.price.input).not.toBe(zen("deepseek-v4-flash")!.price.input);
    // OpenCode's Zen and Go pages publish the same GPT-6 Luna rate (docs/272 §7).
    expect(go("gpt-6-luna")!.price.input).toBe(zen("gpt-6-luna")!.price.input);
  });

  it("names OpenCode's own inference as its harness's native service (docs/272)", () => {
    expect(HARNESSES.find((h) => h.id === "opencode")?.nativeService).toBe("opencode");
    expect(loginIntegrationForService("opencode")).toBeUndefined();
    expect(HARNESSES.find((h) => h.id === "opencode2")?.nativeService).toBe("opencode");
    // Both OpenCode harnesses are native to it; list order puts OpenCode 2 first (docs/269 req 5).
    expect(harnessForNativeService("opencode")).toBe("opencode2");
  });

  it("offers OpenCode's inference to the harnesses whose pair was measured, and to no others", () => {
    const zenKey = { serviceId: "opencode", billingMode: "key" as const, via: "string" as const };
    const goKey = { serviceId: "opencode", billingMode: "sub" as const, via: "string" as const };
    // OpenCode 2 carries the same API keys as OpenCode 1 (docs/269 req 4).
    for (const harness of ["opencode2", "opencode", "codex"] as const) {
      expect(eligibleEntriesForHarness(harness, [zenKey]).length, harness).toBeGreaterThan(0);
      expect(eligibleEntriesForHarness(harness, [goKey]).length, harness).toBeGreaterThan(0);
      expect(harnessServiceSupport(harness, "opencode"), harness).not.toBe("none");
    }
    expect(eligibleEntriesForHarness("claude", [zenKey, goKey])).toEqual([]);
    expect(harnessServiceSupport("claude", "opencode")).toBe("none");
    expect(
      catalogueEntriesForHarness("claude").some((e) => e.service.id === "opencode"),
    ).toBe(true);
  });

  it("lets a gateway offer a vendor's models to someone with no account there", () => {
    const viaGateway = catalogueEntriesForHarness("claude").filter(
      (e) => e.service.id === "openrouter",
    );
    expect(viaGateway.map((e) => e.model.id)).toContain("anthropic/claude-opus-5");
  });
});

describe("the Gemini vendor row, now that a harness speaks it (docs/301-antigravity-harness req 7)", () => {
  const google = () => getService("google");
  const GEMINI_KEY = { serviceId: "google", billingMode: "key" as const, via: "string" as const };
  const GEMINI_ACCOUNT = { serviceId: "google", billingMode: "sub" as const, via: "account" as const };

  it("offers the free Antigravity account above the metered key", () => {
    expect(google()?.modes.map((m) => m.kind)).toEqual(["sub", "key"]);
    expect(storageEnvFor("google", "key")).toBe("GEMINI_API_KEY");
    expect(credentialModeForStorageEnv("GEMINI_API_KEY")).toEqual({ serviceId: "google", billingMode: "key" });
  });

  it("declares every model under the Gemini style alone, with an endpoint for it", () => {
    for (const billingMode of ["sub", "key"] as const) {
      const mode = getMode("google", billingMode);
      expect(mode?.endpoints["gemini-generate-content"], billingMode)
        .toBe("https://generativelanguage.googleapis.com");
      expect(mode?.models.length, billingMode).toBeGreaterThan(0);
      for (const model of mode?.models ?? []) {
        expect(model.styles, model.id).toEqual(["gemini-generate-content"]);
        expect(model.family, model.id).toBe("gemini");
      }
    }
  });

  it("joins Antigravity, and only Antigravity", () => {
    for (const harness of allHarnesses()) {
      const joins = harness.id === "antigravity";
      expect(harnessServiceSupport(harness.id, "google") !== "none", harness.id).toBe(joins);
      expect(eligibleEntriesForHarness(harness.id, [GEMINI_KEY]).length > 0, harness.id).toBe(joins);
      expect(
        catalogueEntriesForHarness(harness.id).some((e) => e.service.id === "google"),
        harness.id,
      ).toBe(joins);
      for (const model of getMode("google", "key")?.models ?? []) {
        expect(
          resolveSpawnShaping(harness.id, { serviceId: "google", billingMode: "key", modelId: model.id }) !== undefined,
          `${harness.id}/${model.id}`,
        ).toBe(joins);
      }
    }
  });

  it("carries only the Antigravity account as a sub-mode carrier", () => {
    expect(eligibleEntriesForHarness("antigravity", [GEMINI_ACCOUNT]).length).toBeGreaterThan(0);
    for (const harness of allHarnesses()) {
      if (harness.id === "antigravity") continue;
      expect(eligibleEntriesForHarness(harness.id, [GEMINI_ACCOUNT]), harness.id).toEqual([]);
    }
  });

  it("offers exactly the efforts the CLI accepts for each model", () => {
    const efforts = (billingMode: "sub" | "key") => Object.fromEntries(
      (getMode("google", billingMode)?.models ?? []).map((m) => [
        m.id,
        reasoningOptionsFor("antigravity", { serviceId: "google", billingMode, modelId: m.id }).map((o) => o.value),
      ]),
    );
    const base = ["low", "medium", "high"];
    const gemini4 = {
      "gemini-4-neon": [...base, "xhigh"],
      "gemini-4-hydrogen": [...base, "xhigh"],
      "gemini-4-carbon": base,
    };
    expect(efforts("sub")).toEqual({ ...gemini4, "gemini-helium": [...base, "xhigh"] });
    expect(efforts("key")).toEqual({
      ...gemini4,
      "gemini-3.8-flash": base,
      "gemini-3.1-pro-preview": ["low", "high"],
    });
  });

  it("moves an account pin on a removed model to the one every plan includes", () => {
    for (const modelId of ["gemini-3.8-flash", "gemini-3.1-pro-preview"]) {
      expect(getMode("google", "sub")?.retired.find((r) => r.id === modelId)?.successors)
        .toEqual({ "gemini-generate-content": "gemini-4-hydrogen" });
    }
    expect(getMode("google", "sub")?.models[0]?.id).toBe("gemini-4-hydrogen");
  });

  it("keeps the key's default on a model an older CLI still runs", () => {
    expect(getMode("google", "key")?.models[0]?.id).toBe("gemini-3.8-flash");
  });

  it("carries Google's published input limit, not the gateway rows' rounded one", () => {
    for (const billingMode of ["sub", "key"] as const) {
      for (const model of getMode("google", billingMode)?.models ?? []) {
        const accountCap = billingMode === "sub" && ["gemini-4-neon", "gemini-helium"].includes(model.id);
        expect(model.contextWindow.default, model.id).toBe(accountCap ? 512_000 : 1_048_576);
      }
    }
  });
});

describe("narrowing an untrusted agent id (docs/266 step 5)", () => {
  it("accepts every harness the catalogue declares, so a new one is never dropped", () => {
    for (const harness of allHarnesses()) {
      expect(knownAgentId(harness.id), harness.id).toBe(harness.id);
    }
  });

  it("rejects anything else, including the empty string", () => {
    expect(knownAgentId("cursor")).toBeUndefined();
    expect(knownAgentId("")).toBeUndefined();
    expect(knownAgentId(undefined)).toBeUndefined();
  });
});

describe("resolving a bare model id", () => {
  it("takes the first service and mode declaring it", () => {
    expect(resolveModelSelection("claude-opus-5")).toEqual({
      serviceId: "anthropic",
      billingMode: "sub",
      modelId: "claude-opus-5",
    });
  });

  it("honours a preferred service without being constrained by it", () => {
    expect(resolveModelSelection("deepseek-flash", "deepseek")?.serviceId).toBe("deepseek");
    expect(resolveModelSelection("deepseek-flash", "opencode")?.serviceId).toBe("opencode");
    expect(resolveModelSelection("claude-opus-5", "openrouter")?.serviceId).toBe("anthropic");
  });

  it("returns undefined for an id the catalogue does not carry", () => {
    expect(resolveModelSelection("claude-sonnet-4-20250514")).toBeUndefined();
    expect(resolveModelSelection(undefined)).toBeUndefined();
    expect(resolveModelSelection("")).toBeUndefined();
  });

  it("reports every mode offering an id, so a migration can prefer one", () => {
    expect(modesOfferingModel("claude-fable-5-1")).toEqual([
      { serviceId: "anthropic", billingMode: "sub" },
      { serviceId: "anthropic", billingMode: "key" },
    ]);
    expect(resolveModelSelection("claude-fable-5-1")?.serviceId).toBe("anthropic");
    expect(modesOfferingModel("claude-fable-5")).toEqual([
      { serviceId: "opencode", billingMode: "key" },
    ]);
    expect(resolveModelSelection("claude-fable-5")?.serviceId).toBe("opencode");
    expect(modesOfferingModel("nope")).toEqual([]);
  });
});

describe("selection identity", () => {
  const sub: ModelSelection = { serviceId: "anthropic", billingMode: "sub", modelId: "claude-opus-5" };
  const key: ModelSelection = { serviceId: "anthropic", billingMode: "key", modelId: "claude-opus-5" };
  const other: ModelSelection = { serviceId: "anthropic", billingMode: "sub", modelId: "haiku" };

  it("distinguishes the same model id across billing modes", () => {
    expect(sameSelection(sub, key)).toBe(false);
    expect(sameCredentialOwner(sub, key)).toBe(false);
  });

  it("treats a plain model change within one mode as the same credential owner", () => {
    expect(sameSelection(sub, other)).toBe(false);
    expect(sameCredentialOwner(sub, other)).toBe(true);
  });

  it("resolves to a real row, and reports one that does not exist", () => {
    expect(selectionExists(sub)).toBe(true);
    expect(getModel(sub)?.label).toBe("Opus 5");
    expect(selectionExists({ ...sub, modelId: "nope" })).toBe(false);
    expect(getMode("nope", "key")).toBeUndefined();
  });

  it("reports a context window for a selection, honouring the harness", () => {
    expect(contextWindowFor(sub)).toBe(1_000_000);
    expect(contextWindowFor({ ...sub, modelId: "nope" })).toBeUndefined();
  });
});

describe("the scalar wire form", () => {
  it("round-trips every shipped row, including ids with slashes and brackets", () => {
    for (const { service, mode, model } of everyRow()) {
      const selection: ModelSelection = {
        serviceId: service.id,
        billingMode: mode.kind,
        modelId: model.id,
      };
      expect(parseSelection(serializeSelection(selection))).toEqual(selection);
    }
    expect(serializeSelection({ serviceId: "zai", billingMode: "sub", modelId: "glm-5.2[1m]" }))
      .toBe("zai:sub:glm-5.2[1m]");
    expect(parseSelection("openrouter:key:anthropic/claude-opus-5")).toEqual({
      serviceId: "openrouter",
      billingMode: "key",
      modelId: "anthropic/claude-opus-5",
    });
  });

  it("rejects a bare model id, so callers can tell legacy from well-formed", () => {
    expect(parseSelection("claude-opus-5")).toBeUndefined();
    expect(parseSelection("anthropic:claude-opus-5")).toBeUndefined();
    expect(parseSelection("anthropic:nonsense:claude-opus-5")).toBeUndefined();
    expect(parseSelection("anthropic:sub:")).toBeUndefined();
    expect(parseSelection("")).toBeUndefined();
    expect(parseSelection(undefined)).toBeUndefined();
  });

  it("keeps a model id containing a colon intact", () => {
    expect(parseSelection("svc:key:vendor:model:v2")).toEqual({
      serviceId: "svc",
      billingMode: "key",
      modelId: "vendor:model:v2",
    });
  });
});

describe("credentials", () => {
  it("never reuses one storageEnv name across two modes", () => {
    const seen = new Map<string, string>();
    for (const service of allServices()) {
      for (const mode of service.modes) {
        for (const credential of mode.credentials) {
          if (credential.via !== "string") continue;
          const owner = `${service.id}:${mode.kind}`;
          const previous = seen.get(credential.storageEnv);
          expect(previous, `${credential.storageEnv} claimed by ${previous} and ${owner}`)
            .toBeUndefined();
          seen.set(credential.storageEnv, owner);
        }
      }
    }
  });

  it("resolves a storageEnv name back to its owning mode", () => {
    for (const envName of credentialStorageEnvNames()) {
      const owner = credentialModeForStorageEnv(envName);
      expect(owner, envName).toBeDefined();
      expect(storageEnvFor(owner!.serviceId, owner!.billingMode)).toBe(envName);
    }
    expect(credentialModeForStorageEnv("NOT_A_CATALOGUE_KEY")).toBeUndefined();
  });

  it("never delivers a Bearer-semantics credential as an x-api-key (planning#354)", () => {
    let checked = 0;
    for (const service of allServices()) {
      for (const mode of service.modes) {
        for (const credential of mode.credentials) {
          if (credential.via !== "string" || credential.storageEnv !== "ANTHROPIC_AUTH_TOKEN") continue;
          const where = `${service.id}:${mode.kind}`;
          for (const harness of allHarnesses()) {
            if (!harnessCanCarry(harness.id, { serviceId: service.id, billingMode: mode.kind, via: "string" })) continue;
            checked += 1;
            expect(
              spawnCredentialTarget(harness.id, service.id, mode.kind),
              `${where} → ${harness.id}`,
            ).not.toEqual({ kind: "env", name: "ANTHROPIC_API_KEY" });
          }
        }
      }
    }
    expect(checked, "the loop must bind at least one carrying harness").toBeGreaterThan(0);
  });

  it("declares at least one credential shape for every mode", () => {
    for (const service of allServices()) {
      for (const mode of service.modes) {
        expect(mode.credentials.length, `${service.id}:${mode.kind}`).toBeGreaterThan(0);
      }
    }
  });

  it("gives every harness somewhere to put a credential", () => {
    for (const harness of allHarnesses()) {
      const { string: stringTarget, account: accountTarget } = harness.spawn.credential;
      expect(stringTarget ?? accountTarget, harness.id).toBeDefined();
    }
  });

  describe("login integrations", () => {
    it("round-trips every login flow through its service", () => {
      for (const loginId of allLoginIntegrations()) {
        const serviceId = serviceForLoginIntegration(loginId);
        expect(serviceId, loginId).toBeDefined();
        expect(loginIntegrationForService(serviceId!)).toBe(loginId);
      }
    });

    it("has no login flow for a service authenticated only by a supplied string", () => {
      expect(loginIntegrationForService("deepseek")).toBeUndefined();
      expect(loginIntegrationForService("openrouter")).toBeUndefined();
    });

    it("names the harness whose home directory each login writes into", () => {
      expect(credentialHarnessForLogin("anthropic-oauth")).toBe("claude");
      expect(credentialHarnessForLogin("openai-chatgpt")).toBe("codex");
      expect(credentialHarnessForLogin("xai-oauth")).toBe("grok");
    });

    it("fans a completed sign-in out to every harness that can use the credential", () => {
      expect(harnessesForLoginIntegration("anthropic-oauth")).toEqual(["claude", "opencode2"]);
      expect(harnessesForLoginIntegration("openai-chatgpt")).toEqual(["codex", "opencode2", "opencode"]);
      expect(harnessesForLoginIntegration("xai-oauth")).toEqual(["grok"]);
    });

    it("restricts an account credential to the harnesses that can present it", () => {
      const chatgpt = getService("openai")?.modes
        .find((m) => m.kind === "sub")
        ?.credentials.find((c) => c.via === "account");
      expect(chatgpt?.carriers).toEqual(["codex", "opencode2", "opencode"]);
      expect(harnessCanCarry("grok", {
        serviceId: "openai", billingMode: "sub", via: "account",
      })).toBe(false);
      expect(eligibleEntriesForHarness("grok", [{
        serviceId: "openai", billingMode: "sub", via: "account",
      }])).toEqual([]);

      const xaiAccount = getService("xai")?.modes
        .find((m) => m.kind === "sub")
        ?.credentials.find((c) => c.via === "account");
      expect(xaiAccount?.carriers).toEqual(["grok"]);
      expect(harnessCanCarry("codex", {
        serviceId: "xai", billingMode: "sub", via: "account",
      })).toBe(false);
      expect(harnessCanCarry("grok", {
        serviceId: "xai", billingMode: "sub", via: "account",
      })).toBe(true);

      const anthropic = getService("anthropic")?.modes
        .find((m) => m.kind === "sub")
        ?.credentials.find((c) => c.via === "account");
      expect(anthropic?.carriers).toBeUndefined();
    });

    it("an xAI account makes subscription models eligible on Grok only", () => {
      const xaiAccount = { serviceId: "xai", billingMode: "sub" as const, via: "account" as const };
      const xaiKey = { serviceId: "xai", billingMode: "key" as const, via: "string" as const };

      const grokSub = eligibleEntriesForHarness("grok", [xaiAccount]);
      expect(grokSub.map((e) => e.model.id).sort()).toEqual(["grok-4.5", "grok-4.6"]);
      expect(grokSub.every((e) => e.selection.billingMode === "sub")).toBe(true);
      expect(eligibleEntriesForHarness("codex", [xaiAccount])).toEqual([]);

      expect(eligibleEntriesForHarness("grok", [xaiKey]).some((e) => e.model.id === "grok-4.6")).toBe(true);
      expect(eligibleEntriesForHarness("codex", [xaiKey]).some((e) => e.model.id === "grok-4.6")).toBe(true);

      expect(harnessServiceSupport("grok", "xai")).toBe("all");
      expect(harnessServiceSupport("codex", "xai")).toBe("some");
      expect(harnessServiceSupport("opencode", "xai")).toBe("some");
      expect(harnessSupportsMode("grok", "xai", "sub")).toBe(true);
      expect(harnessSupportsMode("codex", "xai", "sub")).toBe(false);
    });

    it("keeps every declared login backed by a real auth manager", async () => {
      const { buildAgentRuntime } = await import("../../orchestrator/agents/index.js");
      const { AuthManager } = await import("../../orchestrator/agents/claude/auth-manager.js");
      const { CodexAuthManager } = await import("../../orchestrator/agents/codex/auth-manager.js");
      const { XaiAuthManager } = await import("../../orchestrator/agents/grok/auth-manager.js");
      const { AntigravityAuthManager } = await import("../../orchestrator/agents/antigravity/auth-manager.js");
      const { authManagers } = buildAgentRuntime({
        authManager: new AuthManager(),
        codexAuthManager: new CodexAuthManager(),
        xaiAuthManager: new XaiAuthManager(),
        antigravityAuthManager: new AntigravityAuthManager(),
      });
      for (const loginId of allLoginIntegrations()) {
        expect(authManagers.get(loginId)?.loginId, `no auth manager for ${loginId}`).toBe(loginId);
      }
      expect([...authManagers.keys()].sort()).toEqual(allLoginIntegrations().sort());
    });
  });

  describe("reasoning levels per selection (docs/274 req 14)", () => {
    it("distinguishes an empty list from an absent one", () => {
      const claude = reasoningOptionsFor("claude", {
        serviceId: "anthropic",
        billingMode: "sub",
        modelId: "claude-opus-5",
      });
      expect(claude).toEqual(getHarness("claude")?.capabilities.reasoning?.options);
      expect(claude.length).toBeGreaterThan(0);
    });

    it("falls back to the harness list when no selection is known", () => {
      expect(reasoningOptionsFor("codex", undefined))
        .toEqual(getHarness("codex")?.capabilities.reasoning?.options);
    });

    it("refuses a level the selection does not honour", () => {
      const keyGrok = { serviceId: "xai", billingMode: "key" as const, modelId: "grok-4.6" };
      expect(selectionHonoursEffort("grok", keyGrok, "high")).toBe(false);
      expect(selectionHonoursEffort("claude", {
        serviceId: "anthropic", billingMode: "sub" as const, modelId: "claude-opus-5",
      }, "high")).toBe(true);
    });

    it("keeps every declared per-model level inside its harness vocabulary", () => {
      for (const harness of allHarnesses()) {
        const vocabulary = new Set(harness.capabilities.reasoning?.options.map((o) => o.value) ?? []);
        for (const entry of catalogueEntriesForHarness(harness.id)) {
          if (!harnessSupportsMode(harness.id, entry.service.id, entry.mode.kind)) continue;
          if (!harnessSendsReasoningEffort(harness.id, entry.mode.kind)) {
            expect(reasoningOptionsFor(harness.id, entry.selection),
              `${harness.id}/${entry.model.id} exposes reasoning in a mode that sends no effort`)
              .toEqual([]);
            continue;
          }
          for (const level of entry.model.reasoningEfforts ?? []) {
            expect(
              vocabulary.has(level),
              `${harness.id}/${entry.model.id} names effort "${level}", which the harness does not declare`,
            ).toBe(true);
          }
        }
      }
    });
  });
});

describe("per-model image input (planning#460)", () => {
  it("resolves a verdict through every spelling a row id can take", () => {
    expect(visionSupportFor({ serviceId: "anthropic", billingMode: "sub", modelId: "haiku" })).toBe("yes");
    expect(visionSupportFor({ serviceId: "zai", billingMode: "sub", modelId: "glm-5.2[1m]" })).toBe("no");
    expect(
      visionSupportFor({ serviceId: "openrouter", billingMode: "key", modelId: "deepseek/deepseek-v4-flash" }),
    ).toBe("no");
    expect(visionSupportFor({ serviceId: "deepseek", billingMode: "key", modelId: "deepseek-flash" })).toBe("yes");
  });

  it("answers unverified — never no — for a selection it cannot resolve", () => {
    expect(visionSupportFor(undefined)).toBe("unverified");
    expect(visionSupportFor({ serviceId: "deepseek", billingMode: "key", modelId: "no-such-model" })).toBe(
      "unverified",
    );
    expect(visionSupportFor({ serviceId: "no-such-service", billingMode: "key", modelId: "haiku" })).toBe(
      "unverified",
    );
  });
});


// Which ChatGPT models OpenCode may carry is pinned to OpenCode's own filter
// in opencode-subscription-models.test.ts.
it("reaches a Responses-only model on OpenCode without moving a dual-shape one", () => {
  const astra = getModel({ serviceId: "openai", billingMode: "key", modelId: "gpt-6-astra" })!;
  expect(astra.styles).toEqual(["openai-responses"]);
  expect(resolveStyle("opencode", astra, "string")).toBe("openai-responses");

  // docs/310: widening the credential target must not re-point a model that
  // already resolved to another shape. Measured collateral of doing so was 12
  // gateway combinations plus a cross-vendor retirement successor.
  const dualShape = catalogueEntriesForHarness("opencode").filter(
    e => e.model.styles.includes("openai-responses") && e.model.styles.length > 1,
  );
  expect(dualShape.length).toBeGreaterThan(0);
  for (const entry of dualShape) {
    expect([entry.model.id, resolveStyle("opencode", entry.model, entry.mode.credentials[0]?.via)]).not.toEqual([
      entry.model.id,
      "openai-responses",
    ]);
  }
  expect(harnessCanCarry("opencode", { serviceId: "anthropic", billingMode: "sub", via: "account" })).toBe(false);
  // docs/340: OpenCode 2's account target carries the Claude login without re-pointing a ChatGPT model.
  expect(harnessCanCarry("opencode2", { serviceId: "anthropic", billingMode: "sub", via: "account" })).toBe(true);
  expect(harnessCanCarry("opencode2", { serviceId: "anthropic", billingMode: "sub", via: "string" })).toBe(false);
  for (const model of getMode("openai", "sub")!.models) {
    expect([model.id, resolveStyle("opencode2", model, "account")]).toEqual([model.id, "openai-responses"]);
  }
});

describe("what each harness can do", () => {
  // These flags decide which controls and turn paths ShipIt offers; each one was measured on the CLI.
  it.each([
    ["claude", { images: true, review: true, steering: true, compaction: true, goals: true, modes: ["auto", "plan", "guarded"] }],
    ["codex", { images: true, review: true, steering: true, compaction: true, goals: true, modes: [] }],
    ["opencode", { images: true, review: true, steering: false, compaction: true, goals: false, modes: [] }],
    ["opencode2", { images: true, review: true, steering: true, compaction: true, goals: false, modes: [] }],
    ["grok", { images: false, review: true, steering: false, compaction: true, goals: true, modes: ["auto", "plan", "guarded"] }],
    ["antigravity", { images: false, review: true, steering: false, compaction: false, goals: false, modes: ["auto"] }],
  ] as const)("%s", (id, expected) => {
    const caps: Partial<AgentCapabilities> = getHarness(id)!.capabilities;
    expect({
      images: caps.supportsImages,
      review: caps.supportsReview,
      steering: caps.supportsSteering,
      compaction: caps.supportsCompaction,
      goals: caps.supportsGoals ?? false,
      modes: caps.supportedPermissionModes,
    }).toEqual(expected);
  });
});
