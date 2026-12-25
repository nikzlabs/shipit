import { describe, it, expect } from "vitest";
import { DEEPGRAM_KEYWORDS } from "./vocabulary.js";

describe("coding vocabulary", () => {
  it("splits multi-word terms into single tokens for Deepgram keywords", () => {
    expect(DEEPGRAM_KEYWORDS).toContain("pull");
    expect(DEEPGRAM_KEYWORDS).toContain("request");
    expect(DEEPGRAM_KEYWORDS).toContain("Code");
    expect(DEEPGRAM_KEYWORDS.some((k) => k.includes(" "))).toBe(false);
  });

  it("de-duplicates tokens that appear in more than one term", () => {
    const claudeCount = DEEPGRAM_KEYWORDS.filter((k) => k === "Claude").length;
    expect(claudeCount).toBe(1);
  });
});
