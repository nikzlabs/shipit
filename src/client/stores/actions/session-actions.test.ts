import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHeadlessSession, discardHeldFirstMessage, handleSessionResume, resetSessionState, resumeSessionInternal, startQuickSessionInBackground } from "./session-actions.js";
import { useSessionStore } from "../session-store.js";
import { useUiStore } from "../ui-store.js";
import { useIssuesStore } from "../issues-store.js";
import { usePluginReposStore } from "../plugin-repos-store.js";
import { useRepoStore } from "../repo-store.js";
import { useSettingsStore } from "../settings-store.js";
import type { SessionInfo } from "../../../server/shared/types.js";

function session(id: string, title = id): SessionInfo {
  return {
    id,
    title,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: "2026-01-01T00:00:00.000Z",
    remoteUrl: "https://github.com/acme/app.git",
  };
}

describe("createHeadlessSession", () => {
  beforeEach(() => {
    useSessionStore.setState({ sessions: [session("existing", "Existing")] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({ sessions: [], sessionId: undefined });
  });

  it("posts to the headless session route and prepends the returned session without navigating", async () => {
    const returned = session("quick-1", "Fix CI");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ session: returned }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await createHeadlessSession({
      repoUrl: "https://github.com/acme/app.git",
      initialPrompt: "fix CI",
      agent: "codex",
      model: "gpt-5.4",
    });

    expect(result).toEqual(returned);
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/headless", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        repoUrl: "https://github.com/acme/app.git",
        initialPrompt: "fix CI",
        agent: "codex",
        model: "gpt-5.4",
      }),
    });
    expect(useSessionStore.getState().sessions.map((s) => s.id)).toEqual(["quick-1", "existing"]);
    expect(useSessionStore.getState().sessionId).toBeUndefined();
  });

  it("replaces an existing copy of the returned session instead of duplicating it", async () => {
    useSessionStore.setState({ sessions: [session("quick-1", "Old"), session("existing", "Existing")] });
    const returned = session("quick-1", "Updated");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ session: returned }),
    }));

    await createHeadlessSession({
      repoUrl: "https://github.com/acme/app.git",
      initialPrompt: "try again",
    });

    expect(useSessionStore.getState().sessions).toEqual([returned, session("existing", "Existing")]);
  });

  it("throws the server-provided error message", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: "Something went wrong starting the session." }),
    }));

    await expect(createHeadlessSession({
      repoUrl: "https://github.com/acme/app.git",
      initialPrompt: "one more",
    })).rejects.toThrow("Something went wrong starting the session.");
  });
});

describe("startQuickSessionInBackground (docs/205)", () => {
  beforeEach(() => {
    useSessionStore.setState({ sessions: [] });
    useUiStore.setState({ toast: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({ sessions: [], sessionId: undefined });
    useUiStore.setState({ toast: null });
  });

  it("creates the session, notifies onCreated, and shows no toast on success", async () => {
    const returned = session("quick-bg", "Background");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ session: returned }),
    }));
    const onCreated = vi.fn();

    startQuickSessionInBackground(
      { repoUrl: "https://github.com/acme/app.git", initialPrompt: "go" },
      onCreated,
    );

    await vi.waitFor(() => expect(onCreated).toHaveBeenCalledWith(returned));
    expect(useSessionStore.getState().sessions.map((s) => s.id)).toContain("quick-bg");
    expect(useUiStore.getState().toast).toBeNull();
  });

  it("surfaces a failure as an error toast and does not call onCreated", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: "Boom." }),
    }));
    const onCreated = vi.fn();

    startQuickSessionInBackground(
      { repoUrl: "https://github.com/acme/app.git", initialPrompt: "go" },
      onCreated,
    );

    await vi.waitFor(() => {
      const toast = useUiStore.getState().toast;
      expect(toast?.message).toBe("Boom.");
      expect(toast?.variant).toBe("error");
    });
    expect(onCreated).not.toHaveBeenCalled();
  });
});

