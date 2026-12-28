import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { openShipitLink, openShipitLinkHref } from "./open-shipit-link.js";
import { parseShipitLink, type ShipitLink } from "./shipit-link.js";
import { usePreviewStore } from "../stores/preview-store.js";
import { usePresentStore } from "../stores/present-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useUiStore } from "../stores/ui-store.js";
import type { SessionListRow } from "../../server/shared/types.js";
import type { ManagedServiceState } from "../stores/preview-store.js";

function link(href: string): ShipitLink {
  const parsed = parseShipitLink(href);
  if (!parsed) throw new Error(`not a ShipIt link: ${href}`);
  return parsed;
}

const WEB_RUNNING: ManagedServiceState = { name: "web", status: "running", port: 5173, preview: "auto" };
const WEB_STOPPED: ManagedServiceState = { ...WEB_RUNNING, status: "stopped" };

function toast(): string | undefined {
  return useUiStore.getState().toast?.message;
}

beforeEach(() => {
  useSessionStore.setState({ sessionId: "sess-1" });
  usePreviewStore.setState({ services: [], previewLinkIntent: null, selectedPort: null });
  usePresentStore.getState().reset();
  useUiStore.setState({ toast: null, rightTab: "files", mobilePanel: "chat" });
});

describe("openShipitLink — preview (req 2, req 8)", () => {
  it("records the destination and selects the port of a running service", () => {
    usePreviewStore.setState({ services: [WEB_RUNNING] });
    openShipitLink(link("shipit-preview://web/runs/1?highlight=4#step-4"));

    const intent = usePreviewStore.getState().previewLinkIntent;
    expect(intent).toMatchObject({
      sessionId: "sess-1",
      service: "web",
      port: 5173,
      slotKey: "sess-1:5173",
      targetPath: "/runs/1?highlight=4#step-4",
    });
    expect(usePreviewStore.getState().selectedPort).toBe(5173);
    expect(toast()).toBeUndefined();
  });

  it("reveals the Preview tab, on desktop and on mobile", () => {
    usePreviewStore.setState({ services: [WEB_RUNNING] });
    openShipitLink(link("shipit-preview://web/x"));
    expect(useUiStore.getState().rightTab).toBe("preview");

    expect(useUiStore.getState().mobilePanel).toBe("preview");
  });

  it("leaves a stopped service's port unselected until it is running (req 12)", () => {

    usePreviewStore.setState({ services: [WEB_STOPPED] });
    openShipitLink(link("shipit-preview://web/x"));

    expect(usePreviewStore.getState().previewLinkIntent?.service).toBe("web");
    expect(usePreviewStore.getState().selectedPort).toBeNull();

    expect(useUiStore.getState().rightTab).toBe("preview");
  });

  it("names the service when the project declares none by that name", () => {
    usePreviewStore.setState({ services: [WEB_RUNNING] });
    openShipitLink(link("shipit-preview://api/x"));
    expect(toast()).toContain('"api"');
    expect(usePreviewStore.getState().previewLinkIntent).toBeNull();
  });

  it("matches the service name exactly, never by prefix", () => {
    usePreviewStore.setState({ services: [{ ...WEB_RUNNING, name: "web-admin" }] });
    openShipitLink(link("shipit-preview://web/x"));
    expect(usePreviewStore.getState().previewLinkIntent).toBeNull();
    expect(toast()).toContain('"web"');
  });

  it("names the service when it declares no port to preview", () => {
    usePreviewStore.setState({ services: [{ name: "db", status: "running", preview: "manual" }] });
    openShipitLink(link("shipit-preview://db/x"));
    expect(toast()).toContain('"db"');
  });

  it("does not touch the panel when the destination cannot be resolved", () => {
    usePreviewStore.setState({ services: [] });
    openShipitLink(link("shipit-preview://web/x"));
    expect(useUiStore.getState().rightTab).toBe("files");
  });

  it("last click wins — an unfinished earlier intent is dropped, not queued", () => {
    usePreviewStore.setState({
      services: [WEB_RUNNING, { name: "api", status: "running", port: 4000, preview: "auto" }],
    });
    openShipitLink(link("shipit-preview://web/first"));
    const first = usePreviewStore.getState().previewLinkIntent;
    openShipitLink(link("shipit-preview://api/second"));
    const second = usePreviewStore.getState().previewLinkIntent;

    expect(second?.targetPath).toBe("/second");
    expect(second?.clickId).toBeGreaterThan(first?.clickId ?? 0);
  });
});

