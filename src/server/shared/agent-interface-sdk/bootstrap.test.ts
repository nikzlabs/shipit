import { describe, expect, it } from "vitest";
import {
  AGENT_INTERFACE_SDK_MARKER,
  AGENT_INTERFACE_SDK_SCRIPT,
  AGENT_INTERFACE_SDK_SOURCE,
} from "./bootstrap.js";

describe("Agent Interface SDK bootstrap", () => {
  it("carries a stable exactly-once marker", () => {
    expect(AGENT_INTERFACE_SDK_SCRIPT).toContain(AGENT_INTERFACE_SDK_MARKER);
    expect(AGENT_INTERFACE_SDK_SCRIPT.match(new RegExp(AGENT_INTERFACE_SDK_MARKER, "g"))).toHaveLength(1);
  });

  it("uses the immediate parent and never window.top", () => {
    expect(AGENT_INTERFACE_SDK_SOURCE).toContain("window.parent");
    expect(AGENT_INTERFACE_SDK_SOURCE).not.toContain("window.top");
  });
});
