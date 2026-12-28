import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import type { ReviewComment, SelectionReviewComment } from "../../shared/types.js";
import { DatabaseManager } from "../../shared/database.js";
import { FileReviewStore } from "../review-store.js";
import {
  reanchorComments,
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

    const prompt = buildReviewPrompt("docs/001-feature/plan.md", comments, CONTENT);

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

    const prompt = buildReviewPrompt("plan.md", comments, CONTENT);

    expect(prompt).toContain("### Comments on removed/edited text");
    expect(prompt).toContain("«deleted phrase»");
    expect(prompt).toContain("Was important");
  });

  it("orders anchored comments by their position in the document", () => {
    const comments = [
      selectionComment({ id: "c2", quotedText: "Needs a diagram", text: "second" }),
      selectionComment({ id: "c1", quotedText: "Scope is unclear", text: "first" }),
    ];

    const prompt = buildReviewPrompt("plan.md", comments, CONTENT);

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

    const prompt = buildReviewPrompt("src/foo.ts", comments, fileContent);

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

    const prompt = buildReviewPrompt("a.ts", comments, fileContent);
    expect(prompt).toContain("→ 1 │ a");
    expect(prompt).not.toContain(" 0 │");
  });
});

describe("buildReviewPrompt (selections over formatting)", () => {
  const quoted = (content: string, quotedText: string) =>
    !buildReviewPrompt("a.md", [selectionComment({ quotedText, text: "note" })], content).includes("removed/edited text");

  it.each([
    ["bold", "Ship it on **Friday**.", "Ship it on Friday"],
    ["italic and strikethrough", "Ship _it_ on ~~Monday~~ Friday.", "Ship it on Monday Friday"],
    ["a link", "See [the plan](https://example.com/plan) first.", "See the plan first"],
    ["a reference link defined elsewhere", "See [the plan][p] first.\n\n[p]: https://example.com", "See [the plan][p] first"],
    ["a reference link defined inside a quote", "See [the plan][p] first.\n\n> [p]: https://example.com", "See [the plan][p] first"],
    ["an indented list with a code block", "  - first\n\n      Ship it on **Friday**", "Ship it on **Friday**"],
    ["inline code", "Run `npm test` now.", "Run npm test now"],
    ["a wrapped line", "Ship it\non Friday.", "Ship it on Friday"],
    ["escapes and entities", "Fish \\& chips &amp; peas.", "Fish & chips & peas"],
    ["hidden HTML", "Ship <b>it</b><!-- soon --> now.", "Ship it now"],
    ["two paragraphs", "First **one**.\n\nSecond one.", "First one.\n\nSecond one."],
    ["list items", "- alpha\n- **beta**", "alpha\nbeta"],
    ["table cells", "| A | B |\n| - | - |\n| one | *two* |", "one\ttwo"],
  ])("finds a selection over %s", (_name, content, quotedText) => {
    expect(quoted(content, quotedText)).toBe(true);
  });

  it.each([
    ["removed text", "Ship it on **Monday**.", "Ship it on Friday"],
    ["text left only in a link address", "See [the plan](https://example.com/friday).", "friday"],
    ["words that were joined", "It is nowhere.", "now here"],
    ["a footnote the viewer does not show", "A[^1]\n\n[^1]: Friday", "Friday"],
    ["a table cell beyond the header", "| A |\n| - |\n| one | Friday |", "Friday"],
    ["text left only in a hidden comment", "Ship it.<!-- Friday -->", "Friday"],
    ["text left only in the frontmatter", "---\ntitle: Friday\n---\nShip it.", "Friday"],
  ])("still flags %s", (_name, content, quotedText) => {
    expect(quoted(content, quotedText)).toBe(false);
  });

  it("orders repeated words by the occurrence each comment is on", () => {
    const content = "The **big** cat sat.\n\nMiddle.\n\nThe **big** cat ran.";
    const prompt = buildReviewPrompt("a.md", [
      selectionComment({ id: "c1", quotedText: "big cat", contextBefore: "The ", contextAfter: " ran.", text: "third" }),
      selectionComment({ id: "c2", quotedText: "Middle", text: "second" }),
      selectionComment({ id: "c3", quotedText: "big cat", contextBefore: "The ", contextAfter: " sat.", text: "first" }),
    ], content);
    const at = ["first", "second", "third"].map((text) => prompt.indexOf(text));
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it("keeps a selection of several paragraphs in one quote block", () => {
    const prompt = buildReviewPrompt(
      "a.md", [selectionComment({ quotedText: "One.\n\nTwo.\n", text: "note" })], "One.\n\nTwo.",
    );
    expect(prompt).toContain("\n\n> One.\n>\n> Two.\n\nnote\n\n");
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
      "plan.md", MARKDOWN_COMMENTS, CONTENT, "Overall this reads as a design doc.",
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
      "src/foo.ts", CODE_COMMENTS, "x", "Do not restructure the file.",
    );

    const leadIn = prompt.indexOf("I have the following comments");
    const note = prompt.indexOf("Do not restructure the file.");
    const firstComment = prompt.indexOf("**src/foo.ts:1**");
    expect(leadIn).toBe(0);
    expect(note).toBeGreaterThan(leadIn);
    expect(firstComment).toBeGreaterThan(note);
  });

  it("keeps the closing instruction last", () => {
    for (const note of [undefined, "A note."]) {
      const prompt = buildReviewPrompt("src/foo.ts", CODE_COMMENTS, "x", note);
      expect(prompt.endsWith("Please address each comment.")).toBe(true);
    }
  });

  it("leaves the prompt byte-identical when there is no note", () => {
    const withoutArg = buildReviewPrompt("plan.md", MARKDOWN_COMMENTS, CONTENT);
    expect(buildReviewPrompt("plan.md", MARKDOWN_COMMENTS, CONTENT, undefined))
      .toBe(withoutArg);
    expect(buildReviewPrompt("plan.md", MARKDOWN_COMMENTS, CONTENT, "   \n  "))
      .toBe(withoutArg);
  });

  it("trims the note", () => {
    const prompt = buildReviewPrompt(
      "plan.md", MARKDOWN_COMMENTS, CONTENT, "  padded  ",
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
      const draft = store.createDraft("s1", "plan.md", "markdown");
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
