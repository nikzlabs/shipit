import { describe, it, expect } from "vitest";
import { isPersistPath, sessionFileUrlPath } from "./session-file-path.js";
import { isEditableFilePath } from "./file-preview-type.js";

describe("sessionFileUrlPath", () => {
  it("leaves plain workspace paths as they were", () => {
    expect(sessionFileUrlPath("src/app.ts")).toBe("src/app.ts");
    expect(sessionFileUrlPath("persist/app.ts")).toBe("persist/app.ts");
    expect(sessionFileUrlPath("uploads/a.png")).toBe("uploads/a.png");
  });

  it("encodes characters that end or change a URL path", () => {
    expect(sessionFileUrlPath("docs/issue-#42.md")).toBe("docs/issue-%2342.md");
    expect(sessionFileUrlPath("docs/why?/100%.md")).toBe("docs/why%3F/100%25.md");
  });

  it("keeps the leading slash of a /persist or /uploads path, encoded", () => {
    expect(sessionFileUrlPath("/uploads/a.png")).toBe("%2Fuploads/a.png");
    expect(sessionFileUrlPath("/persist/notes/a b#1.md")).toBe("%2Fpersist/notes/a%20b%231.md");
  });
});

describe("isPersistPath", () => {
  it("matches only paths inside /persist", () => {
    expect(isPersistPath("/persist/a.md")).toBe(true);
    expect(isPersistPath("persist/a.md")).toBe(false);
    expect(isPersistPath("/persistent/a.md")).toBe(false);
  });
});

describe("isEditableFilePath", () => {
  it("does not offer editing for uploads, but does for a workspace folder of that name", () => {
    expect(isEditableFilePath("/uploads/a.md")).toBe(false);
    expect(isEditableFilePath("uploads/a.md")).toBe(true);
  });

  it("does not offer editing for /persist files", () => {
    expect(isEditableFilePath("/persist/a.md")).toBe(false);
    expect(isEditableFilePath("persist/a.md")).toBe(true);
  });
});
