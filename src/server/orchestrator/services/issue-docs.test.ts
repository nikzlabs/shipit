import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TrackerDestination } from "../../shared/declared-tracker.js";
import { findDocsForIssue } from "./issue-docs.js";

const DESTINATIONS: TrackerDestination[] = [
  { id: "github", kind: "github", key: "octocat/hello" },
  { id: "linear:SHI", kind: "linear", name: "roadmap", key: "SHI" },
];

describe("findDocsForIssue", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "issue-docs-"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const writeDoc = (name: string, issue: string) =>
    fs.writeFileSync(path.join(dir, name), `---\nissue: ${issue}\n---\n# Doc\n`);

  it("matches every written form of a Linear issue", async () => {
    writeDoc("bare-key.md", "SHI-304");
    writeDoc("name-and-key.md", "roadmap#SHI-304");
    writeDoc("name-and-number.md", "roadmap#304");
    writeDoc("url.md", "https://linear.app/acme/issue/SHI-304/some-title");
    writeDoc("z-other-number.md", "roadmap#SHI-30");
    writeDoc("z-other-tracker.md", "octocat/hello#304");
    const docs = await findDocsForIssue(dir, "roadmap#SHI-304", DESTINATIONS);
    expect(docs?.map((d) => d.path)).toEqual(["bare-key.md", "name-and-key.md", "name-and-number.md", "url.md"]);
  });

  it("answers undefined, not an empty list, when the files cannot be read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await findDocsForIssue(path.join(dir, "missing"), "octocat/hello#1", DESTINATIONS)).toBeUndefined();
  });
});