describe("openShipitLink — present (req 3, req 9)", () => {
  const artifact = {
    presentId: "p1",
    mimeType: "text/html",
    filePath: "/persist/reqs.html",
    createdAt: "2026-08-09T00:00:00Z",
  };

  it("focuses the artifact and records the addressed place", () => {
    usePresentStore.getState().addOrReplace(artifact);
    usePresentStore.getState().addOrReplace({ ...artifact, presentId: "p2", filePath: "/persist/other.md" });

    openShipitLink(link("shipit-present:/persist/reqs.html#req-7"));

    expect(useUiStore.getState().rightTab).toBe("present");
    expect(usePresentStore.getState().activePresentIndex).toBe(0);
    expect(usePresentStore.getState().linkTarget).toMatchObject({
      presentId: "p1",
      fragment: "req-7",
    });
  });

  it("closes the gallery, where no artifact is rendered at all", () => {
    usePresentStore.getState().addOrReplace(artifact);
    usePresentStore.getState().setGalleryOpen(true);
    openShipitLink(link("shipit-present:/persist/reqs.html#req-7"));
    expect(usePresentStore.getState().galleryOpen).toBe(false);
  });

  it("addresses the artifact as a whole when there is no fragment (req 5)", () => {
    usePresentStore.getState().addOrReplace(artifact);
    openShipitLink(link("shipit-present:/persist/reqs.html"));
    expect(usePresentStore.getState().linkTarget?.fragment).toBeUndefined();
  });

  it("re-clicking the same pointer is a new click, not a coalesced one", () => {
    usePresentStore.getState().addOrReplace(artifact);
    openShipitLink(link("shipit-present:/persist/reqs.html#req-7"));
    const first = usePresentStore.getState().linkTarget?.clickId;
    openShipitLink(link("shipit-present:/persist/reqs.html#req-7"));
    expect(usePresentStore.getState().linkTarget?.clickId).toBeGreaterThan(first ?? 0);
  });

  it("names the path when nothing has been presented from it", () => {
    openShipitLink(link("shipit-present:/persist/missing.html#x"));
    expect(toast()).toContain("/persist/missing.html");
    expect(useUiStore.getState().rightTab).toBe("files");
  });

  it("matches ./-prefixed and bare paths as the same artifact", () => {
    usePresentStore.getState().addOrReplace({ ...artifact, filePath: "./docs/plan.md" });
    openShipitLink(link("shipit-present:docs/plan.md"));
    expect(usePresentStore.getState().linkTarget?.presentId).toBe("p1");
  });

  it.each([
    ["design/combat/shared-skills/plan.md", "/workspace/design/combat/shared-skills/plan.md"],
    ["/workspace/design/combat/shared-skills/plan.md", "design/combat/shared-skills/plan.md"],
    ["./design/combat/shared-skills/plan.md", "/workspace/design/combat/shared-skills/plan.md"],
    ["/workspace/design/combat/shared-skills/plan.md", "./design/combat/shared-skills/plan.md"],
  ])("opens %s through %s, including after hydration and update", (filePath, target) => {
    const store = usePresentStore.getState();
    store.addOrReplace({ ...artifact, filePath });
    store.addOrReplace({ ...artifact, presentId: "p2", filePath: "/persist/other.md" });

    const href = `shipit-present:${target}?focus=7&shipit-render=button#req-7`;
    for (const restored of [false, true]) {
      if (restored) {
        const entries = usePresentStore.getState().presentations;
        store.reset();
        store.hydrate(entries);
      }
      store.setGalleryOpen(true);
      openShipitLink(link(href), "sess-1");
      expect(useUiStore.getState().rightTab).toBe("present");
      expect(usePresentStore.getState()).toMatchObject({
        activePresentIndex: 0,
        galleryOpen: false,
        linkTarget: { presentId: "p1", fragment: "req-7" },
      });
      expect(toast()).toBeUndefined();
    }

    store.addOrReplace({ ...artifact, filePath: target, createdAt: "2026-09-20T00:00:00Z" });
    openShipitLink(link(`shipit-present:${filePath}#req-9?shipit-render=badge`));
    expect(usePresentStore.getState().presentations).toHaveLength(2);
    expect(usePresentStore.getState().linkTarget).toMatchObject({ presentId: "p1", fragment: "req-9" });
  });

  it.each([
    ["/persist/reqs.html", "persist/reqs.html"],
    ["persist/reqs.html", "/persist/reqs.html"],
    ["/workspace-other/reqs.html", "reqs.html"],
    ["/other/reqs.html", "reqs.html"],
  ])("does not confuse %s with %s", (filePath, target) => {
    usePresentStore.getState().addOrReplace({ ...artifact, filePath });
    openShipitLink(link(`shipit-present:${target}`));
    expect(usePresentStore.getState().linkTarget).toBeNull();
    expect(useUiStore.getState().rightTab).toBe("files");
    expect(toast()).toContain(target);
  });

  it("prefers the exact path when legacy registrations have separate IDs for equivalent paths", () => {
    const store = usePresentStore.getState();
    store.addOrReplace({ ...artifact, filePath: "design/plan.md" });
    store.addOrReplace({ ...artifact, presentId: "p2", filePath: "/workspace/./design/plan.md" });
    openShipitLink(link("shipit-present:/workspace/./design/plan.md"));
    expect(usePresentStore.getState().linkTarget?.presentId).toBe("p2");
    openShipitLink(link("shipit-present:design/plan.md"));
    expect(usePresentStore.getState().linkTarget?.presentId).toBe("p1");
  });

  it("does not open an equivalent path from another session's transcript", () => {
    usePresentStore.getState().addOrReplace({ ...artifact, filePath: "docs/plan.md" });
    openShipitLink(link("shipit-present:/workspace/docs/plan.md"), "other-session");
    expect(usePresentStore.getState().linkTarget).toBeNull();
    expect(useUiStore.getState().rightTab).toBe("files");
    expect(toast()).toBeUndefined();
  });
});

