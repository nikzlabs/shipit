import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { QuickCaptureOverlay } from "./QuickCaptureOverlay.js";
import type { MessageInput } from "./MessageInput.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu.js";
import { useUiStore } from "../stores/ui-store.js";
import { useRepoStore } from "../stores/repo-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useSettingsStore } from "../stores/settings-store.js";
import type { SessionInfo } from "../../server/shared/types.js";
import type { RepoInfo } from "../../server/shared/types.js";

const startQuickSessionMock = vi.hoisted(() => vi.fn());
type MessageInputProps = ComponentProps<typeof MessageInput>;
let lastMessageInputProps: MessageInputProps | undefined;

vi.mock("../stores/actions/session-actions.js", () => ({
  startQuickSessionInBackground: startQuickSessionMock,
}));

vi.mock("./MessageInput.js", () => ({
  MessageInput: (props: MessageInputProps) => {
    lastMessageInputProps = props;
    return (
      <div data-testid="message-input" data-surface={props.surface} data-disabled={String(props.disabled)}>
        <button
          onClick={() => props.onSend({ text: "captured prompt", uploadRefs: [], uploads: [], deferredFiles: [] })}
        >
          Send mock
        </button>
        <button
          onClick={() =>
            props.onSend({
              text: "with file",
              uploadRefs: [],
              uploads: [],
              deferredFiles: [new File(["hi"], "note.txt", { type: "text/plain" })],
            })
          }
        >
          Send mock with file
        </button>
      </div>
    );
  },
}));

function session(id: string, remoteUrl: string): SessionInfo {
  return {
    id,
    title: id,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: "2026-01-01T00:00:00.000Z",
    remoteUrl,
  };
}

function repo(url: string, status: RepoInfo["status"] = "ready"): RepoInfo {
  return {
    url,
    status,
    addedAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: "2026-01-01T00:00:00.000Z",
  };
}

function openOverlay() {
  useUiStore.setState({ quickCaptureOpen: true, bootstrapLoaded: true });
}

/**
 * Closes the overlay the way the user does — from inside it. The real overlay
 * takes focus on opening (its own composer autofocuses); `MessageInput` is
 * mocked here, so the focus move has to be made by hand, or a restore-focus
 * guard passes on focus that never left.
 */
function dismiss() {
  const close = screen.getByRole("button", { name: "Close quick capture" });
  close.focus();
  fireEvent.click(close);
}

const LAST_QUICK_SESSION_REPO_KEY = "shipit-last-quick-session-repo";

