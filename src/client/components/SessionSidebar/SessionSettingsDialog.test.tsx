import { describe, it, expect, vi, afterEach } from "vitest";
import { act, render, screen, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SessionSettingsDialog } from "./SessionSettingsDialog.js";
import { useSessionStore } from "../../stores/session-store.js";
import type {
  EgressAllowlistView,
  EgressEnforcementStatus,
  SessionCapabilities,
  SessionInfo,
} from "../../../server/shared/types.js";

function renderDialog(sessionId = "s1") {
  return render(<SessionSettingsDialog sessionId={sessionId} open onOpenChange={() => {}} />);
}

function stubFetch(opts: {
  initialOverride?: boolean | null;
  enforcementActive?: boolean;

  enforcementStatus?: EgressEnforcementStatus;
  startedContained?: boolean | null;
  pendingRestart?: boolean;
} = {}) {
  const { initialOverride = null, enforcementActive = true } = opts;
  let startedContained = opts.startedContained ?? null;
  const enforcementStatus: EgressEnforcementStatus =
    opts.enforcementStatus ?? (enforcementActive ? "active" : "no-sidecar");
  let override = initialOverride;

  const effectiveContained = (): boolean => override ?? true;
  const pending = (): boolean => startedContained !== null && startedContained !== effectiveContained();
  const sessionView = () => ({
    sessionId: "s1",
    override,
    hosts: [],
    effectiveContained: effectiveContained(),
    globalEnabled: true,
    enforcementActive,
    enforcementStatus,
    startedContained,
    pendingRestart: pending(),
    agentRestartRebuildsServices: false,
  });
  const view = (): EgressAllowlistView => ({
    entries: [],
    globalEnabled: true,
    enforcementActive,
    enforcementStatus,
    session: sessionView(),
    defaultsCustomized: false,
  });
  const impl = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/egress/allowlist")) return { ok: true, status: 200, json: async () => view() } as Response;

    if (url.startsWith("/api/egress/session/") && init?.method !== "PUT") {
      return { ok: true, status: 200, json: async () => sessionView() } as Response;
    }
    if (url.startsWith("/api/egress/session/") && init?.method === "PUT") {
      override = (JSON.parse((init.body as string) ?? "{}").override ?? null) as boolean | null;
      return { ok: true, status: 200, json: async () => sessionView() } as Response;
    }
    if (url.includes("/container/restart") && init?.method === "POST") {
      startedContained = effectiveContained();
      return { ok: true, status: 200, json: async () => ({ ok: true, noContainer: false, newContainerState: "running", error: null }) } as Response;
    }
    return { ok: true, status: 200, json: async () => ({}) } as Response;
  });
  vi.stubGlobal("fetch", impl);
  return impl;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useSessionStore.setState({ isLoading: false, sessions: [], sessionDetails: {} });
});

