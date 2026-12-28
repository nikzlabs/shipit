import { describe, it, expect } from "vitest";
import { buildReleaseConfirmMessage } from "./release-confirm-message.js";

// docs/214 — a `release-branch` repo publishes by merging, and CI owns the tag, so its message must
// not tell the agent to push one.
describe("buildReleaseConfirmMessage", () => {
  it("does not tell a release-branch repo to push the tag", () => {
    const text = buildReleaseConfirmMessage("0.3.0", "release-branch");
    expect(text).toContain("[Release card → Confirm & publish]");
    expect(text).toContain("0.3.0");
    expect(text).toContain("`shipit release prepare`");
    expect(text).not.toMatch(/push the tag|annotated tag/i);
  });

  it("tells every other mechanism to push the tag", () => {
    const text = buildReleaseConfirmMessage("0.3.0", "tag-triggered");
    expect(text).toContain("[Release card → Confirm & publish]");
    expect(text).toContain("0.3.0");
    expect(text).toMatch(/push the tag/i);
    expect(text).not.toContain("shipit release prepare");
    expect(buildReleaseConfirmMessage("0.3.0", "brokered")).toBe(text);
  });
});
