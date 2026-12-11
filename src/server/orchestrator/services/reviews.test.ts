import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import type { ReviewComment, SelectionReviewComment } from "../../shared/types.js";
import { DatabaseManager } from "../../shared/database.js";
import { FileReviewStore } from "../review-store.js";
import {
  reanchorComments,
  locateSelection,
  buildReviewPrompt,
  detectFileReviewType,
  sendReview,
} from "./reviews.js";

function selectionComment(
  partial: {
    id?: string;
    quotedText: string;
    contextBefore?: string;
    contextAfter?: string;
    text: string;
  },
): SelectionReviewComment {
  return {
    id: partial.id ?? "c1",
    kind: "selection",
    quotedText: partial.quotedText,
    contextBefore: partial.contextBefore ?? "",
    contextAfter: partial.contextAfter ?? "",
    text: partial.text,
  };
}

function lineComment(
  partial: { id?: string; line: number; text: string },
): ReviewComment {
  return {
    id: partial.id ?? "c1",
    kind: "line",
    line: partial.line,
    text: partial.text,
  };
}

describe("detectFileReviewType", () => {
  it("detects markdown files by extension", () => {
    expect(detectFileReviewType("docs/foo/plan.md")).toBe("markdown");
    expect(detectFileReviewType("README.MD")).toBe("markdown");
    expect(detectFileReviewType("notes.markdown")).toBe("markdown");
    expect(detectFileReviewType("page.mdx")).toBe("markdown");
  });

  it("treats everything else as code", () => {
    expect(detectFileReviewType("src/foo.ts")).toBe("code");
    expect(detectFileReviewType("Makefile")).toBe("code");
    expect(detectFileReviewType("a/b.json")).toBe("code");
  });
});

describe("locateSelection", () => {
  it("returns the first occurrence when quoted text is unique", () => {
    const content = "alpha beta gamma";
    expect(locateSelection(content, { quotedText: "beta", contextBefore: "", contextAfter: "" })).toBe(6);
  });

  it("disambiguates by contextBefore/contextAfter when quoted text repeats", () => {
    const content = "the cat sat. then the cat ran.";
    const before = locateSelection(content, {
      quotedText: "cat",
      contextBefore: "the ",
      contextAfter: " sat",
    });
    const after = locateSelection(content, {
      quotedText: "cat",
      contextBefore: "the ",
      contextAfter: " ran",
    });
    expect(content.slice(before, before + 3)).toBe("cat");
    expect(content.slice(after, after + 3)).toBe("cat");
    expect(before).not.toBe(after);
  });

  it("returns -1 when quoted text is missing", () => {
    expect(locateSelection("hello world", { quotedText: "absent", contextBefore: "", contextAfter: "" })).toBe(-1);
  });

  it("falls back to the first occurrence when no occurrence matches context", () => {
    const content = "alpha beta gamma";
    const idx = locateSelection(content, {
      quotedText: "beta",
      contextBefore: "wrong",
      contextAfter: "context",
    });
    expect(idx).toBe(6);
  });
});

describe("reanchorComments", () => {
  it("anchors selections whose quoted text appears in the body", () => {
    const content = "## Overview\n\nThis section is good.\n\n## Details\n\nMore content here.";
    const comments = [
      selectionComment({ id: "c1", quotedText: "good", text: "feedback A" }),
      selectionComment({ id: "c2", quotedText: "More content", text: "feedback B" }),
    ];

    const result = reanchorComments(comments, content);

    expect(result.anchored).toHaveLength(2);
    expect(result.orphaned).toHaveLength(0);
  });

  it("orphans selections whose quoted text is gone", () => {
    const content = "## Overview\n\nThis section is good.";
    const comments = [
      selectionComment({ id: "c1", quotedText: "good", text: "feedback" }),
      selectionComment({ id: "c2", quotedText: "deleted phrase", text: "stale feedback" }),
    ];

    const result = reanchorComments(comments, content);

    expect(result.anchored).toHaveLength(1);
    expect(result.orphaned).toHaveLength(1);
    expect(result.orphaned[0]!.quotedText).toBe("deleted phrase");
  });

  it("always anchors line comments — they aren't affected by markdown drift", () => {
    const comments = [
      lineComment({ id: "c1", line: 10, text: "fix me" }),
      lineComment({ id: "c2", line: 20, text: "rename" }),
    ];
    const result = reanchorComments(comments, "");
    expect(result.lines).toHaveLength(2);
    expect(result.anchored).toHaveLength(0);
    expect(result.orphaned).toHaveLength(0);
  });
});

