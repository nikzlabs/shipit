import { describe, it, expect } from "vitest";
import {
  DIRECT_CALL_PATHS,
  SERVICES,
  apiModelIdFor,
  directCallSelections,
  getMode,
  joinEndpoint,
  modeCredentialFor,
} from "./index.js";
import type { ApiStyle, BillingModeDef, ModelDef, ServiceDef } from "./index.js";

const CATALOGUE: readonly ServiceDef[] = SERVICES;

function everyRow(): { service: ServiceDef; mode: BillingModeDef; model: ModelDef }[] {
  return CATALOGUE.flatMap((service) =>
    service.modes.flatMap((mode) => mode.models.map((model) => ({ service, mode, model }))),
  );
}

function declaresDirectCall(serviceId: string, billingMode: "sub" | "key"): boolean {
  const credential = modeCredentialFor(serviceId, billingMode, "string");
  return credential?.via === "string" && credential.directCall !== undefined;
}

describe("nothing already in the catalogue decides the capability", () => {
  // The two rules docs/299's reviews refuted, stated as properties of the
  // shipped rows so a re-derivation from either one goes red here.
  it("the billing mode does not decide it", () => {
    const byMode = (kind: "sub" | "key", permitted: boolean) =>
      CATALOGUE.some((service) =>
        service.modes.some(
          (mode) =>
            mode.kind === kind
            && mode.credentials.some(
              (c) => c.via === "string" && (c.directCall !== undefined) === permitted,
            ),
        ),
      );
    expect(byMode("sub", true)).toBe(true);
    expect(byMode("sub", false)).toBe(true);
  });

  it("a pasted credential does not decide it", () => {
    const stringCredentials = everyRow().flatMap(({ mode }) =>
      mode.credentials.filter((c) => c.via === "string"),
    );
    expect(stringCredentials.some((c) => c.via === "string" && c.directCall !== undefined)).toBe(true);
    expect(stringCredentials.some((c) => c.via === "string" && c.directCall === undefined)).toBe(true);
  });
});

describe("the two settled terms decisions", () => {
  it("Anthropic's API key may be called directly", () => {
    expect(declaresDirectCall("anthropic", "key")).toBe(true);
  });

  it("Anthropic's Claude Code auth token may not", () => {
    expect(declaresDirectCall("anthropic", "sub")).toBe(false);
  });

  it("Z.AI's coding plan may not", () => {
    expect(declaresDirectCall("zai", "sub")).toBe(false);
  });
});

describe("the endpoint join is declared, not guessed", () => {
  it("every callable row uses its own style's endpoint", () => {
    for (const { selection, target } of directCallSelections()) {
      const mode = getMode(selection.serviceId, selection.billingMode);
      expect(target.baseUrl, `${selection.serviceId}/${selection.modelId}`).toBe(mode?.endpoints[target.style]);
    }
  });

  it("a trailing slash on a base does not double the separator", () => {
    expect(joinEndpoint("https://example.test/v1/", "/responses")).toBe(
      "https://example.test/v1/responses",
    );
  });

  it("every style with a client path is one a shipped row can reach", () => {
    const used = new Set(directCallSelections().map((e) => e.target.style));
    for (const style of Object.keys(DIRECT_CALL_PATHS) as ApiStyle[]) {
      expect(used.has(style), style).toBe(true);
    }
  });
});

describe("required request headers", () => {
  it("every callable row carries exactly its credential's declared headers", () => {
    for (const { selection, target } of directCallSelections()) {
      const credential = modeCredentialFor(selection.serviceId, selection.billingMode, "string");
      const declared = credential?.via === "string" ? credential.directCall : undefined;
      const minted = (declared?.perCallIdHeaders ?? []).map((name) => [name, expect.stringMatching(/\S/)]);
      expect(target.headers ?? {}, `${selection.serviceId}/${selection.modelId}`)
        .toEqual({ ...declared?.headers, ...Object.fromEntries(minted) });
    }
  });
});

describe("the API model id", () => {
  it("defaults to the catalogue id", () => {
    for (const { service, mode, model } of everyRow()) {
      if (model.apiId) continue;
      expect(apiModelIdFor({ serviceId: service.id, billingMode: mode.kind, modelId: model.id })).toBe(model.id);
    }
  });

  it("at least one directly callable row is a harness alias needing an API id", () => {
    // The founding case: a row whose id is what a harness takes, not what the
    // API takes. If this ever empties, the field has no user and the resolver's
    // apiId path is untested — look before deleting it.
    expect(directCallSelections().some((e) => e.target.apiModelId !== e.selection.modelId)).toBe(true);
  });
});
