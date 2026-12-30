import { describe, it, expect } from "vitest";
import { parseRepoFileLink, resolveDocumentRelativePath } from "./repo-file-link.js";

describe("parseRepoFileLink", () => {
  it("parses a plain repo-relative path", () => {
    expect(parseRepoFileLink("src/server/foo.ts")).toEqual({ path: "src/server/foo.ts" });
  });

  it("parses a `path:line` reference (the agent's convention)", () => {
    expect(parseRepoFileLink("src/server/foo.ts:123")).toEqual({
      path: "src/server/foo.ts",
      line: 123,
    });
  });

  it("parses `path:line:col`, keeping the line", () => {
    expect(parseRepoFileLink("src/foo.ts:12:5")).toEqual({ path: "src/foo.ts", line: 12 });
  });

  it("parses a GitHub-style #L line fragment", () => {
    expect(parseRepoFileLink("src/foo.ts#L42")).toEqual({ path: "src/foo.ts", line: 42 });
  });

  it("keeps a section fragment, apart from a line number", () => {
    expect(parseRepoFileLink("../b.md#open-questions")).toEqual({ path: "../b.md", fragment: "open-questions" });
    expect(parseRepoFileLink("b.md?plain=1#1-setup")).toEqual({ path: "b.md", fragment: "1-setup" });
    expect(parseRepoFileLink("b.md#")).toEqual({ path: "b.md" });
    expect(parseRepoFileLink("changelog.md#2026")).toEqual({ path: "changelog.md", fragment: "2026" });
    expect(parseRepoFileLink("src/foo.ts#12")).toEqual({ path: "src/foo.ts", line: 12 });
  });

  it("treats a top-level filename with a line suffix as a file, not a URL scheme", () => {
    expect(parseRepoFileLink("README.md:10")).toEqual({ path: "README.md", line: 10 });
  });

  it("strips a leading ./", () => {
    expect(parseRepoFileLink("./docs/plan.md")).toEqual({ path: "docs/plan.md" });
  });

  it("decodes an encoded path, after it reads the line", () => {
    expect(parseRepoFileLink("docs/issue-%2342.md#L7")).toEqual({ path: "docs/issue-#42.md", line: 7 });
    expect(parseRepoFileLink("docs/my%20notes.md:3")).toEqual({ path: "docs/my notes.md", line: 3 });
    expect(parseRepoFileLink("docs/100%.md")).toEqual({ path: "docs/100%.md" });
    expect(parseRepoFileLink("docs/50%off%20sale.md")).toEqual({ path: "docs/50%off sale.md" });
  });

  it("drops a URL query, which is not part of the file name", () => {
    expect(parseRepoFileLink("docs/a.md?plain=1#L7")).toEqual({ path: "docs/a.md", line: 7 });
    expect(parseRepoFileLink("docs/why%3F.md")).toEqual({ path: "docs/why?.md" });
  });

  it("returns null for http(s) URLs", () => {
    expect(parseRepoFileLink("https://example.com/foo")).toBeNull();
    expect(parseRepoFileLink("http://example.com")).toBeNull();
  });

  it("returns null for mailto: and tel: links", () => {
    expect(parseRepoFileLink("mailto:hi@example.com")).toBeNull();
    expect(parseRepoFileLink("tel:+15551234")).toBeNull();
  });

  it("returns null for protocol-relative URLs", () => {
    expect(parseRepoFileLink("//cdn.example.com/x.js")).toBeNull();
  });

  it("returns null for in-page anchors", () => {
    expect(parseRepoFileLink("#section-heading")).toBeNull();
  });

  it("returns null for empty / missing hrefs", () => {
    expect(parseRepoFileLink(undefined)).toBeNull();
    expect(parseRepoFileLink(null)).toBeNull();
    expect(parseRepoFileLink("")).toBeNull();
  });
});

describe("resolveDocumentRelativePath", () => {
  it.each([
    ["b.md", "docs/f/a.md", "docs/f/b.md"],
    ["./b.md", "docs/f/a.md", "docs/f/b.md"],
    ["../g/c.md", "docs/f/a.md", "docs/g/c.md"],
    ["sub/./d.md", "docs/f/a.md", "docs/f/sub/d.md"],
    ["b.md", "README.md", "b.md"],
    ["../../x.md", "docs/f/a.md", "x.md"],
    ["/docs/x.md", "docs/f/a.md", "/docs/x.md"],
    ["b.md", "./docs/f/a.md", "docs/f/b.md"],
    ["b.md", "/workspace/docs/f/a.md", "docs/f/b.md"],
    ["b.md", "/persist/notes/a.md", "/persist/notes/b.md"],
    ["../b.md", "docs/draft/../a.md", "b.md"],
    ["b.md", "../persist/notes/a.md", "/persist/notes/b.md"],
  ])("resolves %s from %s to %s", (link, doc, expected) => {
    expect(resolveDocumentRelativePath(link, doc)).toBe(expected);
  });
});