describe("buildReviewPrompt (markdown)", () => {
  const CONTENT = [
    "## Overview",
    "Scope is unclear.",
    "",
    "## Architecture",
    "Needs a diagram here.",
  ].join("\n");

  it("embeds each comment with the quoted text it anchors to", () => {
    const comments = [
      selectionComment({ id: "c1", quotedText: "Scope is unclear", text: "Clarify scope" }),
      selectionComment({ id: "c2", quotedText: "Needs a diagram", text: "Add the diagram" }),
    ];

    const prompt = buildReviewPrompt("docs/001-feature/plan.md", "markdown", comments, CONTENT);

    expect(prompt).toContain("> Scope is unclear");
    expect(prompt).toContain("Clarify scope");
    expect(prompt).toContain("> Needs a diagram");
    expect(prompt).toContain("Add the diagram");
    expect(prompt).toContain("docs/001-feature/plan.md");
    expect(prompt).not.toContain("removed/edited text");
  });

  it("places orphaned comments under a dedicated heading", () => {
    const comments = [
      selectionComment({ id: "c1", quotedText: "Scope is unclear", text: "Clarify" }),
      selectionComment({ id: "c2", quotedText: "deleted phrase", text: "Was important" }),
    ];

    const prompt = buildReviewPrompt("plan.md", "markdown", comments, CONTENT);

    expect(prompt).toContain("### Comments on removed/edited text");
    expect(prompt).toContain("«deleted phrase»");
    expect(prompt).toContain("Was important");
  });

  it("orders anchored comments by their position in the document", () => {
    const comments = [
      selectionComment({ id: "c2", quotedText: "Needs a diagram", text: "second" }),
      selectionComment({ id: "c1", quotedText: "Scope is unclear", text: "first" }),
    ];

    const prompt = buildReviewPrompt("plan.md", "markdown", comments, CONTENT);

    const idxFirst = prompt.indexOf("first");
    const idxSecond = prompt.indexOf("second");
    expect(idxFirst).toBeGreaterThan(0);
    expect(idxSecond).toBeGreaterThan(idxFirst);
  });
});

describe("buildReviewPrompt (code)", () => {
  it("emits per-line snippets sorted by line number", () => {
    const fileContent = [
      "line 1",
      "line 2",
      "line 3",
      "line 4",
      "line 5",
      "line 6",
      "line 7",
      "line 8",
    ].join("\n");
    const comments = [
      lineComment({ id: "c2", line: 7, text: "second comment" }),
      lineComment({ id: "c1", line: 3, text: "first comment" }),
    ];

    const prompt = buildReviewPrompt("src/foo.ts", "code", comments, fileContent);

    const idxFirst = prompt.indexOf("first comment");
    const idxSecond = prompt.indexOf("second comment");
    expect(idxFirst).toBeGreaterThan(0);
    expect(idxSecond).toBeGreaterThan(idxFirst);

    expect(prompt).toContain("→ 3 │ line 3");
    expect(prompt).toContain("**src/foo.ts:3**");
    expect(prompt).toContain("→ 7 │ line 7");
  });

  it("clamps the snippet to file boundaries when comment is near the start", () => {
    const fileContent = "a\nb\nc\nd\ne";
    const comments = [lineComment({ id: "c1", line: 1, text: "first" })];

    const prompt = buildReviewPrompt("a.ts", "code", comments, fileContent);
    expect(prompt).toContain("→ 1 │ a");
    expect(prompt).not.toContain(" 0 │");
  });

  it("ends with instruction to address each comment", () => {
    const prompt = buildReviewPrompt(
      "src/foo.ts",
      "code",
      [lineComment({ line: 1, text: "fix" })],
      "x",
    );
    expect(prompt).toContain("Please address each comment.");
  });
});