describe("QuickCaptureOverlay — Escape", () => {
  afterEach(() => {
    cleanup();
    useUiStore.setState({ quickCaptureOpen: false });
  });

  it("closes only an open menu, and then the overlay", async () => {
    openOverlay();
    render(
      <>
        <QuickCaptureOverlay onAddRepo={vi.fn()} />
        <DropdownMenu>
          <DropdownMenuTrigger>Model</DropdownMenuTrigger>
          <DropdownMenuContent><DropdownMenuItem>One</DropdownMenuItem></DropdownMenuContent>
        </DropdownMenu>
      </>,
    );
    fireEvent.keyDown(screen.getByText("Model"), { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("menuitem", { name: "One" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menuitem")).toBeNull());
    expect(useUiStore.getState().quickCaptureOpen).toBe(true);

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useUiStore.getState().quickCaptureOpen).toBe(false);
  });
});

describe("QuickCaptureOverlay", () => {
  beforeEach(() => {

    localStorage.removeItem(LAST_QUICK_SESSION_REPO_KEY);
    localStorage.removeItem("vibe-agent-id");
    localStorage.removeItem("vibe-model-id");
    startQuickSessionMock.mockReset();
    lastMessageInputProps = undefined;
    useUiStore.setState({
      quickCaptureOpen: false,
      bootstrapLoaded: false,
      toast: null,
      agentList: [{
        id: "claude",
        name: "Claude",
        installed: true,
        hasRunnableModels: true,
        models: [],
        supportsReview: true,
      }],
      modelInfo: null,
    });
    useRepoStore.setState({
      repos: [],
      activeRepoUrl: undefined,
    });
    useSessionStore.setState({
      sessionId: undefined,
      sessions: [],
    });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 0;
    });
  });

  afterEach(() => {
    cleanup();
    localStorage.removeItem(LAST_QUICK_SESSION_REPO_KEY);
    vi.restoreAllMocks();
    useUiStore.setState({ quickCaptureOpen: false, bootstrapLoaded: false, toast: null });
    useRepoStore.setState({ repos: [], activeRepoUrl: undefined });
    useSessionStore.setState({ sessionId: undefined, sessions: [] });
  });

  it("refuses a capture with no repo, and reports the refusal", () => {
    openOverlay();
    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);

    let outcome: boolean | undefined;
    act(() => {
      outcome = lastMessageInputProps!.onSend({
        text: "with file",
        uploadRefs: [],
        uploads: [],
        deferredFiles: [new File(["hi"], "note.txt", { type: "text/plain" })],
      });
    });

    expect(outcome).toBe(false);
    expect(startQuickSessionMock).not.toHaveBeenCalled();
    expect(screen.getByText("Add a repo first.")).toBeInTheDocument();
  });

  it("accepts one once a repo is there", () => {

    useRepoStore.setState({
      repos: [repo("https://github.com/acme/a.git")],
      activeRepoUrl: "https://github.com/acme/a.git",
    });
    openOverlay();
    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);

    let outcome: boolean | undefined;
    act(() => {
      outcome = lastMessageInputProps!.onSend({
        text: "with file",
        uploadRefs: [],
        uploads: [],
        deferredFiles: [new File(["hi"], "note.txt", { type: "text/plain" })],
      });
    });

    expect(outcome).toBe(true);
    expect(startQuickSessionMock).toHaveBeenCalled();
  });

  it("renders MessageInput with the overlay surface and falls back to the active session repo when no quick session has run", () => {
    const activeUrl = "https://github.com/acme/active.git";
    useRepoStore.setState({
      repos: [
        repo(activeUrl),
        repo("https://github.com/acme/other.git"),
      ],
      activeRepoUrl: "https://github.com/acme/other.git",
    });
    useSessionStore.setState({
      sessionId: "s1",
      sessions: [session("s1", activeUrl)],
    });
    openOverlay();

    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);

    expect(screen.getByRole("dialog", { name: "Quick capture" })).toBeInTheDocument();
    expect(screen.getByTestId("message-input")).toHaveAttribute("data-surface", "overlay");
    expect(screen.getByRole("combobox")).toHaveValue(activeUrl);
    expect(lastMessageInputProps?.surface).toBe("overlay");
    expect(lastMessageInputProps?.hasActiveSession).toBe(false);
  });

  it("defaults to the last quick session's repo, not the repo of the current session", () => {

    const currentUrl = "https://github.com/acme/product.git";
    const lastQuickUrl = "https://github.com/acme/shipit.git";
    localStorage.setItem(LAST_QUICK_SESSION_REPO_KEY, lastQuickUrl);
    useRepoStore.setState({
      repos: [repo(currentUrl), repo(lastQuickUrl)],
      activeRepoUrl: currentUrl,
    });
    useSessionStore.setState({ sessionId: "s1", sessions: [session("s1", currentUrl)] });
    openOverlay();

    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);

    expect(screen.getByRole("combobox")).toHaveValue(lastQuickUrl);
    fireEvent.click(screen.getByRole("button", { name: "Send mock" }));
    expect(startQuickSessionMock.mock.calls[0][0]).toMatchObject({ repoUrl: lastQuickUrl });
  });

  it.each([["plan", "plan"], ["guarded", "guarded"], ["auto", undefined]] as const)("starts the session in the mode the composer shows: %s", (mode, sent) => {
    const url = "https://github.com/acme/a.git";
    useRepoStore.setState({ repos: [repo(url)], activeRepoUrl: url });
    useSettingsStore.setState({ permissionMode: mode });
    openOverlay();
    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Send mock" }));
    useSettingsStore.setState({ permissionMode: "auto" });
    expect(startQuickSessionMock.mock.calls[0][0].permissionMode).toBe(sent);
  });

  it("falls back to the current context when the remembered repo is no longer available", () => {
    const currentUrl = "https://github.com/acme/product.git";
    localStorage.setItem(LAST_QUICK_SESSION_REPO_KEY, "https://github.com/acme/removed.git");
    useRepoStore.setState({ repos: [repo(currentUrl)], activeRepoUrl: currentUrl });
    useSessionStore.setState({ sessionId: "s1", sessions: [session("s1", currentUrl)] });
    openOverlay();

    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);

    expect(screen.getByRole("combobox")).toHaveValue(currentUrl);
  });

  it("remembers the repo it sent to, so the next capture opens on it", () => {
    const currentUrl = "https://github.com/acme/product.git";
    const otherUrl = "https://github.com/acme/shipit.git";
    useRepoStore.setState({ repos: [repo(currentUrl), repo(otherUrl)], activeRepoUrl: currentUrl });
    useSessionStore.setState({ sessionId: "s1", sessions: [session("s1", currentUrl)] });
    openOverlay();

    const { rerender } = render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: otherUrl } });
    fireEvent.click(screen.getByRole("button", { name: "Send mock" }));

    expect(localStorage.getItem(LAST_QUICK_SESSION_REPO_KEY)).toBe(otherUrl);

    openOverlay();
    rerender(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    expect(screen.getByRole("combobox")).toHaveValue(otherUrl);
  });

  it("resets the repo selector to the current session repo each time the overlay opens", () => {
    const firstUrl = "https://github.com/acme/first.git";
    const secondUrl = "https://github.com/acme/second.git";
    useRepoStore.setState({
      repos: [repo(firstUrl), repo(secondUrl)],
      activeRepoUrl: firstUrl,
    });
    useSessionStore.setState({
      sessionId: "s1",
      sessions: [session("s1", firstUrl), session("s2", secondUrl)],
    });
    openOverlay();

    const { rerender } = render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: secondUrl } });
    expect(screen.getByRole("combobox")).toHaveValue(secondUrl);

    useUiStore.setState({ quickCaptureOpen: false });
    rerender(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    openOverlay();
    rerender(<QuickCaptureOverlay onAddRepo={vi.fn()} />);

    expect(screen.getByRole("combobox")).toHaveValue(firstUrl);
  });

  it("shows a loading state and disables input until bootstrap has loaded", () => {
    useUiStore.setState({ quickCaptureOpen: true, bootstrapLoaded: false });

    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);

    expect(screen.getByText("Loading repos")).toBeInTheDocument();
    expect(screen.getByTestId("message-input")).toHaveAttribute("data-disabled", "true");
  });

  it("opens the add-repo flow when no repo exists", () => {
    const onAddRepo = vi.fn();
    openOverlay();

    render(<QuickCaptureOverlay onAddRepo={onAddRepo} />);
    fireEvent.click(screen.getByRole("button", { name: "Add a repo first" }));

    expect(onAddRepo).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().quickCaptureOpen).toBe(false);
  });

  it("delegates to the background start helper and closes immediately, staying on the current session (docs/205)", async () => {
    useRepoStore.setState({
      repos: [repo("https://github.com/acme/app.git")],
      activeRepoUrl: "https://github.com/acme/app.git",
    });
    useSessionStore.setState({ sessionId: "current", sessions: [session("current", "https://github.com/acme/app.git")] });
    openOverlay();

    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Send mock" }));

    expect(useUiStore.getState().quickCaptureOpen).toBe(false);
    expect(useSessionStore.getState().sessionId).toBe("current");
    expect(startQuickSessionMock).toHaveBeenCalledWith(
      {
        repoUrl: "https://github.com/acme/app.git",
        initialPrompt: "captured prompt",
        agent: "claude",
      },
      expect.any(Function),
    );
  });

  it("passes an onCreated callback that notifies onSessionCreated so the app can graduate the URL", () => {
    useRepoStore.setState({
      repos: [repo("https://github.com/acme/app.git")],
      activeRepoUrl: "https://github.com/acme/app.git",
    });
    const created = session("graduated", "https://github.com/acme/app.git");
    const onSessionCreated = vi.fn();
    openOverlay();

    render(<QuickCaptureOverlay onAddRepo={vi.fn()} onSessionCreated={onSessionCreated} />);
    fireEvent.click(screen.getByRole("button", { name: "Send mock" }));

    const onCreated = startQuickSessionMock.mock.calls[0][1] as (s: SessionInfo) => void;
    onCreated(created);
    expect(onSessionCreated).toHaveBeenCalledWith(created);
  });

  it("derives the sent agent from the saved model, ignoring a stale vibe-agent-id", async () => {
    localStorage.setItem("vibe-agent-id", "codex");
    localStorage.setItem("vibe-model-id", "claude-opus-4-8");
    useUiStore.setState({
      agentList: [
        { id: "claude", name: "Claude", installed: true, hasRunnableModels: true, models: ["sonnet", "haiku", "claude-opus-4-8"], supportsReview: true },
        { id: "codex", name: "Codex", installed: true, hasRunnableModels: true, models: ["gpt-6.1-sol", "gpt-6-astra"], supportsReview: true },
      ],
    });
    useRepoStore.setState({
      repos: [repo("https://github.com/acme/app.git")],
      activeRepoUrl: "https://github.com/acme/app.git",
    });
    openOverlay();

    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Send mock" }));

    expect(startQuickSessionMock).toHaveBeenCalledWith(
      {
        repoUrl: "https://github.com/acme/app.git",
        initialPrompt: "captured prompt",
        agent: "claude",
        model: "claude-opus-4-8",
      },
      expect.any(Function),
    );

    expect(lastMessageInputProps?.activeAgentId).toBe("claude");

    localStorage.removeItem("vibe-agent-id");
    localStorage.removeItem("vibe-model-id");
  });

  it("moves the model onto a picked harness, so the pick is not a no-op", () => {

    localStorage.setItem("vibe-agent-id", "claude");
    localStorage.setItem("vibe-model-id", "claude-opus-4-8");
    useUiStore.setState({
      agentList: [
        { id: "claude", name: "Claude", installed: true, hasRunnableModels: true, models: ["claude-opus-4-8"], supportsReview: true },
        { id: "codex", name: "Codex", installed: true, hasRunnableModels: true, models: ["gpt-6.1-sol", "gpt-6-astra"], supportsReview: true },
      ],
    });
    useRepoStore.setState({
      repos: [repo("https://github.com/acme/app.git")],
      activeRepoUrl: "https://github.com/acme/app.git",
    });
    openOverlay();

    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    expect(lastMessageInputProps?.activeAgentId).toBe("claude");

    act(() => lastMessageInputProps?.onAgentChange?.("codex"));

    expect(lastMessageInputProps?.activeAgentId).toBe("codex");
    fireEvent.click(screen.getByRole("button", { name: "Send mock" }));
    expect(startQuickSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ agent: "codex", model: "gpt-6.1-sol" }),
      expect.any(Function),
    );

    localStorage.removeItem("vibe-agent-id");
    localStorage.removeItem("vibe-model-id");
  });

  it("keeps the model across a harness switch when the new harness runs it", () => {

    localStorage.setItem("vibe-agent-id", "claude");
    localStorage.setItem("vibe-model-id", "deepseek-v4-flash");
    useUiStore.setState({
      agentList: [
        { id: "claude", name: "Claude", installed: true, hasRunnableModels: true, models: ["claude-opus-4-8", "deepseek-v4-flash"], supportsReview: true },
        { id: "codex", name: "Codex", installed: true, hasRunnableModels: true, models: ["gpt-6.1-sol", "deepseek-v4-flash"], supportsReview: true },
      ],
    });
    useRepoStore.setState({
      repos: [repo("https://github.com/acme/app.git")],
      activeRepoUrl: "https://github.com/acme/app.git",
    });
    openOverlay();

    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    act(() => lastMessageInputProps?.onAgentChange?.("codex"));

    expect(lastMessageInputProps?.activeAgentId).toBe("codex");
    fireEvent.click(screen.getByRole("button", { name: "Send mock" }));
    expect(startQuickSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ agent: "codex", model: "deepseek-v4-flash" }),
      expect.any(Function),
    );

    localStorage.removeItem("vibe-agent-id");
    localStorage.removeItem("vibe-model-id");
  });

  it("creates with the ROLE's model and level, even after the role is taken back off", () => {
    // The server applies the role over these params, so a wrong value shows only once the
    // role is removed.
    localStorage.setItem("vibe-agent-id", "claude");
    localStorage.setItem("vibe-model-id", "claude-opus-4-8");
    useSettingsStore.setState({
      roles: [
        {
          name: "triage",
          params: {
            kind: "pinned",
            harnessId: "codex",
            serviceId: "openai",
            billingMode: "sub",
            modelId: "gpt-6.1-sol",
            reasoningEffort: "low",
          },
          reserved: false,
          resolved: {
            harnessId: "codex",
            harnessName: "Codex",
            serviceId: "openai",
            billingMode: "sub",
            serviceName: "OpenAI",
            modelId: "gpt-6.1-sol",
            label: "GPT-5.6 Sol",
            reasoningEffort: "low",
          },
        },
      ],
    } as never);
    useUiStore.setState({
      agentList: [
        { id: "claude", name: "Claude", installed: true, hasRunnableModels: true, models: ["claude-opus-4-8"], supportsReview: true },
        { id: "codex", name: "Codex", installed: true, hasRunnableModels: true, models: ["gpt-6.1-sol"], supportsReview: true },
      ],
    });
    useRepoStore.setState({
      repos: [repo("https://github.com/acme/app.git")],
      activeRepoUrl: "https://github.com/acme/app.git",
    });
    openOverlay();

    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    act(() => lastMessageInputProps?.onReasoningChange?.("max"));
    act(() => lastMessageInputProps?.onRoleChange?.("triage"));
    // req 18 — "No role" leaves the parameters where the role put them.
    act(() => lastMessageInputProps?.onRoleChange?.(undefined));

    fireEvent.click(screen.getByRole("button", { name: "Send mock" }));
    expect(startQuickSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ agent: "codex", model: "gpt-6.1-sol", reasoning: "low" }),
      expect.any(Function),
    );

    localStorage.removeItem("shipit-role-name");
    localStorage.removeItem("shipit-reasoning-by-agent");
  });

  it("forwards the active agent's saved reasoning seed as the creation param (docs/217)", () => {
    localStorage.setItem("shipit-reasoning-by-agent", JSON.stringify({ claude: "high" }));
    useRepoStore.setState({
      repos: [repo("https://github.com/acme/app.git")],
      activeRepoUrl: "https://github.com/acme/app.git",
    });
    openOverlay();

    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Send mock" }));

    const callArgs = startQuickSessionMock.mock.calls[0][0] as Record<string, unknown>;
    expect(callArgs.reasoning).toBe("high");

    localStorage.removeItem("shipit-reasoning-by-agent");
  });

  it("forwards attached files to the background start helper", () => {
    useRepoStore.setState({
      repos: [repo("https://github.com/acme/app.git")],
      activeRepoUrl: "https://github.com/acme/app.git",
    });
    openOverlay();

    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Send mock with file" }));

    expect(startQuickSessionMock).toHaveBeenCalledTimes(1);
    const callArgs = startQuickSessionMock.mock.calls[0][0] as {
      repoUrl: string;
      initialPrompt: string;
      agent: string;
      files: File[];
    };
    expect(callArgs.repoUrl).toBe("https://github.com/acme/app.git");
    expect(callArgs.initialPrompt).toBe("with file");
    expect(callArgs.agent).toBe("claude");
    expect(callArgs.files).toHaveLength(1);
    expect(callArgs.files[0].name).toBe("note.txt");
  });

  it("auto-merge checkbox defaults off and is not sent when unchecked (docs/175)", async () => {
    useRepoStore.setState({
      repos: [repo("https://github.com/acme/app.git")],
      activeRepoUrl: "https://github.com/acme/app.git",
    });
    openOverlay();

    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    const checkbox = screen.getByRole("checkbox", { name: /auto-merge/i });
    expect(checkbox).not.toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Send mock" }));
    expect(startQuickSessionMock).toHaveBeenCalledTimes(1);
    const callArgs = startQuickSessionMock.mock.calls[0][0] as Record<string, unknown>;
    expect(callArgs).not.toHaveProperty("armAutoMerge");
  });

  it("sends armAutoMerge:true only when the checkbox is checked, without persisting to localStorage (docs/175 decision #1)", async () => {
    useRepoStore.setState({
      repos: [repo("https://github.com/acme/app.git")],
      activeRepoUrl: "https://github.com/acme/app.git",
    });
    openOverlay();

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");

    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    const checkbox = screen.getByRole("checkbox", { name: /auto-merge/i });
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Send mock" }));
    expect(startQuickSessionMock).toHaveBeenCalledTimes(1);
    const callArgs = startQuickSessionMock.mock.calls[0][0] as Record<string, unknown>;
    expect(callArgs.armAutoMerge).toBe(true);

    // Decision #1: the toggle must never be persisted/remembered. Toggling and
    // submitting it must not read or write any auto-merge localStorage key.
    const touchedKeys = [
      ...setItemSpy.mock.calls.map((c) => c[0]),
      ...getItemSpy.mock.calls.map((c) => c[0]),
    ];
    expect(touchedKeys.some((k) => /auto.?merge/i.test(k))).toBe(false);
  });

  it("resets the auto-merge checkbox to off each time the overlay reopens (docs/175 decision #1)", () => {
    useRepoStore.setState({
      repos: [repo("https://github.com/acme/app.git")],
      activeRepoUrl: "https://github.com/acme/app.git",
    });
    openOverlay();

    const { rerender } = render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    fireEvent.click(screen.getByRole("checkbox", { name: /auto-merge/i }));
    expect(screen.getByRole("checkbox", { name: /auto-merge/i })).toBeChecked();

    useUiStore.setState({ quickCaptureOpen: false });
    rerender(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    openOverlay();
    rerender(<QuickCaptureOverlay onAddRepo={vi.fn()} />);

    expect(screen.getByRole("checkbox", { name: /auto-merge/i })).not.toBeChecked();
  });

  it("restores focus and selection to the chat textarea when dismissed", async () => {
    const textarea = document.createElement("textarea");
    textarea.value = "hello world";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.setSelectionRange(2, 7);
    openOverlay();

    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    dismiss();

    await waitFor(() => expect(document.activeElement).toBe(textarea));
    expect(textarea.selectionStart).toBe(2);
    expect(textarea.selectionEnd).toBe(7);
    textarea.remove();
  });

  it("restores focus to the transcript when dismissed, so the chat-search chord still fires", async () => {
    const transcript = document.createElement("div");
    transcript.setAttribute("data-chat-transcript", "");
    transcript.tabIndex = -1;
    document.body.appendChild(transcript);
    transcript.focus();
    openOverlay();

    render(<QuickCaptureOverlay onAddRepo={vi.fn()} />);
    dismiss();

    await waitFor(() => expect(document.activeElement).toBe(transcript));
    transcript.remove();
  });
});
