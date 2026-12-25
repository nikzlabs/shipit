import { describe, expect, it } from "vitest";
import { stripAnsi } from "./strip-ansi.js";

describe("stripAnsi", () => {
  it("removes colour and cursor sequences", () => {
    expect(stripAnsi("\x1b[90mgrey\x1b[0m\x1b[2Ktail")).toBe("greytail");
  });

  it("ends an OSC at either terminator", () => {
    expect(stripAnsi("\x1b]0;title\x07rest")).toBe("rest");
    expect(stripAnsi("\x1b]0;title\x1b\\rest")).toBe("rest");
  });

  it("does not rescan from every escape in a run of unterminated ones", () => {
    const started = Date.now();
    stripAnsi("\x1b]".repeat(16 * 1024));

    expect(Date.now() - started).toBeLessThan(250);
  });
});
