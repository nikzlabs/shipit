import { describe, it, expect } from "vitest";
import { serviceLabel } from "./service-label.js";

describe("serviceLabel (docs/252 req 16)", () => {
  it("names a service from the catalogue, not from a hand-kept table", () => {
    expect(serviceLabel("anthropic")).toBe("Anthropic");
    expect(serviceLabel("zai")).toBe("GLM (Z.ai)");
  });

  it("falls back to the raw id for a service the catalogue no longer carries", () => {
    expect(serviceLabel("some-retired-service")).toBe("some-retired-service");
  });
});