describe("SessionSettingsDialog (docs/172)", () => {
  it("loads the session's current override and reflects it (open → 'Open' checked)", async () => {
    stubFetch({ initialOverride: false });                         
    renderDialog();
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: "Open" })).toHaveAttribute("aria-checked", "true"),
    );
  });

  it("defaults to Inherit when there's no override", async () => {
    stubFetch({ initialOverride: null });
    renderDialog();
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: "Inherit workspace" })).toHaveAttribute("aria-checked", "true"),
    );
  });

  it("warns when this session would be contained but the deployment can't enforce", async () => {
    stubFetch({ initialOverride: null, enforcementActive: false });                                               
    renderDialog();
    await waitFor(() =>
      expect(screen.getByTestId("session-settings-enforcement-warning")).toBeInTheDocument(),
    );
  });

  it("does NOT warn when this session is Open even if enforcement is inactive", async () => {
    stubFetch({ initialOverride: false, enforcementActive: false });                         
    renderDialog();
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: "Open" })).toHaveAttribute("aria-checked", "true"),
    );
    expect(screen.queryByTestId("session-settings-enforcement-warning")).not.toBeInTheDocument();
  });

  it("PUTs the chosen override for the session", async () => {
    const impl = stubFetch({ initialOverride: null });
    renderDialog();
    await waitFor(() => expect(screen.getByRole("radio", { name: "Contained" })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("radio", { name: "Contained" }));
    await waitFor(() =>
      expect(
        impl.mock.calls.some(([url, init]) => {
          if (url !== "/api/egress/session/s1" || init?.method !== "PUT") return false;
          const body = init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
          return body.override === true;
        }),
      ).toBe(true),
    );
  });

  it("does not fetch while closed", async () => {
    const impl = stubFetch({ initialOverride: null });
    render(<SessionSettingsDialog sessionId="s1" open={false} onOpenChange={() => {}} />);
    expect(impl).not.toHaveBeenCalled();
  });

  describe("pending-restart (mode differs from the live container)", () => {
    it("shows the pending indicator only on a real delta", async () => {

      stubFetch({ initialOverride: false, startedContained: true });
      renderDialog();
      await waitFor(() => expect(screen.getByTestId("session-settings-pending")).toBeInTheDocument());
      expect(screen.getByTestId("session-settings-restart")).toBeInTheDocument();
    });

    it("does NOT show the pending indicator when the live mode matches", async () => {

      stubFetch({ initialOverride: null, startedContained: true });
      renderDialog();
      await waitFor(() => expect(screen.getByRole("radio", { name: "Inherit workspace" })).toBeInTheDocument());
      expect(screen.queryByTestId("session-settings-pending")).not.toBeInTheDocument();
    });

    it("does NOT show pending when no container is running (startedContained null)", async () => {
      stubFetch({ initialOverride: false, startedContained: null });
      renderDialog();
      await waitFor(() => expect(screen.getByRole("radio", { name: "Open" })).toBeInTheDocument());
      expect(screen.queryByTestId("session-settings-pending")).not.toBeInTheDocument();
    });

    it("disables 'Restart to apply now' while an agent turn is running", async () => {
      useSessionStore.setState({ isLoading: true });
      stubFetch({ initialOverride: false, startedContained: true });
      renderDialog();
      await waitFor(() => expect(screen.getByTestId("session-settings-restart")).toBeInTheDocument());
      expect(screen.getByTestId("session-settings-restart")).toBeDisabled();
    });

    it("restart is enabled when no turn is running, and POSTs the existing restart route", async () => {
      const impl = stubFetch({ initialOverride: false, startedContained: true });
      renderDialog();
      await waitFor(() => expect(screen.getByTestId("session-settings-restart")).toBeEnabled());
      await userEvent.click(screen.getByTestId("session-settings-restart"));
      await waitFor(() =>
        expect(
          impl.mock.calls.some(([url, init]) =>
            url === "/api/sessions/s1/container/restart" && init?.method === "POST",
          ),
        ).toBe(true),
      );
    });

    it("drops the pending indicator once the restarted container runs the new mode", async () => {
      stubFetch({ initialOverride: false, startedContained: true });
      renderDialog();
      await waitFor(() => expect(screen.getByTestId("session-settings-restart")).toBeEnabled());
      await userEvent.click(screen.getByTestId("session-settings-restart"));
      await waitFor(() => expect(screen.queryByTestId("session-settings-pending")).not.toBeInTheDocument());
    });

    it("never auto-restarts on mode selection (only the explicit button does)", async () => {
      const impl = stubFetch({ initialOverride: null, startedContained: true });
      renderDialog();
      await waitFor(() => expect(screen.getByRole("radio", { name: "Open" })).toBeInTheDocument());
      await userEvent.click(screen.getByRole("radio", { name: "Open" }));

      await waitFor(() =>
        expect(impl.mock.calls.some(([url, init]) => url === "/api/egress/session/s1" && init?.method === "PUT")).toBe(true),
      );
      // …but the restart route was never called by the toggle.
      expect(impl.mock.calls.some(([url]) => url.includes("/container/restart"))).toBe(false);
    });
  });
});

describe("SessionSettingsDialog — agent cards (docs/359)", () => {
  const cardsOffBy = (agentCardsOffBy?: { sessionId: string; title: string }) =>
    useSessionStore.setState({
      sessionDetails: { s1: { sessionStatus: null, agentGoal: null, ...(agentCardsOffBy ? { agentCardsOffBy } : {}) } },
    });
  const turnedOn = (impl: ReturnType<typeof stubFetch>) =>
    impl.mock.calls.filter(([, init]) => init?.method === "PUT").map(([url, init]) => [url, init?.body]);

  it("says nothing while the cards are on", () => {
    stubFetch();
    cardsOffBy();
    renderDialog();
    expect(screen.queryByTestId("session-agent-cards-off")).not.toBeInTheDocument();
  });

  it("says that they are off, and turns them on", async () => {
    const impl = stubFetch();
    cardsOffBy({ sessionId: "s1", title: "Mine" });
    renderDialog();
    expect(screen.getByText("Agent cards are off")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(turnedOn(impl)).toEqual([["/api/sessions/s1/agent-cards", '{"enabled":true}']]));
  });

  it("names the parent session that turned them off, and turns them on there", async () => {
    const impl = stubFetch();
    cardsOffBy({ sessionId: "parent-1", title: "Release work" });
    renderDialog();
    expect(screen.getByTestId("session-agent-cards-off")).toHaveTextContent("Release work");
    await userEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(turnedOn(impl)).toEqual([["/api/sessions/parent-1/agent-cards", '{"enabled":true}']]));
  });
});

