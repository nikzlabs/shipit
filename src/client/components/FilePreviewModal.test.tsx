import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FilePreviewModal } from "./FilePreviewModal.js";
import { useUiStore } from "../stores/ui-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useFileStore } from "../stores/file-store.js";
import { useFileReviewStore } from "../stores/file-review-store.js";
import type { AgentOption } from "../agent-types.js";

const createEditor = vi.hoisted(() => vi.fn());
vi.mock("monaco-editor", () => ({
  editor: {
    create: createEditor.mockImplementation(() => ({
      dispose: vi.fn(),
      onMouseDown: () => ({ dispose: vi.fn() }),
      onMouseMove: () => ({ dispose: vi.fn() }),
      onMouseLeave: () => ({ dispose: vi.fn() }),
      onDidScrollChange: () => ({ dispose: vi.fn() }),
      onDidLayoutChange: () => ({ dispose: vi.fn() }),
      getLayoutInfo: () => ({ contentWidth: 800 }),
      getScrollLeft: () => 0,
      updateOptions: vi.fn(),
      changeViewZones: vi.fn(),
      createDecorationsCollection: vi.fn(),
    })),
  },
}));

const realOpenEditor = useFileStore.getState().openEditor;

afterEach(() => {
  cleanup();
  useFileStore.setState({ openEditor: realOpenEditor });
  useSessionStore.setState({ sessions: [] });
  useSessionStore.getState().setSessionId(undefined);
  useUiStore.getState().setAgentList([]);
  useUiStore.getState().setActiveAgentId("claude");
});

const claudeOption: AgentOption = {
  id: "claude",
  name: "Claude Code",
  installed: true,
  hasRunnableModels: true,
  models: ["sonnet"],
  supportsReview: true,
};
const codexOption: AgentOption = {
  id: "codex",
  name: "Codex",
  installed: true,
  hasRunnableModels: true,
  models: ["gpt-5.4"],
  supportsReview: false,
};

function setupSessionAndAgents(activeAgentId: "claude" | "codex") {
  useSessionStore.getState().setSessionId("session-1");
  useUiStore.getState().setAgentList([claudeOption, codexOption]);
  useUiStore.getState().setActiveAgentId(activeAgentId);
}

