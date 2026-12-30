import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  findMarkdownFiles,
  parseChecklistProgress,
} from "./markdown.js";

describe("findMarkdownFiles", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-md-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeDoc(rel: string, content: string): void {
    const file = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  it("returns an empty array for an empty directory", async () => {
    const docs = await findMarkdownFiles(tmpDir);
    expect(docs).toEqual([]);
  });

  it("reads no frontmatter through a symlink that leads outside the scanned directory", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-md-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "secret.md"), "---\ntitle: Do not show\n---\n");
      fs.symlinkSync(path.join(outside, "secret.md"), path.join(tmpDir, "leak.md"));
      fs.writeFileSync(path.join(tmpDir, "real.md"), "---\ntitle: Real title\n---\n");
      fs.symlinkSync(path.join(tmpDir, "real.md"), path.join(tmpDir, "alias.md"));

      const docs = await findMarkdownFiles(tmpDir);
      expect(docs.find((d) => d.path === "leak.md")?.title).toBe("Leak");
      expect(docs.find((d) => d.path === "alias.md")?.title).toBe("Real title");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("lists a FIFO named .md without blocking on it", async () => {
    execFileSync("mkfifo", [path.join(tmpDir, "pipe.md")]);
    const docs = await Promise.race([
      findMarkdownFiles(tmpDir),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("blocked on a FIFO")), 2000)),
    ]);
    expect(docs.map((d) => d.path)).toEqual(["pipe.md"]);
  });

  it("finds .md files in the root directory", async () => {
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# Hello");
    fs.writeFileSync(path.join(tmpDir, "CHANGELOG.md"), "# Changes");
    fs.writeFileSync(path.join(tmpDir, "app.ts"), "console.log()");

    const docs = await findMarkdownFiles(tmpDir);
    expect(docs.map((d) => d.path)).toEqual(["CHANGELOG.md", "README.md"]);
  });

  it("finds .md files in nested directories", async () => {
    writeDoc("docs/setup.md", "# Setup");
    writeDoc("docs/guides/intro.md", "# Intro");

    const docs = await findMarkdownFiles(tmpDir);
    expect(docs.map((d) => d.path)).toEqual(["docs/guides/intro.md", "docs/setup.md"]);
  });

  it("skips node_modules directory", async () => {
    writeDoc("node_modules/some-pkg/README.md", "# pkg");
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# Main");

    const docs = await findMarkdownFiles(tmpDir);
    expect(docs.map((d) => d.path)).toEqual(["README.md"]);
  });

  it("skips a build folder that Cargo marked", async () => {
    writeDoc("target/doc/page.md", "# Built");
    writeDoc("target/.rustc_info.json", "{}");
    writeDoc("src/target/notes.md", "# Source");

    const docs = await findMarkdownFiles(tmpDir);
    expect(docs.map((d) => d.path)).toEqual(["src/target/notes.md"]);
  });

  it("skips .git directory", async () => {
    writeDoc(".git/description.md", "# Git");
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# Main");

    const docs = await findMarkdownFiles(tmpDir);
    expect(docs.map((d) => d.path)).toEqual(["README.md"]);
  });

  it("orders numbered feature dirs newest-first, prose docs last", async () => {
    writeDoc("docs/99-old/plan.md", "# old");
    writeDoc("docs/100-new/plan.md", "# new");
    writeDoc("docs/architecture.md", "# arch");

    const docs = await findMarkdownFiles(tmpDir);
    expect(docs.map((d) => d.path)).toEqual([
      "docs/100-new/plan.md",
      "docs/99-old/plan.md",
      "docs/architecture.md",
    ]);
  });

  it("ignores non-.md files", async () => {
    fs.writeFileSync(path.join(tmpDir, "script.ts"), "");
    fs.writeFileSync(path.join(tmpDir, "styles.css"), "");
    fs.writeFileSync(path.join(tmpDir, "data.json"), "");
    fs.writeFileSync(path.join(tmpDir, "readme.txt"), "");

    const docs = await findMarkdownFiles(tmpDir);
    expect(docs).toEqual([]);
  });

  it("returns DocEntry with issue pointer from frontmatter", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "feature.md"),
      "---\nissue: https://linear.app/example/issue/TRACKER-28/decouple\n---\n# My Feature",
    );

    const docs = await findMarkdownFiles(tmpDir);
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({
      path: "feature.md",
      issues: ["https://linear.app/example/issue/TRACKER-28/decouple"],
      title: "Feature",
    });
  });

  it("returns DocEntry without issue for plain docs", async () => {
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# Hello World");

    const docs = await findMarkdownFiles(tmpDir);
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({
      path: "README.md",
      issues: undefined,
      title: "README",
    });
  });

  it("returns modifiedAt as an ISO string from the file's mtime", async () => {
    const filePath = path.join(tmpDir, "feature.md");
    fs.writeFileSync(filePath, "# Feature");
    const knownMtime = new Date("2026-01-15T12:34:56.000Z");
    fs.utimesSync(filePath, knownMtime, knownMtime);

    const docs = await findMarkdownFiles(tmpDir);
    expect(docs[0].modifiedAt).toBe(knownMtime.toISOString());
  });

  it("uses frontmatter title when present", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "plan.md"),
      "---\ntitle: My Custom Title\n---\n# Plan",
    );

    const docs = await findMarkdownFiles(tmpDir);
    expect(docs[0].title).toBe("My Custom Title");
  });

  it("derives title from filename when no frontmatter title", async () => {
    fs.writeFileSync(path.join(tmpDir, "my-great-doc.md"), "# Content");

    const docs = await findMarkdownFiles(tmpDir);
    expect(docs[0].title).toBe("My Great Doc");
  });

  it("derives title from parent directory for generic filenames like plan.md", async () => {
    writeDoc("docs/042-cool-feature/plan.md", "# Plan");

    const docs = await findMarkdownFiles(tmpDir);
    expect(docs[0].title).toBe("Cool Feature");
  });

  it("strips leading numeric prefix from directory names in title", async () => {
    writeDoc("001-auth/checklist.md", "- [ ] task");

    const docs = await findMarkdownFiles(tmpDir);
    expect(docs[0].title).toBe("Auth");
  });

  describe("description frontmatter", () => {
    it("parses a description from frontmatter", async () => {
      fs.writeFileSync(
        path.join(tmpDir, "plan.md"),
        "---\ndescription: A short summary of the feature.\n---\n# Plan",
      );
      const docs = await findMarkdownFiles(tmpDir);
      expect(docs[0].description).toBe("A short summary of the feature.");
    });

    it("trims surrounding whitespace from the description", async () => {
      fs.writeFileSync(
        path.join(tmpDir, "plan.md"),
        "---\ndescription:   padded summary   \n---\n# Plan",
      );
      const docs = await findMarkdownFiles(tmpDir);
      expect(docs[0].description).toBe("padded summary");
    });

    it("leaves description undefined when absent", async () => {
      fs.writeFileSync(path.join(tmpDir, "plan.md"), "---\ntitle: Plan\n---\n# Plan");
      const docs = await findMarkdownFiles(tmpDir);
      expect(docs[0].description).toBeUndefined();
    });

    it("leaves description undefined when the value is empty", async () => {
      fs.writeFileSync(path.join(tmpDir, "plan.md"), "---\ndescription:   \n---\n# Plan");
      const docs = await findMarkdownFiles(tmpDir);
      expect(docs[0].description).toBeUndefined();
    });

    it("does not take the next field for an empty title or description", async () => {
      writeDoc("docs/001-search/plan.md", "---\ntitle:\ndescription:\nissue: planning#1\n---\n");
      const docs = await findMarkdownFiles(tmpDir);
      expect(docs[0]).toMatchObject({ title: "Search", description: undefined });
    });

    it("shows a quoted title and description without the quotes", async () => {
      writeDoc("plan.md", `---\ntitle: "Status: a \\"new\\" design"\ndescription: 'It''s short'\n---\n`);
      writeDoc("other.md", '---\ntitle: "Fast" search\n---\n');
      const docs = await findMarkdownFiles(tmpDir);
      expect(docs.find((d) => d.path === "plan.md")).toMatchObject({ title: 'Status: a "new" design', description: "It's short" });
      expect(docs.find((d) => d.path === "other.md")?.title).toBe('"Fast" search');
    });

    it("reads description from a checklist.md (full-read path)", async () => {
      writeDoc("docs/001-feature/checklist.md", "---\nissue: octocat/hello-world#9\ndescription: Checklist summary.\n---\n- [ ] one");
      const docs = await findMarkdownFiles(tmpDir);
      expect(docs[0].issues).toEqual(["octocat/hello-world#9"]);
      expect(docs[0].description).toBe("Checklist summary.");
    });
  });

  describe("issue frontmatter", () => {
    it("trims surrounding whitespace from the pointer", async () => {
      fs.writeFileSync(
        path.join(tmpDir, "feature.md"),
        "---\nissue:    octocat/hello-world#7   \n---",
      );
      const docs = await findMarkdownFiles(tmpDir);
      expect(docs[0].issues).toEqual(["octocat/hello-world#7"]);
    });

    it("leaves issue undefined when the value is empty", async () => {
      fs.writeFileSync(path.join(tmpDir, "feature.md"), "---\nissue:   \n---\n# Feature");
      const docs = await findMarkdownFiles(tmpDir);
      expect(docs[0].issues).toBeUndefined();
    });

    it("reads a list of pointers", async () => {
      fs.writeFileSync(path.join(tmpDir, "feature.md"), "---\nissue:\n  - planning#1\n  - planning#2\n---\n# Feature");
      const docs = await findMarkdownFiles(tmpDir);
      expect(docs[0].issues).toEqual(["planning#1", "planning#2"]);
    });

    it("reads the pointer when the frontmatter is longer than 1024 bytes", async () => {
      fs.writeFileSync(
        path.join(tmpDir, "feature.md"),
        `---\nissue: planning#1\ndescription: ${"x".repeat(2000)}\n---\n# Feature`,
      );
      const docs = await findMarkdownFiles(tmpDir);
      expect(docs[0].issues).toEqual(["planning#1"]);
    });

    it("ignores unrecognized frontmatter fields, parsing only the known ones", async () => {
      fs.writeFileSync(
        path.join(tmpDir, "feature.md"),
        "---\nissue: octocat/hello-world#9\nwhatever: high\npath: elsewhere.md\n---\n# Feature",
      );
      const docs = await findMarkdownFiles(tmpDir);
      expect(docs[0]).toMatchObject({ path: "feature.md", issues: ["octocat/hello-world#9"] });
      expect(docs[0]).not.toHaveProperty("whatever");
    });
  });

  describe("checklist progress", () => {
    it("attaches sibling checklist progress to plan.md", async () => {
      writeDoc("docs/001-feature/plan.md", "# Plan");
      writeDoc("docs/001-feature/checklist.md", "- [x] one\n- [x] two\n- [ ] three\n- [ ] four");
      const docs = await findMarkdownFiles(tmpDir);
      const plan = docs.find((d) => d.path === "docs/001-feature/plan.md");
      expect(plan?.checklist).toEqual({ total: 4, done: 2 });
    });

    it("leaves plan.md without checklist when there's no sibling checklist", async () => {
      writeDoc("docs/001-feature/plan.md", "# Plan");
      const docs = await findMarkdownFiles(tmpDir);
      expect(docs[0].checklist).toBeUndefined();
    });

    it("an orphan checklist (no plan sibling) keeps its own checklist field", async () => {
      writeDoc("docs/001-feature/checklist.md", "- [x] done\n- [ ] todo");
      const docs = await findMarkdownFiles(tmpDir);
      expect(docs).toHaveLength(1);
      expect(docs[0].checklist).toEqual({ total: 2, done: 1 });
    });

    it("does not attach across directories", async () => {
      writeDoc("docs/001-a/plan.md", "# Plan");
      writeDoc("docs/002-b/checklist.md", "- [x] one\n- [ ] two");
      const docs = await findMarkdownFiles(tmpDir);
      const plan = docs.find((d) => d.path === "docs/001-a/plan.md");
      expect(plan?.checklist).toBeUndefined();
    });

    it("omits checklist on a checklist file with zero items", async () => {
      writeDoc("docs/001-feature/plan.md", "# Plan");
      writeDoc("docs/001-feature/checklist.md", "# Just headings\nNo checkboxes here.");
      const docs = await findMarkdownFiles(tmpDir);
      for (const doc of docs) {
        expect(doc.checklist).toBeUndefined();
      }
    });
  });
});

describe("parseChecklistProgress", () => {
  it("returns 0/0 when no checkboxes are present", () => {
    expect(parseChecklistProgress("# Just text\nNo boxes.")).toEqual({ total: 0, done: 0 });
  });

  it("counts unchecked and checked items", () => {
    const content = "- [ ] one\n- [x] two\n- [ ] three";
    expect(parseChecklistProgress(content)).toEqual({ total: 3, done: 1 });
  });

  it("treats uppercase X as checked", () => {
    expect(parseChecklistProgress("- [X] yes\n- [ ] no")).toEqual({ total: 2, done: 1 });
  });

  it("counts checkboxes at any indentation level", () => {
    const content = "- [x] top\n  - [ ] nested\n    - [x] deeper";
    expect(parseChecklistProgress(content)).toEqual({ total: 3, done: 2 });
  });

  it("supports asterisk and plus bullets", () => {
    expect(parseChecklistProgress("* [x] a\n+ [ ] b")).toEqual({ total: 2, done: 1 });
  });

  it("ignores non-checkbox bullets", () => {
    const content = "- regular bullet\n- [x] real one\n- [neither]";
    expect(parseChecklistProgress(content)).toEqual({ total: 1, done: 1 });
  });
});
