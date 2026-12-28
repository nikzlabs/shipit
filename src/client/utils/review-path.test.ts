import { describe, expect, it } from "vitest";
import { reviewPath, viewerReviewPath } from "./review-path.js";

describe("reviewPath", () => {
  it.each([
    ["docs/a.md", "docs/a.md"],
    ["./docs/a.md", "docs/a.md"],
    ["/workspace/docs/a.md", "docs/a.md"],
    ["docs/../docs/a.md", "docs/a.md"],
    ["/persist/a.md", "/persist/a.md"],
    ["../persist/a.md", "/persist/a.md"],
    ["/tmp/x/../a.md", "/tmp/a.md"],
    ["/workspace-other/a.md", "/workspace-other/a.md"],
    ["", ""],
  ])("names %s as %s", (input, expected) => {
    expect(reviewPath(input)).toBe(expected);
  });
});

describe("viewerReviewPath", () => {
  it.each([
    ["/docs/a.md", "docs/a.md"],
    ["docs/a.md", "docs/a.md"],
    ["/persist/a.md", "/persist/a.md"],
    ["/uploads/a.md", "/uploads/a.md"],
  ])("names %s as %s", (input, expected) => {
    expect(viewerReviewPath(input)).toBe(expected);
  });
});