describe("openShipitLink — malformed", () => {
  it("explains itself rather than doing nothing (req 10)", () => {
    openShipitLink(link("shipit-preview://web/x?shipit-render=card"));
    expect(useUiStore.getState().toast?.variant).toBe("error");
    expect(toast()).toContain("shipit-render");
  });
});

describe("openShipitLink — session (req 17)", () => {
  const row = (over: Partial<SessionListRow>): SessionListRow =>
    ({ id: "child", title: "Port the API", createdAt: "", lastUsedAt: "", remoteUrl: "", ...over }) as SessionListRow;
  const target = () => useUiStore.getState().sessionLinkTarget;
  const serveAll = (sessions: SessionListRow[]) => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ sessions }))));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  beforeEach(() => {
    useSessionStore.setState({ sessions: [], allSessions: [] });
    useUiStore.setState({ sessionLinkTarget: null });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("opens a session in the sidebar's list without a request", () => {
    const fetchMock = serveAll([]);
    useSessionStore.setState({ sessions: [row({})] });
    openShipitLink(link("shipit-session:child"), "sess-1");
    expect(target()).toBe("child");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("opens a finished session that the sidebar no longer lists", async () => {
    serveAll([row({})]);
    openShipitLink(link("shipit-session:child"));
    await vi.waitFor(() => expect(target()).toBe("child"));
    expect(toast()).toBeUndefined();
  });

  it("says that an archived session is archived, by title", async () => {
    serveAll([row({ archived: true, userArchived: true })]);
    openShipitLink(link("shipit-session:child"));
    await vi.waitFor(() => expect(toast()).toContain('"Port the API" is archived'));
    expect(target()).toBeNull();
  });

  it("says that an unknown session does not exist", async () => {
    serveAll([]);
    openShipitLink(link("shipit-session:child"));
    await vi.waitFor(() => expect(toast()).toContain("no session with that id"));
    expect(target()).toBeNull();
  });

  it("does not call the session missing when the lookup fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("", { status: 500 }))));
    openShipitLink(link("shipit-session:child"));
    await vi.waitFor(() => expect(toast()).toContain("could not load the session list"));
  });

  it("drops the click when the user switched sessions during the lookup", async () => {
    let answer: (res: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; })));
    openShipitLink(link("shipit-session:child"));
    useSessionStore.setState({ sessionId: "sess-2" });
    answer(new Response(JSON.stringify({ sessions: [row({})] })));
    await vi.waitFor(() => expect(useSessionStore.getState().allSessions).toHaveLength(1));
    await Promise.resolve();
    expect(target()).toBeNull();
  });

  it("opens the last of two links clicked during a lookup", async () => {
    const answers: ((res: Response) => void)[] = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { answers.push(resolve); })));
    const all = () => new Response(JSON.stringify({ sessions: [row({ id: "a" }), row({ id: "b" })] }));
    openShipitLink(link("shipit-session:a"));
    openShipitLink(link("shipit-session:b"));
    answers[0](all());
    await vi.waitFor(() => expect(useSessionStore.getState().allSessions).toHaveLength(2));
    await Promise.resolve();
    expect(target()).toBeNull();
    answers[1](all());
    await vi.waitFor(() => expect(target()).toBe("b"));
  });

  it("drops a running lookup when a later click fails, or the user leaves and comes back", async () => {
    const after = [
      () => openShipitLink(link("shipit-session:child/extra")),
      () => {
        useSessionStore.setState({ sessionId: "sess-2" });
        useSessionStore.setState({ sessionId: "sess-1" });
      },
    ];
    for (const act of after) {
      useSessionStore.setState({ allSessions: [] });
      let answer: (res: Response) => void = () => {};
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; })));
      openShipitLink(link("shipit-session:child"));
      act();
      answer(new Response(JSON.stringify({ sessions: [row({})] })));
      await vi.waitFor(() => expect(useSessionStore.getState().allSessions).toHaveLength(1));
      await Promise.resolve();
      expect(target()).toBeNull();
    }
  });

  it("does not report a failed lookup after the user left the session", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    let answer: (res: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; })));
    openShipitLink(link("shipit-session:child"));
    useSessionStore.setState({ sessionId: "sess-2" });
    answer(new Response("", { status: 500 }));
    await vi.waitFor(() => expect(logged).toHaveBeenCalled());
    expect(toast()).toBeUndefined();
  });

  it("ignores a session link that a frame reports", () => {
    useSessionStore.setState({ sessions: [row({})] });
    openShipitLinkHref("shipit-session:child");
    expect(target()).toBeNull();
  });
});
