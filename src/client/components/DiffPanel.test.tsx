import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { DiffPanel, githubReviewThreadsToLineComments, type TurnDiffData } from "./DiffPanel.js";
import type { FileDiff } from "../../server/shared/types.js";
import type { PrReviewThread } from "../../server/shared/types/github-types.js";

vi.mock("@monaco-editor/react", () => ({
  DiffEditor: (props: { original: string; modified: string; language: string; options?: unknown }) => (
    <div
      data-testid="mock-diff-editor"
      data-language={props.language}
      data-options={JSON.stringify(props.options ?? {})}
    >
      <pre data-testid="original">{props.original}</pre>
      <pre data-testid="modified">{props.modified}</pre>
    </div>
  ),
}));

function mockMatchMedia(isMobile: boolean) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 767px)" ? isMobile : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
}

beforeEach(() => {
  mockMatchMedia(false);
});

function makeFile(overrides?: Partial<FileDiff>): FileDiff {
  return {
    path: "src/app.ts",
    status: "modified",
    insertions: 5,
    deletions: 2,
    binary: false,
    oldContent: "const x = 1;",
    newContent: "const x = 2;",
    ...overrides,
  };
}

function makeDiff(overrides?: Partial<TurnDiffData>): TurnDiffData {
  return {
    fromCommit: "aaa1111",
    toCommit: "bbb2222",
    files: [makeFile()],
    stats: { totalInsertions: 5, totalDeletions: 2, filesChanged: 1 },
    ...overrides,
  };
}