describe("resumeSessionInternal", () => {
  afterEach(() => {
    useSessionStore.getState().reset();
    useSessionStore.setState({ sessionId: undefined });
  });

  it("clears the transient compacting flag so it doesn't bleed into the switched-to session", () => {

    useSessionStore.setState({ sessionId: "session-a", compacting: true });

    resumeSessionInternal("session-b");

    expect(useSessionStore.getState().sessionId).toBe("session-b");
    expect(useSessionStore.getState().compacting).toBe(false);
  });

  // `useMessageHandler` queues the attach-time `turn_snapshot` only while this flag is false,
  // so a carried-over `true` loses the running turn's tail.
  it("clears historyLoaded so the incoming session's attach snapshot is queued behind its history", () => {
    useSessionStore.setState({ sessionId: "session-a", historyLoaded: true });

    resumeSessionInternal("session-b");

    expect(useSessionStore.getState().historyLoaded).toBe(false);
  });

  // docs/330 — a Stop returns a message's uploads as file chips, which name the outgoing
  // session's files: sent from the incoming session, they would not resolve.
  it("drops the file chips of the outgoing session", () => {
    useSessionStore.setState({ sessionId: "session-a" });
    useSettingsStore.getState().addPendingFile("/uploads/shot.png");

    resumeSessionInternal("session-b");

    expect(useSettingsStore.getState().pendingFiles).toEqual([]);
  });

  it("brings the file chips back with their session, without the removed and the sent ones", () => {
    const settings = () => useSettingsStore.getState();
    settings().reset();
    useSessionStore.setState({ sessionId: "session-a" });
    settings().addPendingFile("src/a.ts");
    settings().addPendingFile("src/b.ts");
    settings().removePendingFile(0);

    resumeSessionInternal("session-b");
    settings().addPendingFile("README.md");
    resumeSessionInternal("session-a");
    expect(settings().pendingFiles).toEqual([{ path: "src/b.ts" }]);

    // A send clears the chips of the session on screen only.
    settings().clearPendingFiles();
    resumeSessionInternal("session-b");
    expect(settings().pendingFiles).toEqual([{ path: "README.md" }]);
    resumeSessionInternal("session-a");
    expect(settings().pendingFiles).toEqual([]);
  });

  it("does not give a claimed session the chips of a session that is still on screen", () => {
    const settings = () => useSettingsStore.getState();
    settings().reset();
    useSessionStore.setState({ sessionId: "session-b" });
    settings().addPendingFile("README.md");
    resumeSessionInternal("session-a");
    settings().addPendingFile("src/a.ts");

    // A claim that lands before the view has left session A.
    useSessionStore.getState().setSessionId("session-c");
    settings().restorePendingFiles("session-c");
    expect(settings().pendingFiles).toEqual([]);
    resumeSessionInternal("session-a");
    expect(settings().pendingFiles).toEqual([{ path: "src/a.ts" }]);
  });

  it("brings the file chips back after the new-session view, which clears the session id first", () => {
    const settings = () => useSettingsStore.getState();
    settings().reset();
    useSessionStore.setState({ sessionId: "session-a" });
    settings().addPendingFile("src/a.ts");

    useSessionStore.getState().setSessionId(undefined);
    resetSessionState();
    expect(settings().pendingFiles).toEqual([]);

    // A file added before the claim stays with the claimed session.
    settings().addPendingFile("src/new.ts");
    useSessionStore.getState().setSessionId("session-c");
    settings().restorePendingFiles("session-c");
    resumeSessionInternal("session-a");
    expect(settings().pendingFiles).toEqual([{ path: "src/a.ts" }]);
    resumeSessionInternal("session-c");
    expect(settings().pendingFiles).toEqual([{ path: "src/new.ts" }]);
  });

  it("resets the mobile panel to chat so a switch never lands on the previous session's workspace tab", () => {

    useSessionStore.setState({ sessionId: "session-a" });
    useUiStore.getState().setMobilePanel("preview");

    resumeSessionInternal("session-b");

    expect(useUiStore.getState().mobilePanel).toBe("chat");
  });

  describe("a page opened on a session, then a switch", () => {
    const saved = () => [...useIssuesStore.getState().filters.priorities];
    beforeEach(() => {
      useSessionStore.setState({
        sessionId: "a1",
        sessions: [session("a1"), session("a2"), { ...session("b"), remoteUrl: "https://github.com/acme/other.git" }],
      });
      useIssuesStore.setState({ repoScope: null });
      useIssuesStore.getState().clearFilters();
      useIssuesStore.getState().togglePriority("urgent");
    });
    afterEach(() => {
      useIssuesStore.getState().reset();
      useIssuesStore.setState({ repoScope: null });
      useSessionStore.setState({ sessions: [] });
      useRepoStore.setState({ sessionRepoUrls: {} });
    });

    it("keeps the issue filters within the repository", () => {
      resumeSessionInternal("a2");
      expect(saved()).toEqual(["urgent"]);
    });

    it("keeps them when an unsent draft of the repository is left", () => {
      useSessionStore.setState({ sessionId: "draft" });
      useRepoStore.setState({ sessionRepoUrls: { draft: "https://github.com/acme/app.git" } });
      resumeSessionInternal("a2");
      expect(saved()).toEqual(["urgent"]);
    });

    it("clears them for another repository", () => {
      resumeSessionInternal("b");
      expect(saved()).toEqual([]);
    });
  });

  it("drops the plugin declarations on switch", () => {
    useSessionStore.setState({ sessionId: "session-a" });
    usePluginReposStore.setState({
      snapshot: { declared: true, pending: false, activating: false, consumerRepoUrl: null, repos: [], warnings: [] },
      forSessionId: "session-a",
    });

    resumeSessionInternal("session-b");

    expect(usePluginReposStore.getState().snapshot).toBeNull();
    expect(usePluginReposStore.getState().forSessionId).toBeNull();
  });

  describe("issues-tab repo scope", () => {
    const openIssue: Partial<ReturnType<typeof useIssuesStore.getState>> = {
      repoScope: "https://github.com/acme/app.git",
      trackers: [{ id: "linear:SHI", kind: "linear", label: "roadmap", configured: true, name: "roadmap" }],
      selected: { tracker: "linear:SHI", id: "SHI-1", identifier: "SHI-1" },
    };

    afterEach(() => {
      useIssuesStore.setState({ repoScope: null, trackers: [] });
      useIssuesStore.getState().reset();
      useRepoStore.setState({ activeRepoUrl: undefined });
    });

    it("drops the open issue when the incoming session is on another repository", () => {
      useSessionStore.setState({
        sessionId: "session-a",
        sessions: [session("session-a"), { ...session("session-b"), remoteUrl: "https://github.com/acme/site.git" }],
      });
      useIssuesStore.setState(openIssue);

      resumeSessionInternal("session-b");

      expect(useIssuesStore.getState().selected).toBeNull();
      expect(useIssuesStore.getState().trackers).toEqual([]);
      expect(useIssuesStore.getState().repoScope).toBe("https://github.com/acme/site.git");
    });

    it("keeps the open issue when both sessions are on the same repository", () => {
      useSessionStore.setState({
        sessionId: "session-a",
        sessions: [session("session-a"), session("session-b")],
      });
      useIssuesStore.setState(openIssue);

      resumeSessionInternal("session-b");

      expect(useIssuesStore.getState().selected?.identifier).toBe("SHI-1");
      expect(useIssuesStore.getState().trackers).toHaveLength(1);
    });

    it("drops the open issue when the incoming session isn't in the list yet", () => {
      useSessionStore.setState({ sessionId: "session-a", sessions: [session("session-a")] });
      useRepoStore.setState({ activeRepoUrl: "https://github.com/acme/app.git" });
      useIssuesStore.setState(openIssue);

      resumeSessionInternal("session-b");

      expect(useIssuesStore.getState().selected).toBeNull();
    });
  });
});