describe("SessionSettingsDialog — whether agents may merge (docs/362)", () => {
  const setBy = (agentMergeSetBy?: { sessionId: string; title: string; mode: "allow" | "deny" | "repository" }) =>
    useSessionStore.setState({
      sessionDetails: { s1: { sessionStatus: null, agentGoal: null, ...(agentMergeSetBy ? { agentMergeSetBy } : {}) } },
    });

  it("says nothing without a value, and shows one that hands the decision to the repository", () => {
    stubFetch();
    setBy();
    renderDialog();
    expect(screen.queryByTestId("session-agent-merge")).not.toBeInTheDocument();
    act(() => setBy({ sessionId: "s1", title: "Mine", mode: "repository" }));
    expect(screen.getByText("The repository decides whether agents may merge")).toBeInTheDocument();
  });

  it("names the session above that set it, and removes the value there", async () => {
    const impl = stubFetch();
    setBy({ sessionId: "parent-1", title: "Release work", mode: "deny" });
    renderDialog();
    expect(screen.getByText("Agents may not merge pull requests")).toBeInTheDocument();
    expect(screen.getByTestId("session-agent-merge")).toHaveTextContent("Release work");
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(impl.mock.calls.filter(([, init]) => init?.method === "PUT").map(([url, init]) => [url, init?.body]))
        .toEqual([["/api/sessions/parent-1/agent-merge", '{"mode":null}']]),
    );
  });
});

describe("SessionSettingsDialog — the limit of child sessions (docs/363)", () => {
  const withLimit = (childLimit?: number | "unlimited") =>
    useSessionStore.setState({
      sessionDetails: { s1: { sessionStatus: null, agentGoal: null, ...(childLimit !== undefined ? { childLimit } : {}) } },
    });

  it("says what was set, says nothing without a value, and removes it", async () => {
    const impl = stubFetch();
    withLimit();
    renderDialog();
    expect(screen.queryByTestId("session-child-limit")).not.toBeInTheDocument();
    act(() => withLimit("unlimited"));
    expect(screen.getByText("No limit on unfinished child sessions")).toBeInTheDocument();
    act(() => withLimit(24));
    expect(screen.getByText("At most 24 unfinished child sessions")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(impl.mock.calls.filter(([, init]) => init?.method === "PUT").map(([url, init]) => [url, init?.body]))
        .toEqual([["/api/sessions/s1/child-limit", '{"limit":null}']]),
    );
  });
});