describe("buildReviewPrompt (note)", () => {
  const CONTENT = "## Overview\nScope is unclear.";
  const MARKDOWN_COMMENTS = [
    selectionComment({ id: "c1", quotedText: "Scope is unclear", text: "Clarify scope" }),
  ];
  const CODE_COMMENTS = [lineComment({ id: "c1", line: 1, text: "fix" })];

  it("puts the note after the lead-in line and before the first comment (markdown)", () => {
    const prompt = buildReviewPrompt(
      "plan.md", "markdown", MARKDOWN_COMMENTS, CONTENT, "Overall this reads as a design doc.",
    );

    const leadIn = prompt.indexOf("I've reviewed plan.md");
    const note = prompt.indexOf("Overall this reads as a design doc.");
    const firstComment = prompt.indexOf("> Scope is unclear");
    expect(leadIn).toBe(0);
    expect(note).toBeGreaterThan(leadIn);
    expect(firstComment).toBeGreaterThan(note);
  });

  it("puts the note after the lead-in line and before the first comment (code)", () => {
    const prompt = buildReviewPrompt(
      "src/foo.ts", "code", CODE_COMMENTS, "x", "Do not restructure the file.",
    );

    const leadIn = prompt.indexOf("I have the following comments");
    const note = prompt.indexOf("Do not restructure the file.");
    const firstComment = prompt.indexOf("**src/foo.ts:1**");
    expect(leadIn).toBe(0);
    expect(note).toBeGreaterThan(leadIn);
    expect(firstComment).toBeGreaterThan(note);
  });

  it("keeps the closing instruction last", () => {
    const prompt = buildReviewPrompt(
      "src/foo.ts", "code", CODE_COMMENTS, "x", "A note.",
    );
    expect(prompt.endsWith("Please address each comment.")).toBe(true);
  });

  it("leaves the prompt byte-identical when there is no note", () => {
    const withoutArg = buildReviewPrompt("plan.md", "markdown", MARKDOWN_COMMENTS, CONTENT);
    expect(buildReviewPrompt("plan.md", "markdown", MARKDOWN_COMMENTS, CONTENT, undefined))
      .toBe(withoutArg);
    expect(buildReviewPrompt("plan.md", "markdown", MARKDOWN_COMMENTS, CONTENT, "   \n  "))
      .toBe(withoutArg);
  });

  it("trims the note", () => {
    const prompt = buildReviewPrompt(
      "plan.md", "markdown", MARKDOWN_COMMENTS, CONTENT, "  padded  ",
    );
    expect(prompt).toContain("feedback:\n\npadded\n\n");
  });
});

describe("sendReview", () => {
  it("includes a comment added while the file is being read", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "send-review-"));
    fs.writeFileSync(path.join(dir, "plan.md"), "alpha beta\n");
    const dbManager = new DatabaseManager(":memory:");
    try {
      const store = new FileReviewStore(dbManager);
      const draft = store.createDraft("s1", "plan.md", "markdown", "h");
      store.addSelectionComment(draft.id, "alpha", "", "", "first");

      const sending = sendReview(store, draft.id, dir);
      store.addSelectionComment(draft.id, "beta", "", "", "late");
      const { prompt, review } = await sending;

      expect(review.comments).toHaveLength(2);
      expect(prompt).toContain("late");
    } finally {
      dbManager.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