describe("handleSessionResume", () => {
  afterEach(() => {
    useSessionStore.getState().reset();
    useSessionStore.setState({ sessionId: undefined });
  });

  it("updates the route before the session store so old URL chrome cannot flash", () => {
    useSessionStore.setState({ sessionId: "session-a" });
    const observedSessionIds: (string | undefined)[] = [];
    const navigate = vi.fn(() => {
      observedSessionIds.push(useSessionStore.getState().sessionId);
    });

    handleSessionResume("sandbox-b", navigate);

    expect(navigate).toHaveBeenCalledWith("/session/sandbox-b");
    expect(observedSessionIds).toEqual(["session-a"]);
    expect(useSessionStore.getState().sessionId).toBe("sandbox-b");
  });
});

/**
 * docs/291-composer-before-claim — a message stashed because the socket was not open
 * yet is flushed *addressed from the store*, so one the user has moved away from is
 * not merely stranded: it is sent into whatever session the store holds by then.
 */
describe("discardHeldFirstMessage", () => {
  beforeEach(() => {
    useSessionStore.setState({
      messages: [
        { role: "user", text: "an earlier message" },
        { role: "user", text: "held", clientRequestId: "req-1" },
      ],
      isLoading: true,
      activity: { label: "Starting session..." },
      pendingWsMessage: { type: "send_message", text: "held", requestId: "req-1" },
    } as never);
    useUiStore.setState({ toast: null } as never);
  });

  afterEach(() => {
    useSessionStore.setState({
      messages: [],
      isLoading: false,
      activity: undefined,
      pendingWsMessage: undefined,
    } as never);
  });

  it("takes back the bubble, the spinner and the stash, and says so", () => {
    discardHeldFirstMessage("Your message wasn't sent.");
    const state = useSessionStore.getState();
    expect(state.pendingWsMessage).toBeUndefined();
    expect(state.messages.map((m) => m.text)).toEqual(["an earlier message"]);
    expect(state.isLoading).toBe(false);
    expect(state.activity).toBeUndefined();
    expect(useUiStore.getState().toast?.message).toBe("Your message wasn't sent.");
  });

  it("leaves everything alone when nothing is held", () => {
    useSessionStore.setState({ pendingWsMessage: undefined } as never);
    discardHeldFirstMessage("Your message wasn't sent.");
    const state = useSessionStore.getState();
    expect(state.messages).toHaveLength(2);
    expect(state.isLoading).toBe(true);
    expect(useUiStore.getState().toast).toBeFalsy();
  });
});

