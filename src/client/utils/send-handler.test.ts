import { describe, it, expect, beforeEach, vi } from "vitest";
import { runSend, type SendDeps } from "./send-handler.js";
import { useSessionStore } from "../stores/session-store.js";
import { useSettingsStore } from "../stores/settings-store.js";
import { usePrStore } from "../stores/pr-store.js";
import { useFileStore } from "../stores/file-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { draftKeyOf, newSessionDraftKey, transcriptOrigin } from "../voice/draft-transcripts.js";
import type { SendPayload } from "../components/MessageInput/MessageInput.js";
import { REVIEW_NEEDS_SUB_AGENTS } from "./review-command.js";

function deps(over: Partial<SendDeps> = {}): SendDeps {
  return {
    send: vi.fn().mockReturnValue(true),
    requestPermission: vi.fn(),
    disableAutoFix: vi.fn(),
    navigate: vi.fn(),
    isNewSessionRoute: false,
    ...over,
  };
}

function payload(over: Partial<SendPayload> = {}): SendPayload {
  return { text: "", uploadRefs: [], uploads: [], deferredFiles: [], ...over };
}

function framesFrom(d: SendDeps): Record<string, unknown>[] {
  return (d.send as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(
    (c) => c[0] as Record<string, unknown>,
  );
}

beforeEach(() => {

  useSessionStore.setState({
    sessionId: "s1",
    isLoading: false,
    messages: [],
    pendingIssueRef: undefined,
    pendingWsMessage: undefined,
    activity: undefined,
    activeRunnerSessions: new Set<string>(),
    pendingCompactAfterMerge: {},
  });
  useSettingsStore.setState({ pendingFiles: [], enableSubAgents: true });
  useFileStore.setState({ previewFile: null, sessionUploads: [] });
  useUiStore.setState({ toast: null });
});

describe("a /goal command starts no turn (docs/154 req 4)", () => {
  const codex = {
    id: "codex" as const,
    name: "Codex",
    installed: true,
    hasRunnableModels: true,
    models: [],
    supportsReview: true,
    supportsGoals: true,
  };

  it("sends a bare frame with no bubble and no spinner", () => {
    useUiStore.setState({ agentList: [codex], activeAgentId: "codex" });
    const d = deps();

    expect(runSend(d, payload({ text: "/goal clear" }))).toBe(true);
    expect(framesFrom(d)).toEqual([{ type: "send_message", text: "/goal clear", sessionId: "s1" }]);
    expect(useSessionStore.getState().messages).toEqual([]);
    expect(useSessionStore.getState().isLoading).toBe(false);
  });

  // docs/298 — Grok's set runs its planner, so a real turn follows and needs its bubble.
  it("keeps the bubble and spinner for an action the agent runs in a turn", () => {
    useUiStore.setState({
      agentList: [{ ...codex, id: "grok", goalActions: { get: "control", set: "turn" } }],
      activeAgentId: "grok",
    });
    const d = deps();

    runSend(d, payload({ text: "/goal ship it" }));
    expect(useSessionStore.getState().messages).toHaveLength(1);
    expect(useSessionStore.getState().isLoading).toBe(true);
  });

  // An action the agent refuses is answered with a notice, so no turn follows that either.
  it("sends a bare frame for an action the agent refuses", () => {
    useUiStore.setState({
      agentList: [{ ...codex, id: "grok", goalActions: { get: "control", set: "turn" } }],
      activeAgentId: "grok",
    });
    const d = deps();

    expect(runSend(d, payload({ text: "/goal pause" }))).toBe(true);
    expect(framesFrom(d)).toEqual([{ type: "send_message", text: "/goal pause", sessionId: "s1" }]);
    expect(useSessionStore.getState().messages).toEqual([]);
  });

  it("is an ordinary message when the agent has no goals", () => {
    useUiStore.setState({ agentList: [{ ...codex, id: "claude", supportsGoals: false }], activeAgentId: "claude" });
    const d = deps();

    runSend(d, payload({ text: "/goal clear" }));
    expect(useSessionStore.getState().messages).toHaveLength(1);
    expect(useSessionStore.getState().isLoading).toBe(true);
  });

  // docs/297 — on Claude Code `/goal <objective>` makes the CLI start working, so
  // it is a turn and needs the bubble and the spinner.
  it("keeps the bubble for an action the harness answers with a turn", () => {
    const claude = {
      ...codex,
      id: "claude",
      goalActions: { get: "control", clear: "control", set: "turn" } as const,
    };
    useUiStore.setState({ agentList: [claude], activeAgentId: "claude" });

    const setSend = deps();
    runSend(setSend, payload({ text: "/goal the suite is green" }));
    expect(useSessionStore.getState().messages).toHaveLength(1);
    expect(useSessionStore.getState().isLoading).toBe(true);

    useSessionStore.setState({ messages: [], isLoading: false });
    const clearSend = deps();
    expect(runSend(clearSend, payload({ text: "/goal clear" }))).toBe(true);
    expect(useSessionStore.getState().messages).toEqual([]);
    expect(useSessionStore.getState().isLoading).toBe(false);
  });
});

describe("a refused /review dispatches nothing and says so (docs/293 req 4)", () => {
  it("refuses with no session", () => {
    useSessionStore.setState({ sessionId: undefined });
    const d = deps();

    expect(runSend(d, payload({ text: "/review src/a.ts" }))).toBe(false);
    expect(d.send).not.toHaveBeenCalled();
    expect(useUiStore.getState().toast?.message).toMatch(/Start a session/);
  });

  it("refuses while a turn is running", () => {
    useSessionStore.setState({ isLoading: true });
    const d = deps();

    expect(runSend(d, payload({ text: "/review src/a.ts" }))).toBe(false);
    expect(d.send).not.toHaveBeenCalled();
    expect(useUiStore.getState().toast?.message).toMatch(/Wait for the current turn/);
  });

  it("refuses with no target file", () => {
    const d = deps();

    expect(runSend(d, payload({ text: "/review" }))).toBe(false);
    expect(d.send).not.toHaveBeenCalled();
    expect(useUiStore.getState().toast?.message).toMatch(/needs a file/);
  });

  it("refuses while sub-agents are off (planning#571)", () => {
    // The brokered reviewer is the only path left, and `shipit agent run`
    // refuses without this setting — so the turn would fail after spending it.
    useFileStore.setState({ previewFile: "src/a.ts" });
    useSettingsStore.setState({ enableSubAgents: false });
    const d = deps();

    expect(runSend(d, payload({ text: "/review" }))).toBe(false);
    expect(d.send).not.toHaveBeenCalled();
    expect(useUiStore.getState().toast?.message).toBe(REVIEW_NEEDS_SUB_AGENTS);
  });

  it("keeps the @-mentioned files a refusal did not send", () => {

    useSettingsStore.setState({ pendingFiles: [{ path: "src/a.ts" }] });
    const d = deps();

    expect(runSend(d, payload({ text: "/review" }))).toBe(false);
    expect(useSettingsStore.getState().pendingFiles).toEqual([{ path: "src/a.ts" }]);
  });
});

describe("an accepted /review carries its attachments and cleans up after itself", () => {
  it("puts the uploads and the @-mentioned files on the wire", () => {

    useFileStore.setState({ previewFile: "src/a.ts" });
    useSettingsStore.setState({ pendingFiles: [{ path: "src/b.ts" }] });
    const d = deps();

    expect(
      runSend(
        d,
        payload({
          text: "/review",
          uploadRefs: [{ path: "/uploads/notes.txt", type: "upload" }],
        }),
      ),
    ).toBe(true);

    const [frame] = framesFrom(d);
    expect(frame.uploads).toEqual([{ path: "/uploads/notes.txt", type: "upload" }]);
    expect(frame.files).toEqual([{ path: "src/b.ts" }]);
    expect(frame.text).toMatch(/^Review src\/a\.ts\./);

    expect(useSettingsStore.getState().pendingFiles).toEqual([]);
    expect(useFileStore.getState().previewFile).toBeNull();
  });

  it("carries the user's post-merge untick (docs/218, docs/295)", () => {
    // Read from the store, not from the payload: the composer and the sender
    // share one authority, so the control cannot display one thing and the
    // frame carry another.
    usePrStore.getState().setMergeContinueOptOut("s1", "reset", true);
    // A compaction untick whose write has not landed yet; a saved one the server reads itself.
    useSessionStore.setState({ pendingCompactAfterMerge: { s1: false } });
    useFileStore.setState({ previewFile: "src/a.ts" });
    const d = deps();

    runSend(d, payload({ text: "/review" }));

    const [frame] = framesFrom(d);
    expect(frame.resetMergedBranch).toBe(false);
    expect(frame.compactContext).toBe(false);
    // The reset untick is spent, so it governs that message only (docs/218); the
    // compaction choice is kept for the session (docs/295 req 5).
    expect(usePrStore.getState().mergeContinueOptOutBySession.s1).toEqual({});
    expect(useSessionStore.getState().pendingCompactAfterMerge.s1).toBe(false);
  });

  it("leaves the tick boxes off the frame when the user unticked nothing", () => {

    useFileStore.setState({ previewFile: "src/a.ts" });
    const d = deps();

    runSend(d, payload({ text: "/review" }));

    const [frame] = framesFrom(d);
    expect("resetMergedBranch" in frame).toBe(false);
    expect("compactContext" in frame).toBe(false);
  });

  it("graduates the URL only once the send has gone out", () => {

    useFileStore.setState({ previewFile: "src/a.ts" });
    let navigatedBeforeDispatch: boolean | undefined;
    const navigate = vi.fn();
    const d = deps({
      isNewSessionRoute: true,
      navigate,
      send: vi.fn(() => {
        navigatedBeforeDispatch = navigate.mock.calls.length > 0;
        return true;
      }),
    });

    expect(runSend(d, payload({ text: "/review" }))).toBe(true);
    expect(navigatedBeforeDispatch).toBe(false);
    expect(navigate).toHaveBeenCalledWith("/session/s1", { replace: true });
  });
});

describe("a /review whose frame never left the browser is a refusal too", () => {
  it("reports the refusal instead of clearing", () => {
    useFileStore.setState({ previewFile: "src/a.ts" });
    const d = deps({ send: vi.fn().mockReturnValue(false) });

    expect(runSend(d, payload({ text: "/review" }))).toBe(false);
  });

  it("leaves the preview target intact, so the retry it asks for can work", () => {
    useFileStore.setState({ previewFile: "src/a.ts" });
    const d = deps({ send: vi.fn().mockReturnValue(false) });

    runSend(d, payload({ text: "/review" }));

    expect(useFileStore.getState().previewFile).toBe("src/a.ts");
  });

  it("does not graduate the URL, which would swap the composer's draft key", () => {
    useFileStore.setState({ previewFile: "src/a.ts" });
    const d = deps({ send: vi.fn().mockReturnValue(false), isNewSessionRoute: true });

    runSend(d, payload({ text: "/review" }));

    expect(d.navigate).not.toHaveBeenCalled();
  });

  it("keeps the @-mentioned files it did not send", () => {
    useFileStore.setState({ previewFile: "src/a.ts" });
    useSettingsStore.setState({ pendingFiles: [{ path: "src/b.ts" }] });
    const d = deps({ send: vi.fn().mockReturnValue(false) });

    runSend(d, payload({ text: "/review" }));

    expect(useSettingsStore.getState().pendingFiles).toEqual([{ path: "src/b.ts" }]);
  });
});

describe("dictation that is still running when a new-session draft is sent", () => {
  const onNewRoute = () => deps({ isNewSessionRoute: true, newSessionRepoSlug: "org/repo" });

  it("follows the draft into the session that the send opens", () => {
    const recording = transcriptOrigin(newSessionDraftKey("org/repo"));
    runSend(onNewRoute(), payload({ text: "hello" }));
    expect(draftKeyOf(recording)).toBe("s1");
    expect(draftKeyOf(transcriptOrigin(newSessionDraftKey("org/repo")))).toBe("new:org/repo");
  });

  it("stays in the draft after a goal command, which opens no session", () => {
    useUiStore.setState({
      agentList: [{ id: "codex", name: "Codex", installed: true, hasRunnableModels: true, models: [], supportsReview: true, supportsGoals: true }],
      activeAgentId: "codex",
    });
    const recording = transcriptOrigin(newSessionDraftKey("org/repo"));
    runSend(onNewRoute(), payload({ text: "/goal clear" }));
    expect(draftKeyOf(recording)).toBe("new:org/repo");
  });
});

describe("an ordinary send", () => {
  it("carries the plan's attachments on the frame", () => {

    useSettingsStore.setState({ pendingFiles: [{ path: "src/b.ts" }] });
    const d = deps();

    expect(
      runSend(
        d,
        payload({
          text: "look at this",
          uploadRefs: [{ path: "/uploads/notes.txt", type: "upload" }],
        }),
      ),
    ).toBe(true);

    const [frame] = framesFrom(d);
    expect(frame.text).toBe("look at this");
    expect(frame.sessionId).toBe("s1");
    expect(frame.uploads).toEqual([{ path: "/uploads/notes.txt", type: "upload" }]);
    expect(frame.files).toEqual([{ path: "src/b.ts" }]);
    expect(useSettingsStore.getState().pendingFiles).toEqual([]);
  });

  it("is accepted even when the socket refuses it, because the frame is stashed", () => {
    const d = deps({ send: vi.fn().mockReturnValue(false) });

    expect(runSend(d, payload({ text: "hello" }))).toBe(true);
    expect(useSessionStore.getState().pendingWsMessage).toMatchObject({ text: "hello" });
  });
});

describe("/compact carries nothing and takes nothing away (docs/294 reqs 5-6)", () => {
  it("sends no attachments and leaves the @-mentioned files attached", () => {
    useSettingsStore.setState({ pendingFiles: [{ path: "src/b.ts" }] });
    const d = deps();

    expect(
      runSend(
        d,
        payload({
          text: "/compact",
          uploadRefs: [{ path: "/uploads/notes.txt", type: "upload" }],
        }),
      ),
    ).toBe(true);

    const [frame] = framesFrom(d);
    expect(frame.text).toBe("/compact");
    expect(frame).not.toHaveProperty("uploads");
    expect(frame).not.toHaveProperty("files");

    expect(useSettingsStore.getState().pendingFiles).toEqual([{ path: "src/b.ts" }]);
  });
});

describe("an ordinary send with no session at all", () => {
  it("reports acceptance and shows the user what it carried", () => {

    useSessionStore.setState({ sessionId: undefined });
    useSettingsStore.setState({ pendingFiles: [{ path: "src/b.ts" }] });
    const d = deps();

    expect(runSend(d, payload({ text: "hello" }))).toBe(true);
    expect(d.send).not.toHaveBeenCalled();
    expect(useSessionStore.getState().messages.at(-1)).toMatchObject({
      role: "user",
      text: "hello",
      files: [{ path: "src/b.ts", contentPreview: "" }],
    });
    expect(useSettingsStore.getState().pendingFiles).toEqual([]);
  });
});