describe("FilePreviewModal", () => {
  it("renders the file path in the header", () => {
    render(
      <FilePreviewModal filePath="src/index.ts" content="const x = 1;" fileType="code" onClose={() => {}} />
    );
    expect(screen.getByText("src/index.ts")).toBeInTheDocument();
  });

  it("shows the file size in the header when it is known", () => {
    render(
      <FilePreviewModal filePath="src/index.ts" content="x" sizeBytes={2048} fileType="code" onClose={() => {}} />
    );
    expect(screen.getByTestId("file-preview-size")).toHaveTextContent("2.0 KB");
  });

  it("omits the file size when it is unknown", () => {
    render(
      <FilePreviewModal filePath="src/index.ts" content="x" fileType="code" onClose={() => {}} />
    );
    expect(screen.queryByTestId("file-preview-size")).toBeNull();
  });

  it("offers a document on disk to the Present tab", async () => {
    setupSessionAndAgents("claude");
    const onOpenInPresent = vi.fn(async () => "The container is not running");
    render(
      <FilePreviewModal filePath="docs/plan.md" content="# Plan" fileType="markdown" fileOnDisk onClose={() => {}} onOpenInPresent={onOpenInPresent} />
    );
    await userEvent.click(screen.getByRole("button", { name: "Open in Present tab" }));
    expect(onOpenInPresent).toHaveBeenCalledExactlyOnceWith("docs/plan.md");
    expect(await screen.findByRole("alert")).toHaveTextContent("The container is not running");
  });

  it("holds the move while a comment is still being written", () => {
    setupSessionAndAgents("claude");
    useFileReviewStore.setState({ composingByKey: { "session-1::docs/plan.md": ["editor"] } });
    render(
      <FilePreviewModal filePath="docs/plan.md" content="# Plan" fileType="markdown" fileOnDisk onClose={() => {}} onOpenInPresent={async () => null} />
    );
    expect(screen.getByRole("button", { name: "Open in Present tab" })).toBeDisabled();
    useFileReviewStore.setState({ composingByKey: {} });
  });

  it.each([
    ["a code file", { filePath: "src/a.ts", fileType: "code" as const, fileOnDisk: true }],
    ["content that is not a file", { filePath: "plan.md", fileType: "markdown" as const, fileOnDisk: false }],
  ])("does not offer %s to the Present tab", (_name, props) => {
    setupSessionAndAgents("claude");
    render(<FilePreviewModal {...props} content="x" onClose={() => {}} onOpenInPresent={async () => null} />);
    expect(screen.queryByRole("button", { name: "Open in Present tab" })).toBeNull();
  });

  it("renders a close button", () => {
    const onClose = vi.fn();
    render(
      <FilePreviewModal filePath="test.txt" content="hello" fileType="code" onClose={onClose} />
    );
    fireEvent.click(screen.getByLabelText("Close"));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("shows loading state when content is null", () => {
    render(
      <FilePreviewModal filePath="src/app.ts" content={null} fileType="code" onClose={() => {}} />
    );
    expect(screen.getByText("Loading...")).toBeInTheDocument();
  });

  it("renders code content in an editor with the file's language", async () => {
    render(
      <FilePreviewModal filePath="hello.js" content="const x = 1;" fileType="code" onClose={() => {}} />
    );
    await vi.waitFor(() => expect(createEditor).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ value: "const x = 1;", language: "javascript" }),
    ));
  });

  it("renders markdown content via MarkdownSelectionComments", () => {
    render(
      <FilePreviewModal
        filePath="README.md"
        content="# Hello World"
        fileType="markdown"
        onClose={() => {}}
      />
    );
    expect(screen.getByText("Hello World")).toBeInTheDocument();
  });

  it("renders image content", () => {
    render(
      <FilePreviewModal
        filePath="photo.png"
        content="data:image/png;base64,abc123"
        fileType="image"
        onClose={() => {}}
      />
    );
    const img = screen.getByAltText("photo.png");
    expect(img).toBeInTheDocument();
    expect(img.getAttribute("src")).toBe("data:image/png;base64,abc123");
  });

  it("renders binary file message", () => {
    render(
      <FilePreviewModal
        filePath="data.bin"
        content="Binary file — cannot display."
        fileType="binary"
        onClose={() => {}}
      />
    );
    expect(screen.getByText("Binary file — cannot display.")).toBeInTheDocument();
  });

  it("renders action buttons in header", () => {
    const onAction = vi.fn();
    render(
      <FilePreviewModal
        filePath="plan.md"
        content="# Plan"
        fileType="markdown"
        actions={[{ label: "Start Session", onClick: onAction, variant: "primary" }]}
        onClose={() => {}}
      />
    );
    const btn = screen.getByText("Start Session");
    expect(btn).toBeInTheDocument();
    fireEvent.click(btn);
    expect(onAction).toHaveBeenCalledOnce();
  });

  describe("download control", () => {
    it("renders a download link for a file on disk, whatever opened the preview", () => {
      useSessionStore.getState().setSessionId("session-1");
      render(
        <FilePreviewModal
          filePath="docs/246-thing/plan.md"
          content="# Plan"
          fileType="markdown"
          fileOnDisk
          onClose={() => {}}
        />
      );
      const link = screen.getByLabelText("Download docs/246-thing/plan.md");
      expect(link).toHaveAttribute(
        "href",
        "/api/sessions/session-1/files/download/docs/246-thing/plan.md",
      );
      expect(link).toHaveAttribute("download");
    });

    it("encodes each path segment but keeps the separators", () => {
      useSessionStore.getState().setSessionId("session-1");
      render(
        <FilePreviewModal
          filePath="/uploads/my report #2.pdf"
          content="binary"
          fileType="binary"
          fileOnDisk
          onClose={() => {}}
        />
      );
      expect(screen.getByLabelText("Download /uploads/my report #2.pdf")).toHaveAttribute(
        "href",
        "/api/sessions/session-1/files/download/%2Fuploads/my%20report%20%232.pdf",
      );
    });

    it("keeps the leading slash of a /persist file, encoded", () => {
      useSessionStore.getState().setSessionId("session-1");
      render(
        <FilePreviewModal
          filePath="/persist/my notes.md"
          content="# Notes"
          fileType="markdown"
          fileOnDisk
          onClose={() => {}}
        />
      );
      expect(screen.getByLabelText("Download /persist/my notes.md")).toHaveAttribute(
        "href",
        "/api/sessions/session-1/files/download/%2Fpersist/my%20notes.md",
      );
    });

    it("omits the control for an in-memory preview with no file behind it", () => {
      useSessionStore.getState().setSessionId("session-1");
      render(
        <FilePreviewModal
          filePath="pasted.png"
          content="blob:local"
          fileType="image"
          onClose={() => {}}
        />
      );
      expect(screen.queryByLabelText("Download pasted.png")).not.toBeInTheDocument();
    });
  });

  describe("edit control", () => {
    function graduatedSession() {
      useSessionStore.getState().setSessionId("session-1");
      useSessionStore.setState({
        sessions: [
          {
            id: "session-1",
            title: "s",
            createdAt: "2026-01-01T00:00:00.000Z",
            lastUsedAt: "2026-01-01T00:00:00.000Z",
            remoteUrl: "https://github.com/o/r.git",
          },
        ],
      });
    }

    it("opens the editor for an editable file in a graduated session", () => {
      graduatedSession();
      const openEditor = vi.fn();
      useFileStore.setState({ openEditor } as never);
      render(
        <FilePreviewModal
          filePath="docs/246-thing/plan.md"
          content="# Plan"
          fileType="markdown"
          fileOnDisk
          onClose={() => {}}
        />
      );
      fireEvent.click(screen.getByLabelText("Edit docs/246-thing/plan.md"));
      expect(openEditor).toHaveBeenCalledWith("session-1", "docs/246-thing/plan.md");
    });

    it("omits the control in a warm session, which the server would reject", () => {
      useSessionStore.getState().setSessionId("session-1");
      useSessionStore.setState({ sessions: [] });
      render(
        <FilePreviewModal
          filePath="plan.md"
          content="# Plan"
          fileType="markdown"
          fileOnDisk
          onClose={() => {}}
        />
      );
      expect(screen.queryByLabelText("Edit plan.md")).not.toBeInTheDocument();
    });

    it("omits the control for a non-editable file", () => {
      graduatedSession();
      render(
        <FilePreviewModal
          filePath="photo.png"
          content="data:image/png;base64,abc123"
          fileType="image"
          fileOnDisk
          onClose={() => {}}
        />
      );
      expect(screen.queryByLabelText("Edit photo.png")).not.toBeInTheDocument();
    });

    it("omits the control for an in-memory preview", () => {
      graduatedSession();
      render(
        <FilePreviewModal
          filePath="pasted.md"
          content="# Pasted"
          fileType="markdown"
          onClose={() => {}}
        />
      );
      expect(screen.queryByLabelText("Edit pasted.md")).not.toBeInTheDocument();
    });
  });

  it("closes on Escape key", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <FilePreviewModal filePath="test.txt" content="hello" fileType="code" onClose={onClose} />
    );
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("renders the file path as title attribute for truncation", () => {
    render(
      <FilePreviewModal
        filePath="very/long/path/to/some/deeply/nested/file.ts"
        content="code"
        fileType="code"
        onClose={() => {}}
      />
    );
    const pathEl = screen.getByTitle("very/long/path/to/some/deeply/nested/file.ts");
    expect(pathEl).toBeInTheDocument();
  });

  it("gives the header buttons their own row on a phone, clear of the close button", () => {
    render(
      <FilePreviewModal
        filePath="docs/plan.md"
        content="# Plan"
        fileType="markdown"
        actions={[{ label: "Start Session", onClick: () => {}, variant: "primary" }]}
        onClose={() => {}}
      />,
    );
    const actions = screen.getByTestId("file-preview-actions");
    expect(actions).toContainElement(screen.getByRole("button", { name: "Start Session" }));
    expect(actions).toHaveClass("max-md:w-full");
    expect(actions.parentElement).toHaveClass("max-md:flex-wrap");
  });

  describe("Ask agent to review gating (125)", () => {
    it("shows the button when active agent has supportsReview=true", () => {
      setupSessionAndAgents("claude");
      render(
        <FilePreviewModal
          filePath="docs/plan.md"
          content="# Plan"
          fileType="markdown"
          onClose={() => {}}
          onAskAgentReview={() => {}}
        />,
      );
      expect(screen.getByRole("button", { name: /ask agent to review/i })).toBeInTheDocument();
    });

    it("hides the button when active agent has supportsReview=false", () => {
      setupSessionAndAgents("codex");
      render(
        <FilePreviewModal
          filePath="docs/plan.md"
          content="# Plan"
          fileType="markdown"
          onClose={() => {}}
          onAskAgentReview={() => {}}
        />,
      );
      expect(screen.queryByRole("button", { name: /ask agent to review/i })).not.toBeInTheDocument();
    });

    it("hides the button when there is no agent list yet (boot race)", () => {
      useSessionStore.getState().setSessionId("session-1");
      useUiStore.getState().setAgentList([]);
      render(
        <FilePreviewModal
          filePath="docs/plan.md"
          content="# Plan"
          fileType="markdown"
          onClose={() => {}}
          onAskAgentReview={() => {}}
        />,
      );
      expect(screen.queryByRole("button", { name: /ask agent to review/i })).not.toBeInTheDocument();
    });

    it("invokes onAskAgentReview with the file path (docs/203 — App composes the prompt)", async () => {
      setupSessionAndAgents("claude");
      const onAskAgentReview = vi.fn();
      render(
        <FilePreviewModal
          filePath="docs/plan.md"
          content={"# Plan\n\n## Summary\nx"}
          fileType="markdown"
          onClose={() => {}}
          onAskAgentReview={onAskAgentReview}
        />,
      );
      await userEvent.click(screen.getByRole("button", { name: /ask agent to review/i }));
      expect(onAskAgentReview).toHaveBeenCalledOnce();
      expect(onAskAgentReview).toHaveBeenCalledWith("docs/plan.md");
    });

    it("disables the button while the agent is mid-turn", () => {
      setupSessionAndAgents("claude");
      useSessionStore.getState().setIsLoading(true);
      render(
        <FilePreviewModal
          filePath="docs/plan.md"
          content="# Plan"
          fileType="markdown"
          onClose={() => {}}
          onAskAgentReview={() => {}}
        />,
      );
      expect(screen.getByRole("button", { name: /ask agent to review/i })).toBeDisabled();
      useSessionStore.getState().setIsLoading(false);
    });
  });

  describe("sibling tabs (114)", () => {
    const siblings = [
      { path: "docs/114-feature/plan.md", label: "Plan" },
      { path: "docs/114-feature/checklist.md", label: "Checklist" },
    ];

    it("renders a tab strip when there is more than one sibling", () => {
      render(
        <FilePreviewModal
          filePath="docs/114-feature/plan.md"
          content="# Plan"
          fileType="markdown"
          siblings={siblings}
          onSwitchSibling={() => {}}
          onClose={() => {}}
        />,
      );
      const tablist = screen.getByRole("tablist", { name: /related docs/i });
      expect(tablist).toBeInTheDocument();
      expect(screen.getByRole("tab", { name: "Plan" })).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("tab", { name: "Checklist" })).toHaveAttribute("aria-selected", "false");
    });

    it("does not render a tab strip with a single sibling", () => {
      render(
        <FilePreviewModal
          filePath="docs/114-feature/plan.md"
          content="# Plan"
          fileType="markdown"
          siblings={[siblings[0]]}
          onSwitchSibling={() => {}}
          onClose={() => {}}
        />,
      );
      expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    });

    it("calls onSwitchSibling when an inactive tab is clicked", () => {
      const onSwitchSibling = vi.fn();
      render(
        <FilePreviewModal
          filePath="docs/114-feature/plan.md"
          content="# Plan"
          fileType="markdown"
          siblings={siblings}
          onSwitchSibling={onSwitchSibling}
          onClose={() => {}}
        />,
      );
      fireEvent.click(screen.getByRole("tab", { name: "Checklist" }));
      expect(onSwitchSibling).toHaveBeenCalledExactlyOnceWith("docs/114-feature/checklist.md");
    });

    it("does not call onSwitchSibling when the active tab is clicked", () => {
      const onSwitchSibling = vi.fn();
      render(
        <FilePreviewModal
          filePath="docs/114-feature/plan.md"
          content="# Plan"
          fileType="markdown"
          siblings={siblings}
          onSwitchSibling={onSwitchSibling}
          onClose={() => {}}
        />,
      );
      fireEvent.click(screen.getByRole("tab", { name: "Plan" }));
      expect(onSwitchSibling).not.toHaveBeenCalled();
    });
  });

});