describe("resumeSessionInternal — a first message still held for delivery", () => {
  beforeEach(() => {
    useSessionStore.setState({
      sessionId: undefined,
      messages: [{ role: "user", text: "held", clientRequestId: "req-1" }],
      isLoading: true,
      pendingWsMessage: { type: "send_message", text: "held", requestId: "req-1" },
    } as never);
    useUiStore.setState({ toast: null } as never);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ messages: [], commits: [], agentRunning: false }),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({
      sessionId: undefined,
      messages: [],
      isLoading: false,
      pendingWsMessage: undefined,
    } as never);
  });

  it("does not carry the message into the session being switched to", () => {
    resumeSessionInternal("some-other-session");
    expect(useSessionStore.getState().pendingWsMessage).toBeUndefined();
    expect(useUiStore.getState().toast?.message).toMatch(/switched sessions/);
  });

  it("tells the user when a new session drops the message", () => {
    resetSessionState("https://github.com/acme/app.git");
    expect(useSessionStore.getState().pendingWsMessage).toBeUndefined();
    expect(useUiStore.getState().toast).toMatchObject({ message: expect.stringMatching(/wasn't sent/), variant: "error" });
  });

  it("keeps the message when the session resumes ITSELF", () => {

    useSessionStore.setState({ sessionId: "s1" } as never);
    resumeSessionInternal("s1");
    expect(useSessionStore.getState().pendingWsMessage).toBeDefined();
    expect(useUiStore.getState().toast).toBeFalsy();
  });
});