describe("DiffPanel", () => {
  const defaultProps = () => ({
    diff: makeDiff(),
    onClose: vi.fn(),
  });

  afterEach(cleanup);

  describe("rendering", () => {
    it("shows stats in the header", () => {
      render(<DiffPanel {...defaultProps()} />);
      expect(screen.getAllByText("+5").length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText("-2").length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText("(1 file)")).toBeInTheDocument();
    });

    it("shows plural 'files' for multiple files", () => {
      const props = defaultProps();
      props.diff = makeDiff({
        files: [makeFile({ path: "a.ts" }), makeFile({ path: "b.ts" })],
        stats: { totalInsertions: 10, totalDeletions: 4, filesChanged: 2 },
      });
      render(<DiffPanel {...props} />);
      expect(screen.getByText("(2 files)")).toBeInTheDocument();
    });

    it("shows file names in sidebar", () => {
      const props = defaultProps();
      props.diff = makeDiff({
        files: [
          makeFile({ path: "src/foo.ts" }),
          makeFile({ path: "src/bar.ts" }),
        ],
        stats: { totalInsertions: 10, totalDeletions: 4, filesChanged: 2 },
      });
      render(<DiffPanel {...props} />);
      expect(screen.getByText("foo.ts")).toBeInTheDocument();
      expect(screen.getByText("bar.ts")).toBeInTheDocument();
    });

    it("collapses only the clicked one of two folders with the same name", () => {
      const props = defaultProps();
      props.diff = makeDiff({ files: ["a/x/1.ts", "a/2.ts", "b/x/3.ts", "b/4.ts"].map((path) => makeFile({ path })) });
      render(<DiffPanel {...props} />);
      fireEvent.click(screen.getAllByText("x")[0]!);
      expect(screen.queryByText("1.ts")).toBeNull();
      expect(screen.getByText("3.ts")).toBeInTheDocument();
    });

    it("shows status icons for different file statuses", () => {
      const props = defaultProps();
      props.diff = makeDiff({
        files: [
          makeFile({ path: "added.ts", status: "added" }),
          makeFile({ path: "modified.ts", status: "modified" }),
          makeFile({ path: "deleted.ts", status: "deleted" }),
        ],
        stats: { totalInsertions: 10, totalDeletions: 4, filesChanged: 3 },
      });
      render(<DiffPanel {...props} />);
      expect(screen.getByText("A")).toBeInTheDocument();
      expect(screen.getByText("M")).toBeInTheDocument();
      expect(screen.getByText("D")).toBeInTheDocument();
    });

    it("shows commit hash range in footer", () => {
      render(<DiffPanel {...defaultProps()} />);
      expect(screen.getByText("aaa1111..bbb2222")).toBeInTheDocument();
    });

    it("renders Monaco DiffEditor for selected file", () => {
      render(<DiffPanel {...defaultProps()} />);
      expect(screen.getByTestId("mock-diff-editor")).toBeInTheDocument();
      expect(screen.getByTestId("original")).toHaveTextContent("const x = 1;");
      expect(screen.getByTestId("modified")).toHaveTextContent("const x = 2;");
    });

    it("wraps long lines instead of scrolling each file section sideways", () => {
      render(<DiffPanel {...defaultProps()} />);
      const options = JSON.parse(
        screen.getByTestId("mock-diff-editor").getAttribute("data-options") ?? "{}",
      );
      expect(options.wordWrap).toBe("on");
      expect(options.diffWordWrap).toBe("on");
      expect(options.automaticLayout).toBe(true);
    });

    it("shows binary file message for binary files", () => {
      const props = defaultProps();
      props.diff = makeDiff({
        files: [makeFile({ path: "image.png", binary: true })],
      });
      render(<DiffPanel {...props} />);
      expect(screen.getByText(/Binary file/)).toBeInTheDocument();
    });

    it("renders before/after images for an image diff", () => {
      const props = defaultProps();
      props.diff = makeDiff({
        files: [makeFile({
          path: "logo.png",
          status: "modified",
          binary: true,
          image: true,
          oldContent: "data:image/png;base64,AAAA",
          newContent: "data:image/png;base64,BBBB",
        })],
      });
      render(<DiffPanel {...props} />);
      expect(screen.queryByText(/Binary file/)).not.toBeInTheDocument();
      expect(screen.getByText("Before")).toBeInTheDocument();
      expect(screen.getByText("After")).toBeInTheDocument();
      const imgs = screen.getAllByRole("img");
      expect(imgs.map((i) => i.getAttribute("src"))).toEqual([
        "data:image/png;base64,AAAA",
        "data:image/png;base64,BBBB",
      ]);
    });

    it("shows an added/deleted placeholder for the missing image side", () => {
      const props = defaultProps();
      props.diff = makeDiff({
        files: [makeFile({
          path: "new.png",
          status: "added",
          binary: true,
          image: true,
          oldContent: "",
          newContent: "data:image/png;base64,BBBB",
        })],
      });
      render(<DiffPanel {...props} />);
      expect(screen.getByText(/added — no previous version/)).toBeInTheDocument();
      expect(screen.getAllByRole("img")).toHaveLength(1);
    });

    it("renders an LFS-tracked image as images, not as its pointer text", () => {
      // Resolved LFS pointers are images even though git reports text blobs.
      const props = defaultProps();
      props.diff = makeDiff({
        files: [makeFile({
          path: "logo.png",
          status: "modified",
          binary: false,
          image: true,
          lfs: true,
          oldContent: "data:image/png;base64,AAAA",
          newContent: "data:image/png;base64,BBBB",
        })],
      });
      render(<DiffPanel {...props} />);
      expect(screen.queryByTestId("mock-diff-editor")).not.toBeInTheDocument();
      expect(screen.getAllByRole("img").map((i) => i.getAttribute("src"))).toEqual([
        "data:image/png;base64,AAAA",
        "data:image/png;base64,BBBB",
      ]);
    });

    it("says LFS content is unavailable instead of claiming the version never existed", () => {
      const props = defaultProps();
      props.diff = makeDiff({
        files: [makeFile({
          path: "logo.png",
          status: "modified",
          binary: false,
          image: true,
          lfs: true,
          oldContent: "",
          newContent: "data:image/png;base64,BBBB",
        })],
      });
      render(<DiffPanel {...props} />);
      expect(screen.getByText(/Git LFS content unavailable/)).toBeInTheDocument();
      expect(screen.queryByText(/added — no previous version/)).not.toBeInTheDocument();
    });

    it("defaults SVG to the text diff and toggles to a rendered comparison", () => {
      const props = defaultProps();
      props.diff = makeDiff({
        files: [makeFile({
          path: "icon.svg",
          binary: false,
          oldContent: "<svg>old</svg>",
          newContent: "<svg>new</svg>",
        })],
      });
      render(<DiffPanel {...props} />);
      expect(screen.getByTestId("mock-diff-editor")).toBeInTheDocument();
      expect(screen.queryByTitle("Rendered content")).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "rendered" }));

      expect(screen.queryByTestId("mock-diff-editor")).not.toBeInTheDocument();
      expect(screen.getAllByTitle("Rendered content")).toHaveLength(2);
    });
  });

  describe("file selection", () => {
    it("renders all file diffs in a single scrollable view", () => {
      const props = defaultProps();
      props.diff = makeDiff({
        files: [
          makeFile({ path: "src/first.ts", oldContent: "old1", newContent: "new1" }),
          makeFile({ path: "src/second.ts", oldContent: "old2", newContent: "new2" }),
        ],
        stats: { totalInsertions: 10, totalDeletions: 4, filesChanged: 2 },
      });
      render(<DiffPanel {...props} />);

      const editors = screen.getAllByTestId("mock-diff-editor");
      expect(editors).toHaveLength(2);

      const originals = screen.getAllByTestId("original");
      expect(originals[0]).toHaveTextContent("old1");
      expect(originals[1]).toHaveTextContent("old2");

      const modifieds = screen.getAllByTestId("modified");
      expect(modifieds[0]).toHaveTextContent("new1");
      expect(modifieds[1]).toHaveTextContent("new2");
    });
  });

  describe("actions", () => {
    it("calls onClose when Close button in footer is clicked", () => {
      const props = defaultProps();
      render(<DiffPanel {...props} />);
      fireEvent.click(screen.getByText("Close"));
      expect(props.onClose).toHaveBeenCalledOnce();
    });
  });

  describe("empty diff", () => {
    it("shows no changes message when files array is empty", () => {
      const props = defaultProps();
      props.diff = makeDiff({
        files: [],
        stats: { totalInsertions: 0, totalDeletions: 0, filesChanged: 0 },
      });
      render(<DiffPanel {...props} />);
      expect(screen.getByText("No file changes in this turn.")).toBeInTheDocument();
    });
  });

  describe("language detection", () => {
    it("passes correct language for TypeScript files", () => {
      const props = defaultProps();
      props.diff = makeDiff({ files: [makeFile({ path: "src/app.tsx" })] });
      render(<DiffPanel {...props} />);
      expect(screen.getByTestId("mock-diff-editor")).toHaveAttribute("data-language", "typescript");
    });

    it("passes correct language for Python files", () => {
      const props = defaultProps();
      props.diff = makeDiff({ files: [makeFile({ path: "main.py" })] });
      render(<DiffPanel {...props} />);
      expect(screen.getByTestId("mock-diff-editor")).toHaveAttribute("data-language", "python");
    });

    it("defaults to plaintext for unknown extensions", () => {
      const props = defaultProps();
      props.diff = makeDiff({ files: [makeFile({ path: "README" })] });
      render(<DiffPanel {...props} />);
      expect(screen.getByTestId("mock-diff-editor")).toHaveAttribute("data-language", "plaintext");
    });
  });

  describe("rename display", () => {
    it("shows old path → new path for renamed files", () => {
      const props = defaultProps();
      props.diff = makeDiff({
        files: [makeFile({ path: "new-name.ts", oldPath: "old-name.ts", status: "renamed" })],
      });
      render(<DiffPanel {...props} />);
      expect(screen.getByText("old-name.ts → new-name.ts")).toBeInTheDocument();
    });
  });

  describe("mobile master-detail", () => {
    beforeEach(() => {
      mockMatchMedia(true);
    });

    it("hides the diff editor on initial mobile render (list view first)", () => {
      const props = defaultProps();
      props.diff = makeDiff({
        files: [
          makeFile({ path: "src/foo.ts" }),
          makeFile({ path: "src/bar.ts" }),
        ],
        stats: { totalInsertions: 10, totalDeletions: 4, filesChanged: 2 },
      });
      render(<DiffPanel {...props} />);

      expect(screen.getByText("foo.ts")).toBeInTheDocument();
      expect(screen.getByText("bar.ts")).toBeInTheDocument();
      expect(screen.queryAllByTestId("mock-diff-editor")).toHaveLength(0);
      expect(screen.queryByLabelText("Back to file list")).not.toBeInTheDocument();
    });

    it("shows only the selected file's diff after picking from the list", () => {
      const props = defaultProps();
      props.diff = makeDiff({
        files: [
          makeFile({ path: "src/foo.ts", oldContent: "old-foo", newContent: "new-foo" }),
          makeFile({ path: "src/bar.ts", oldContent: "old-bar", newContent: "new-bar" }),
        ],
        stats: { totalInsertions: 10, totalDeletions: 4, filesChanged: 2 },
      });
      render(<DiffPanel {...props} />);

      fireEvent.click(screen.getByText("bar.ts"));

      const editors = screen.getAllByTestId("mock-diff-editor");
      expect(editors).toHaveLength(1);
      expect(screen.getByTestId("original")).toHaveTextContent("old-bar");
      expect(screen.getByTestId("modified")).toHaveTextContent("new-bar");
      expect(screen.queryByText("foo.ts")).not.toBeInTheDocument();
      expect(screen.getByLabelText("Back to file list")).toBeInTheDocument();
    });

    it("returns to the file list when the back button is clicked", () => {
      const props = defaultProps();
      props.diff = makeDiff({
        files: [
          makeFile({ path: "src/foo.ts" }),
          makeFile({ path: "src/bar.ts" }),
        ],
        stats: { totalInsertions: 10, totalDeletions: 4, filesChanged: 2 },
      });
      render(<DiffPanel {...props} />);

      fireEvent.click(screen.getByText("foo.ts"));
      expect(screen.getAllByTestId("mock-diff-editor")).toHaveLength(1);

      fireEvent.click(screen.getByLabelText("Back to file list"));

      expect(screen.queryAllByTestId("mock-diff-editor")).toHaveLength(0);
      expect(screen.getByText("foo.ts")).toBeInTheDocument();
      expect(screen.getByText("bar.ts")).toBeInTheDocument();
    });
  });

  describe("commit message display", () => {
    it("shows commit message in header when provided", () => {
      const props = defaultProps();
      render(<DiffPanel {...props} commitMessage="feat: add new feature" />);
      expect(screen.getByText("feat: add new feature")).toBeInTheDocument();
    });

    it("shows 'Changes' in header when no commit message provided", () => {
      const props = defaultProps();
      render(<DiffPanel {...props} />);
      expect(screen.getByText("Changes")).toBeInTheDocument();
    });
  });

  describe("GitHub review thread mapping", () => {
    it("maps anchored GitHub review threads into line comments for Monaco", () => {
      const threads: PrReviewThread[] = [
        {
          id: "RT_1",
          path: "src/app.ts",
          line: 8,
          isResolved: false,
          isOutdated: false,
          comments: [
            {
              id: "RC_1",
              author: { login: "alice", avatarUrl: "https://avatars/alice.png" },
              body: "Please rename this",
              createdAt: "2026-05-20T10:00:00Z",
            },
          ],
        },
      ];

      expect(githubReviewThreadsToLineComments(threads)).toEqual([
        {
          id: "github:RT_1",
          kind: "line",
          source: "github",
          filePath: "src/app.ts",
          line: 8,
          text: "Please rename this",
          author: { login: "alice", avatarUrl: "https://avatars/alice.png" },
          createdAt: "2026-05-20T10:00:00Z",
          isResolved: false,
          isOutdated: false,
          replies: [
            {
              id: "RC_1",
              author: { login: "alice", avatarUrl: "https://avatars/alice.png" },
              body: "Please rename this",
              createdAt: "2026-05-20T10:00:00Z",
            },
          ],
        },
      ]);
    });

    it("skips file-level or unanchored GitHub review threads", () => {
      const threads: PrReviewThread[] = [
        {
          id: "RT_file",
          path: null,
          line: null,
          isResolved: false,
          isOutdated: true,
          comments: [],
        },
        {
          id: "RT_no_line",
          path: "src/app.ts",
          line: null,
          isResolved: false,
          isOutdated: true,
          comments: [],
        },
      ];

      expect(githubReviewThreadsToLineComments(threads)).toEqual([]);
    });
  });
});