describe("SessionSettingsDialog — session instructions (docs/360)", () => {
  const withInstructions = (instructions?: string) =>
    useSessionStore.setState({
      sessionDetails: { s1: { sessionStatus: null, agentGoal: null, ...(instructions ? { instructions } : {}) } },
    });

  it("says nothing for a session without instructions", () => {
    stubFetch();
    withInstructions();
    renderDialog();
    expect(screen.queryByTestId("session-instructions")).not.toBeInTheDocument();
  });

  it("shows the text on request, and removes it", async () => {
    const impl = stubFetch();
    withInstructions("Answer in French.");
    renderDialog();
    expect(screen.queryByText("Answer in French.")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(screen.getByText("Answer in French.")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(impl.mock.calls.filter(([, init]) => init?.method === "PUT").map(([url, init]) => [url, init?.body]))
        .toEqual([["/api/sessions/s1/instructions", '{"text":""}']]),
    );
    act(() => withInstructions());
    expect(screen.queryByTestId("session-instructions")).not.toBeInTheDocument();
  });
});

describe("SessionSettingsDialog — sandbox capabilities (docs/279)", () => {
  const CAPS: SessionCapabilities = {
    git: false, docker: false, network: true, dangerousGitHubOps: false, sessions: false,
  };

  function asSandbox() {
    useSessionStore.setState({
      sessions: [{ id: "s1", kind: "sandbox", capabilities: CAPS } as unknown as SessionInfo],
    });
  }

  function stubCapabilityFetch(opts: { pendingRestart?: boolean } = {}) {
    let caps: SessionCapabilities = { ...CAPS };
    const view = () => ({
      sessionId: "s1",
      capabilities: caps,
      capabilitiesAtStart: CAPS,
      pendingRestart: opts.pendingRestart ?? false,
    });
    const impl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/sessions/s1/capabilities" && init?.method === "PUT") {
        const sent = JSON.parse((init.body as string) ?? "{}").capabilities as SessionCapabilities;

        caps = { ...sent, dangerousGitHubOps: sent.git && sent.dangerousGitHubOps };
        return { ok: true, status: 200, json: async () => view() } as Response;
      }
      if (url === "/api/sessions/s1/capabilities") {
        return { ok: true, status: 200, json: async () => view() } as Response;
      }
      if (url.includes("/container/restart") && init?.method === "POST") {
        return { ok: true, status: 200, json: async () => ({ ok: true }) } as Response;
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    });
    vi.stubGlobal("fetch", impl);
    return impl;
  }

  it("renders the capability toggles and no containment radio group", async () => {
    asSandbox();
    stubCapabilityFetch();
    renderDialog();
    await waitFor(() => expect(screen.getByTestId("session-settings-capabilities")).toBeInTheDocument());
    expect(screen.getByRole("switch", { name: "GitHub access" })).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: "Contained" })).not.toBeInTheDocument();
  });

  it("never reads the egress allowlist for a sandbox", async () => {
    asSandbox();
    const impl = stubCapabilityFetch();
    renderDialog();
    await waitFor(() => expect(screen.getByTestId("session-settings-capabilities")).toBeInTheDocument());
    expect(impl.mock.calls.some(([url]) => url.startsWith("/api/egress/"))).toBe(false);
  });

  it("PUTs the whole set when a toggle is flipped", async () => {
    asSandbox();
    const impl = stubCapabilityFetch();
    renderDialog();
    await waitFor(() => expect(screen.getByRole("switch", { name: "Docker access" })).toBeEnabled());
    await userEvent.click(screen.getByRole("switch", { name: "Docker access" }));
    await waitFor(() =>
      expect(
        impl.mock.calls.some(([url, init]) =>
          url === "/api/sessions/s1/capabilities"
          && init?.method === "PUT"
          && JSON.parse((init.body as string) ?? "{}").capabilities.docker === true,
        ),
      ).toBe(true),
    );
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Docker access" })).toHaveAttribute("aria-checked", "true"),
    );
  });

  it("shows the server's pending verdict with a restart action, and never auto-restarts", async () => {
    asSandbox();
    const impl = stubCapabilityFetch({ pendingRestart: true });
    renderDialog();
    await waitFor(() => expect(screen.getByTestId("session-settings-pending")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("switch", { name: "Docker access" }));
    await waitFor(() =>
      expect(impl.mock.calls.some(([url, init]) => url === "/api/sessions/s1/capabilities" && init?.method === "PUT")).toBe(true),
    );
    // The toggle itself must never restart the container — only the button does.
    expect(impl.mock.calls.some(([url]) => url.includes("/container/restart"))).toBe(false);

    await userEvent.click(screen.getByTestId("session-settings-restart"));
    await waitFor(() =>
      expect(impl.mock.calls.some(([url, init]) =>
        url === "/api/sessions/s1/container/restart" && init?.method === "POST")).toBe(true),
    );
  });

  it("refuses the restart while an agent turn is running", async () => {
    asSandbox();
    stubCapabilityFetch({ pendingRestart: true });
    useSessionStore.setState({ isLoading: true });
    renderDialog();
    await waitFor(() => expect(screen.getByTestId("session-settings-restart")).toBeDisabled());
  });

  it("keeps the merge sub-grant disabled until GitHub access is on", async () => {
    asSandbox();
    stubCapabilityFetch();
    renderDialog();
    await waitFor(() => expect(screen.getByRole("switch", { name: "GitHub access" })).toBeEnabled());
    expect(screen.getByRole("switch", { name: "Allow merging PRs" })).toBeDisabled();

    await userEvent.click(screen.getByRole("switch", { name: "GitHub access" }));
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Allow merging PRs" })).toBeEnabled(),
    );
  });
});
