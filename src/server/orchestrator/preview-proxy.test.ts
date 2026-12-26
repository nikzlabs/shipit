import { describe, it, expect, vi } from "vitest";
import vm from "node:vm";
import { createHash } from "node:crypto";
import { AGENT_INTERFACE_SDK_MARKER } from "../shared/agent-interface-sdk/bootstrap.js";
import { EMBED_RESOLVER_MARKER, buildEmbedResolverScript } from "../shared/preview-embed/bootstrap.js";
import {
  allowPreviewBootstrapInCsp, buildUpstreamHeaders, injectPreviewBootstrap, mayCarryRelayPassword, withOriginIsolation,
} from "./preview-proxy.js";
import { WEBRTC_RELAY_MARKER, WEBRTC_RELAY_SOURCE } from "../shared/preview-webrtc/bootstrap.js";

describe("buildUpstreamHeaders", () => {
  it("rewrites Host to loopback for the upstream", () => {
    const out = buildUpstreamHeaders(
      { host: "abc--7860.localhost:3001" },
      7860,
    );
    expect(out.host).toBe("localhost:7860");
  });

  it("preserves the browser-facing host in X-Forwarded-Host", () => {
    const out = buildUpstreamHeaders(
      { host: "abc--7860.localhost:3001" },
      7860,
    );
    expect(out["x-forwarded-host"]).toBe("abc--7860.localhost:3001");
  });

  it("defaults X-Forwarded-Proto to http when none is present", () => {
    const out = buildUpstreamHeaders({ host: "abc--7860.localhost:3001" }, 7860);
    expect(out["x-forwarded-proto"]).toBe("http");
  });

  it("does not downgrade an upstream-provided https proto", () => {
    const out = buildUpstreamHeaders(
      {
        host: "localhost:3001",
        "x-forwarded-host": "preview.shipit.example.com",
        "x-forwarded-proto": "https",
      },
      7860,
    );
    expect(out["x-forwarded-proto"]).toBe("https");
    expect(out["x-forwarded-host"]).toBe("preview.shipit.example.com");
    expect(out.host).toBe("localhost:7860");
  });

  it("omits X-Forwarded-Host when there is no host to forward", () => {
    const out = buildUpstreamHeaders({}, 7860);
    expect(out["x-forwarded-host"]).toBeUndefined();
    expect(out.host).toBe("localhost:7860");
  });

  it("leaves other headers untouched", () => {
    const out = buildUpstreamHeaders(
      { host: "abc--7860.localhost:3001", "user-agent": "test", cookie: "a=b" },
      7860,
    );
    expect(out["user-agent"]).toBe("test");
    expect(out.cookie).toBe("a=b");
  });
});

describe("withOriginIsolation", () => {
  it("asks for an origin-keyed agent cluster", () => {
    expect(withOriginIsolation({ "Content-Type": "text/html" })).toEqual({
      "Content-Type": "text/html",
      "origin-agent-cluster": "?1",
    });
  });

  it("does not mutate the headers it was handed", () => {
    const upstream = { "content-type": "text/css" };
    withOriginIsolation(upstream);
    expect(upstream).toEqual({ "content-type": "text/css" });
  });

  it("replaces an upstream opt-out, whatever case it was written in", () => {
    expect(withOriginIsolation({ "Origin-Agent-Cluster": "?0" })).toEqual({
      "origin-agent-cluster": "?1",
    });
    expect(withOriginIsolation({ "origin-agent-cluster": "?0" })).toEqual({
      "origin-agent-cluster": "?1",
    });
  });

  it("leaves exactly one field for a value that arrived duplicated or malformed", () => {
    const out = withOriginIsolation({ "origin-agent-cluster": ["?0", "?1"], "Content-Type": "text/html" });

    expect(out).toEqual({ "origin-agent-cluster": "?1", "Content-Type": "text/html" });
    expect(Object.keys(out).filter((k) => k.toLowerCase() === "origin-agent-cluster")).toHaveLength(1);
  });
});

describe("injectPreviewBootstrap", () => {
  it("injects the shared SDK immediately after head", () => {
    const html = injectPreviewBootstrap("<!doctype html><html><head><title>App</title></head></html>");
    expect(html).toContain(`<head><script>`);
    expect(html).toContain(AGENT_INTERFACE_SDK_MARKER);
    expect(html.indexOf(AGENT_INTERFACE_SDK_MARKER)).toBeLessThan(html.indexOf("<title>"));
  });

  it("prepends scripts when HTML has no head", () => {
    expect(injectPreviewBootstrap("<main>App</main>")).toMatch(/^<script>/);
  });

  it.each([
    ["a head", '<!doctype html>\n<html lang="en">\n<head>', "<title>App</title></head><body></body></html>"],
    ["a head after comments", "\uFEFF<!-- <head> --><!DOCTYPE html><!--\n<head>--><HTML><HEAD\n>", "<title>App</title></HEAD>"],
    ["a > in an attribute", '<!doctype html><html data-a="a>b"><head data-b=\'<head>\'>', "<title>App</title></head>"],
    ["an XML declaration", '<?xml version="1.0"?>\n<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "x"><html><head>', "<title>App</title></head>"],
    ["a header but no head", "<!doctype html><html>", "<header>App</header>"],
    ["a doctype and nothing else", "<!doctype html>\n", "<main>App</main>"],
    ["a head quoted in a comment", "<!doctype html><html><!-- <head> -->", "<body>App</body>"],
    ["a head quoted in a script", "<!doctype html>", '<script>const page = "<head></head>";</script><p>App</p>'],
    ["no document tags", "", "<main>App</main>"],
  ])("puts the scripts before the page's own content: %s", (_case, before, after) => {
    const out = injectPreviewBootstrap(before + after);
    expect(out.startsWith(`${before}<script>`)).toBe(true);
    expect(out.endsWith(`</script>${after}`)).toBe(true);
  });

  it("does not inject a second SDK into an already-instrumented document", () => {
    const once = injectPreviewBootstrap("<html><head></head></html>");
    const twice = injectPreviewBootstrap(once);
    expect(twice.split(AGENT_INTERFACE_SDK_MARKER)).toHaveLength(2);
  });

  it("injects the embed resolver with the session's declared service map", () => {
    const html = injectPreviewBootstrap("<html><head></head></html>", { assetgen: 5173 });
    expect(html).toContain(`${EMBED_RESOLVER_MARKER}="{&quot;assetgen&quot;:5173}"`);
  });

  it("omits the embed resolver when there is nothing to resolve against", () => {
    expect(injectPreviewBootstrap("<html><head></head></html>")).not.toContain(EMBED_RESOLVER_MARKER);
    expect(injectPreviewBootstrap("<html><head></head></html>", {})).not.toContain(EMBED_RESOLVER_MARKER);
  });

  it("does not inject a second embed resolver into an already-instrumented document", () => {
    const once = injectPreviewBootstrap("<html><head></head></html>", { web: 3000 });
    const twice = injectPreviewBootstrap(once, { web: 3000 });
    // The marker also appears inside the script body, so count the attribute.
    expect(twice.split(`${EMBED_RESOLVER_MARKER}="`)).toHaveLength(2);
  });

  it("keeps the hand-written script ASCII, since we don't control the charset", () => {
    // Exclude SDK.toString(): its comment bytes differ between test and build transforms.
    const injected = injectPreviewBootstrap("<html><head></head></html>");
    const ourScript = injected.slice(0, injected.indexOf("</script>"));
    const nonAscii = Array.from(ourScript).filter((c) => c.charCodeAt(0) > 127);
    expect(nonAscii).toEqual([]);
  });
});

describe("the injected WebSocket patch", () => {
  it.each([
    ["https:", "wss://preview.example:3001/hmr"],
    ["http:", "ws://preview.example:3001/hmr"],
  ])("sends a loopback socket of an %s page to the page's own origin", (protocol, expected) => {
    const opened: string[] = [];
    function FakeWebSocket(url: string) { opened.push(url); }
    const window: Record<string, unknown> = { WebSocket: FakeWebSocket };
    window.parent = window;
    const html = injectPreviewBootstrap("<html><head></head></html>");
    const patch = html.slice(html.indexOf("<script>") + "<script>".length, html.indexOf("</script>"))
      .replace(/^\(function\(\)\{/, "").split("window.WebSocket.prototype=")[0];
    vm.runInContext(patch, vm.createContext({
      window, URL, WebSocket: window.WebSocket,
      location: { protocol, host: "preview.example:3001", hostname: "preview.example", port: "3001" },
    }));
    const Patched = window.WebSocket as new (url: string) => unknown;
    new Patched("ws://localhost:5173/hmr");
    // The dev server's port can be the page's own.
    new Patched("ws://localhost:3001/hmr");
    new Patched("ws://preview.example:3001/hmr");
    new Patched("ws://elsewhere.example/hmr");
    expect(opened).toEqual([expected, expected, expected, "ws://elsewhere.example/hmr"]);
  });
});

interface PostedMessage { source?: string; type?: string; path?: string; canGoBack?: boolean }

function navResult(rejection?: string) {
  const p = rejection ? Promise.reject(new Error(rejection)) : Promise.resolve();
  // Handle the source promise; only returned promises should expose unhandled rejections.
  return { committed: p.catch(() => { throw new Error(rejection); }), finished: p.catch(() => { throw new Error(rejection); }) };
}

function runInjectedScript(
  initial = { pathname: "/", search: "", hash: "" },
  navigation?: {
    canGoBack: boolean;
    canGoForward: boolean;
    back: () => unknown;
    forward: () => unknown;
    navigate: (url: string) => unknown;
    addEventListener: (type: string, fn: (e?: unknown) => void) => void;
    entries?: () => { key: string }[];
    currentEntry?: { index: number; key: string };
    traverseTo?: (key: string) => unknown;
  },
  MediaDevices?: { prototype: Record<string, (c?: unknown) => unknown> },
) {
  const posted: PostedMessage[] = [];
  const listeners = new Map<string, ((e?: unknown) => void)[]>();
  const pushed: unknown[][] = [];
  const traversed: string[] = [];
  const warnings: string[] = [];
  // Model prototype methods and joint history length to expose incomplete patches.
  const historyProto = {
    pushState: (...args: unknown[]) => { pushed.push(args); return "original-return"; },
    replaceState: (...args: unknown[]) => { pushed.push(args); },
    back: () => { traversed.push("history.back"); },
    forward: () => { traversed.push("history.forward"); },
    go: (d?: unknown) => { traversed.push(`history.go:${String(d)}`); },
    length: 9,
  };
  const history: typeof historyProto & { state: unknown } = Object.create(historyProto);
  history.state = null;
  const assigned: string[] = [];
  const location = {
    ...initial,
    port: "3001",
    hostname: "preview.localhost",
    href: `https://preview.localhost:3001${initial.pathname}${initial.search}${initial.hash}`,
    reload: () => { traversed.push("reload"); },
    assign: (u: string) => { assigned.push(u); },
  };
  const parent = { postMessage: (m: PostedMessage) => posted.push(m) };
  const dispatched: unknown[] = [];
  const window = {
    WebSocket: function FakeWebSocket() {},
    navigation,
    parent,
    History: { prototype: historyProto },
    MediaDevices,
    addEventListener: (type: string, fn: (e?: unknown) => void) => {
      const existing = listeners.get(type) ?? [];
      listeners.set(type, [...existing, fn]);
    },
    dispatchEvent: (e: unknown) => { dispatched.push(e); return true; },
  };
  class FakeHashChangeEvent {
    type: string;
    oldURL: unknown;
    newURL: unknown;
    constructor(type: string, init: { oldURL?: unknown; newURL?: unknown } = {}) {
      this.type = type;
      this.oldURL = init.oldURL;
      this.newURL = init.newURL;
    }
  }
  class FakePopStateEvent {
    type: string;
    state: unknown;
    constructor(type: string, init: { state?: unknown } = {}) {
      this.type = type;
      this.state = init.state;
    }
  }
  const html = injectPreviewBootstrap("<html><head></head></html>");
  const body = html.slice(html.indexOf("<script>") + "<script>".length, html.indexOf("</script>"));
  vm.runInContext(body, vm.createContext({
    window, history, location, URL, WebSocket: window.WebSocket, Promise,
    HashChangeEvent: FakeHashChangeEvent, PopStateEvent: FakePopStateEvent,
    console: { warn: (...args: unknown[]) => { warnings.push(args.join(" ")); } },
  }));
  const toolbar = (type: string, extra: Record<string, unknown> = {}, source: unknown = parent) => {
    for (const fn of listeners.get("message") ?? []) {
      fn({ data: { source: "shipit-toolbar", type, ...extra }, source });
    }
  };
  return { posted, listeners, history, historyProto, location, pushed, traversed, toolbar, assigned, dispatched, warnings };
}

function fakeNavigation(
  opts: {
    canGoBack?: boolean;
    canGoForward?: boolean;
    rejectWith?: string;
    entries?: string[];
    currentIndex?: number;
  } = {},
) {
  const calls: string[] = [];
  const navListeners = new Map<string, ((e?: unknown) => void)[]>();
  const entryList = opts.entries?.map((key) => ({ key }));
  return {
    calls,
    navListeners,
    nav: {
      canGoBack: opts.canGoBack ?? true,
      canGoForward: opts.canGoForward ?? true,
      back: () => { calls.push("back"); return navResult(opts.rejectWith); },
      forward: () => { calls.push("forward"); return navResult(opts.rejectWith); },
      navigate: (url: string) => { calls.push(`navigate:${url}`); return navResult(opts.rejectWith); },
      addEventListener: (type: string, fn: (e?: unknown) => void) => {
        navListeners.set(type, [...(navListeners.get(type) ?? []), fn]);
      },
      ...(entryList
        ? {
            entries: () => entryList,
            currentEntry: {
              index: opts.currentIndex ?? entryList.length - 1,
              key: entryList[opts.currentIndex ?? entryList.length - 1].key,
            },
            traverseTo: (key: string) => { calls.push(`traverseTo:${key}`); return navResult(opts.rejectWith); },
          }
        : {}),
    },
  };
}

describe("injected preview script — path reporting", () => {
  it("reports the current path to the parent on load", () => {
    const { posted } = runInjectedScript({ pathname: "/orders/8842", search: "?tab=open", hash: "" });
    expect(posted).toContainEqual({ source: "shipit-preview", type: "path", path: "/orders/8842?tab=open", canGoBack: false });
  });

  it("never includes the host or port in the reported value", () => {
    const { posted } = runInjectedScript();
    const paths = posted.filter((m) => m.type === "path").map((m) => m.path);
    expect(paths).toEqual(["/"]);
    for (const p of paths) expect(p).not.toContain("preview.localhost");
  });

  it("re-reports when a client-side router pushes a new route", () => {
    const { posted, history, location } = runInjectedScript();
    location.pathname = "/settings/secrets";
    history.pushState({}, "", "/settings/secrets");
    expect(posted.filter((m) => m.type === "path").map((m) => m.path))
      .toEqual(["/", "/settings/secrets"]);
  });

  it("re-reports on replaceState and on popstate", () => {
    const { posted, history, listeners, location } = runInjectedScript();
    location.pathname = "/a";
    history.replaceState({}, "", "/a");
    location.pathname = "/b";
    for (const fn of listeners.get("popstate") ?? []) fn();
    expect(posted.filter((m) => m.type === "path").map((m) => m.path)).toEqual(["/", "/a", "/b"]);
  });

  it("re-reports on hashchange, so hash routers stay live", () => {
    const { posted, listeners, location } = runInjectedScript();
    location.hash = "#/orders";
    for (const fn of listeners.get("hashchange") ?? []) fn();
    expect(posted.filter((m) => m.type === "path").map((m) => m.path)).toEqual(["/", "/#/orders"]);
  });

  it("calls through to the original History methods and preserves their return", () => {
    const { history, pushed } = runInjectedScript();
    const returned = history.pushState({ a: 1 }, "", "/x");
    expect(pushed).toEqual([[{ a: 1 }, "", "/x"]]);
    expect(returned).toBe("original-return");
  });
});

describe("injected preview script — toolbar history navigation", () => {
  it("does not traverse at all when the preview has no history of its own", () => {
    const { calls, nav } = fakeNavigation({ canGoBack: false });
    const { toolbar, traversed } = runInjectedScript(undefined, nav);

    toolbar("back");

    expect(calls).toEqual([]);
    expect(traversed).toEqual([]);
  });

  it("goes back through the Navigation API, which is scoped to this frame", () => {
    const { calls, nav } = fakeNavigation({ canGoBack: true });
    const { toolbar, traversed } = runInjectedScript(undefined, nav);

    toolbar("back");

    expect(calls).toEqual(["back"]);
    expect(traversed).toEqual([]);
  });

  it("applies the same guard to forward", () => {
    const blocked = fakeNavigation({ canGoForward: false });
    runInjectedScript(undefined, blocked.nav).toolbar("forward");
    expect(blocked.calls).toEqual([]);

    const allowed = fakeNavigation({ canGoForward: true });
    runInjectedScript(undefined, allowed.nav).toolbar("forward");
    expect(allowed.calls).toEqual(["forward"]);
  });

  it("swallows a rejection when the entry list moves between check and call", async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      const { nav } = fakeNavigation({ canGoBack: true, rejectWith: "InvalidStateError" });
      runInjectedScript(undefined, nav).toolbar("back");
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("unhandledRejection", onRejection);
    }
    expect(rejections).toEqual([]);
  });

  it("refuses to traverse at all where the Navigation API is missing", () => {
    const { toolbar, traversed } = runInjectedScript(undefined, undefined);
    toolbar("back");
    toolbar("forward");
    expect(traversed).toEqual([]);
  });

  it("reports canGoBack false without the Navigation API, so the button is disabled", () => {
    const { posted } = runInjectedScript(undefined, undefined);
    expect(posted.find((m) => m.type === "path")?.canGoBack).toBe(false);
  });

  it("reload is unaffected by the traversal guard", () => {
    const { nav } = fakeNavigation({ canGoBack: false });
    const { toolbar, traversed } = runInjectedScript(undefined, nav);
    toolbar("reload");
    expect(traversed).toEqual(["reload"]);
  });

  it("reports canGoBack alongside the path so the toolbar can disable Back", () => {
    const { nav } = fakeNavigation({ canGoBack: false });
    const { posted } = runInjectedScript(undefined, nav);
    expect(posted).toContainEqual({ source: "shipit-preview", type: "path", path: "/", canGoBack: false });
  });

  it("re-reports canGoBack after a client-side navigation creates an entry", () => {
    const { nav } = fakeNavigation({ canGoBack: false });
    const { posted, history } = runInjectedScript(undefined, nav);
    nav.canGoBack = true;
    history.pushState({}, "", "/next");
    expect(posted.filter((m) => m.type === "path").map((m) => m.canGoBack)).toEqual([false, true]);
  });

  it("re-reports when the app drives the Navigation API instead of History", () => {
    const { nav, navListeners } = fakeNavigation({ canGoBack: false });
    const { posted, location } = runInjectedScript(undefined, nav);

    location.pathname = "/orders/8842";
    nav.canGoBack = true;
    for (const fn of navListeners.get("currententrychange") ?? []) fn();

    expect(posted.filter((m) => m.type === "path")).toEqual([
      { source: "shipit-preview", type: "path", path: "/", canGoBack: false },
      { source: "shipit-preview", type: "path", path: "/orders/8842", canGoBack: true },
    ]);
  });
});

describe("injected preview script — the previewed page's own traversal", () => {
  it("keeps the page's own history.back() inside the frame", () => {
    const { calls, nav } = fakeNavigation({ canGoBack: true });
    const { history, traversed } = runInjectedScript(undefined, nav);

    history.back();

    expect(calls).toEqual(["back"]);
    expect(traversed).toEqual([]);
  });

  it("does nothing when the page goes back with no entry of its own", () => {
    const { calls, nav } = fakeNavigation({ canGoBack: false });
    const { history, traversed } = runInjectedScript(undefined, nav);

    history.back();

    expect(calls).toEqual([]);
    expect(traversed).toEqual([]);
  });

  it("applies the same containment to history.forward()", () => {
    const blocked = fakeNavigation({ canGoForward: false });
    const blockedRun = runInjectedScript(undefined, blocked.nav);
    blockedRun.history.forward();
    expect(blocked.calls).toEqual([]);
    expect(blockedRun.traversed).toEqual([]);

    const allowed = fakeNavigation({ canGoForward: true });
    const allowedRun = runInjectedScript(undefined, allowed.nav);
    allowedRun.history.forward();
    expect(allowed.calls).toEqual(["forward"]);
    expect(allowedRun.traversed).toEqual([]);
  });

  it("routes history.go(-1) / go(1) through the same frame-scoped guard", () => {
    const { calls, nav } = fakeNavigation({ canGoBack: true, canGoForward: true });
    const { history, traversed } = runInjectedScript(undefined, nav);

    history.go(-1);
    history.go(1);
    history.go("-1");

    expect(calls).toEqual(["back", "forward", "back"]);
    expect(traversed).toEqual([]);
  });

  it("traverses a multi-step go(delta) through the frame's own entry list", () => {
    const { calls, nav } = fakeNavigation({ entries: ["a", "b", "c"], currentIndex: 2 });
    const { history, traversed } = runInjectedScript(undefined, nav);

    history.go(-2);

    expect(calls).toEqual(["traverseTo:a"]);
    expect(traversed).toEqual([]);
  });

  it("refuses a go(delta) that would step outside the frame's entry list", () => {
    const { calls, nav } = fakeNavigation({ entries: ["a", "b"], currentIndex: 1 });
    const { history, traversed } = runInjectedScript(undefined, nav);

    history.go(-5);
    history.go(3);

    expect(calls).toEqual([]);
    expect(traversed).toEqual([]);
  });

  it("refuses a multi-step go(delta) where traverseTo is unavailable", () => {
    const { calls, nav } = fakeNavigation({ canGoBack: true });
    const { history, traversed } = runInjectedScript(undefined, nav);

    history.go(-2);

    expect(calls).toEqual([]);
    expect(traversed).toEqual([]);
  });

  it("treats go(0) and a missing delta as the reload the platform performs", () => {
    const { nav } = fakeNavigation({ canGoBack: false });
    const { history, traversed } = runInjectedScript(undefined, nav);

    history.go(0);
    history.go();

    expect(traversed).toEqual(["reload", "reload"]);
  });

  it("refuses the page's traversal entirely without the Navigation API", () => {
    const { history, traversed } = runInjectedScript(undefined, undefined);

    history.back();
    history.forward();
    history.go(-1);
    history.go(-3);

    expect(traversed).toEqual([]);
  });

  it("patches the prototype, so a prototype-level call cannot reach the native one", () => {
    const { calls, nav } = fakeNavigation({ canGoBack: true });
    const { historyProto, history, traversed } = runInjectedScript(undefined, nav);

    historyProto.back.call(history);

    expect(calls).toEqual(["back"]);
    expect(traversed).toEqual([]);
  });

  it("converts the delta the way the native long conversion does", () => {
    const { calls, nav } = fakeNavigation({ canGoBack: true, canGoForward: true });
    const { history } = runInjectedScript(undefined, nav);

    history.go(4294967295);
    history.go(-1.7);
    history.go("1");

    expect(calls).toEqual(["back", "back", "forward"]);
  });

  it("reports the frame's own entry count as history.length", () => {
    const bare = runInjectedScript(undefined, undefined);
    expect(bare.history.length).toBe(9);

    const { nav } = fakeNavigation({ entries: ["a"], currentIndex: 0 });
    const { history } = runInjectedScript(undefined, nav);
    expect(history.length).toBe(1);

    const deeper = fakeNavigation({ entries: ["a", "b", "c"], currentIndex: 2 });
    expect(runInjectedScript(undefined, deeper.nav).history.length).toBe(3);
  });

  it("says once in the console why a refused traversal did nothing", () => {
    const { nav } = fakeNavigation({ canGoBack: false });
    const { history, warnings } = runInjectedScript(undefined, nav);

    history.back();
    history.back();
    history.go(-3);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("[ShipIt preview]");
  });

  it("swallows a rejected traversal so the app's console stays clean", async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      const { nav } = fakeNavigation({ entries: ["a", "b", "c"], currentIndex: 2, rejectWith: "InvalidStateError" });
      const { history } = runInjectedScript(undefined, nav);
      history.back();
      history.go(-2);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("unhandledRejection", onRejection);
    }
    expect(rejections).toEqual([]);
  });
});

describe("injected preview script — focus taken by page script", () => {
  const fire = (listeners: Map<string, ((e?: unknown) => void)[]>, type: string) => {
    for (const fn of listeners.get(type) ?? []) fn({ type });
  };
  const focusTaken = (posted: PostedMessage[]) =>
    posted.filter((m) => (m as { type?: string }).type === "focus_taken");

  it("tells the parent when the frame gains focus with no gesture in it", () => {
    const { posted, listeners } = runInjectedScript();
    fire(listeners, "focus");
    expect(focusTaken(posted)).toEqual([{ source: "shipit-preview", type: "focus_taken" }]);
  });

  it.each(["pointerdown", "mousedown", "touchstart", "touchend", "keydown"])(
    "stays quiet when focus follows a %s in the frame",
    (gesture) => {
      const { posted, listeners } = runInjectedScript();
      fire(listeners, gesture);
      fire(listeners, "focus");
      expect(focusTaken(posted)).toEqual([]);
    },
  );

  it("forgets the gesture once the frame loses focus", () => {
    const { posted, listeners } = runInjectedScript();
    fire(listeners, "pointerdown");
    fire(listeners, "blur");
    fire(listeners, "focus");
    expect(focusTaken(posted)).toHaveLength(1);
  });
});

describe("injected preview script — camera, microphone and screen capture", () => {
  const media = () => ({ prototype: {
    getUserMedia: vi.fn((_c?: unknown) => "stream" as unknown),
    getDisplayMedia: vi.fn((_c?: unknown) => "screen" as unknown),
  } });
  const asked = (posted: PostedMessage[]) =>
    posted.filter((m) => m.type === "media_request").map((m) => (m as { kinds?: string[] }).kinds);

  it("says what the page asks for and passes the call through", () => {
    const devices = media();
    const original = devices.prototype.getUserMedia;
    const { posted } = runInjectedScript(undefined, undefined, devices);
    const constraints = { audio: true, video: { width: 640 } };
    expect(devices.prototype.getUserMedia(constraints)).toBe("stream");
    expect(original).toHaveBeenCalledWith(constraints);
    expect(devices.prototype.getDisplayMedia()).toBe("screen");
    expect(asked(posted)).toEqual([["camera", "microphone"], ["screenCapture"]]);
  });

  it("names only the kind the call wants, and nothing for a call that wants none", () => {
    const devices = media();
    const { posted } = runInjectedScript(undefined, undefined, devices);
    devices.prototype.getUserMedia({ audio: true, video: false });
    devices.prototype.getUserMedia();
    expect(asked(posted)).toEqual([["microphone"]]);
  });

  it("does not run the page's own getters", () => {
    const devices = media();
    const { posted } = runInjectedScript(undefined, undefined, devices);
    const video = vi.fn(() => true);
    devices.prototype.getUserMedia(Object.defineProperty({}, "video", { get: video }));
    expect(video).not.toHaveBeenCalled();
    expect(asked(posted)).toEqual([]);
  });

  it("does nothing on plain http, where the page has no MediaDevices", () => {
    expect(asked(runInjectedScript().posted)).toEqual([]);
  });
});

describe("injected preview script — pointer navigation", () => {
  const AT = { pathname: "/requirements", search: "?focus=3", hash: "#req-3" };

  it("changes only the fragment in place when the rest of the URL matches", () => {
    const { nav, calls } = fakeNavigation();
    const { toolbar, location, assigned } = runInjectedScript({ ...AT }, nav);

    toolbar("navigate", { url: "https://preview.localhost:3001/requirements?focus=3#req-7" });

    expect(location.hash).toBe("#req-7");
    expect(assigned).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("does nothing at all when the destination is where the page already is", () => {
    const { nav, calls } = fakeNavigation();
    const { toolbar, location, assigned } = runInjectedScript({ ...AT }, nav);

    toolbar("navigate", { url: "https://preview.localhost:3001/requirements?focus=3#req-3" });

    expect(location.hash).toBe("#req-3");
    expect(assigned).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("removes the fragment in place rather than reloading to drop it", () => {
    const { nav, calls } = fakeNavigation();
    const { toolbar, assigned, pushed, dispatched } = runInjectedScript({ ...AT }, nav);

    toolbar("navigate", { url: "https://preview.localhost:3001/requirements?focus=3" });

    expect(assigned).toEqual([]);
    expect(calls).toEqual([]);
    expect(pushed).toEqual([[null, "", "https://preview.localhost:3001/requirements?focus=3"]]);
    expect(dispatched).toEqual([{
      type: "hashchange",
      oldURL: "https://preview.localhost:3001/requirements?focus=3#req-3",
      newURL: "https://preview.localhost:3001/requirements?focus=3",
    }]);
  });

  it("reports the new path after removing the fragment", () => {
    const { nav } = fakeNavigation();
    const { toolbar, posted, location } = runInjectedScript({ ...AT }, nav);
    // The history stub does not update location.
    const advance = () => { location.hash = ""; };

    advance();
    toolbar("navigate", { url: "https://preview.localhost:3001/requirements?focus=3" });

    expect(posted.filter((m) => m.type === "path").map((m) => m.path))
      .toEqual(["/requirements?focus=3#req-3", "/requirements?focus=3"]);
  });

  it("changes the query on the same page in place, and tells the router", () => {
    const { nav, calls } = fakeNavigation();
    const { toolbar, assigned, pushed, dispatched } = runInjectedScript({ ...AT }, nav);

    toolbar("navigate", { url: "https://preview.localhost:3001/requirements?focus=7#req-7" });

    expect(assigned).toEqual([]);
    expect(calls).toEqual([]);
    expect(pushed).toEqual([[null, "", "https://preview.localhost:3001/requirements?focus=7#req-7"]]);
    expect(dispatched).toEqual([
      { type: "popstate", state: null },
      {
        type: "hashchange",
        oldURL: "https://preview.localhost:3001/requirements?focus=3#req-3",
        newURL: "https://preview.localhost:3001/requirements?focus=7#req-7",
      },
    ]);
  });

  it("fires only popstate when the query moves but the fragment does not", () => {
    const { nav } = fakeNavigation();
    const { toolbar, dispatched } = runInjectedScript({ ...AT }, nav);

    toolbar("navigate", { url: "https://preview.localhost:3001/requirements?focus=7#req-3" });

    expect(dispatched).toEqual([{ type: "popstate", state: null }]);
  });

  it("still performs a real navigation to a different path", () => {
    const { nav, calls } = fakeNavigation();
    const { toolbar, assigned, pushed } = runInjectedScript({ ...AT }, nav);

    toolbar("navigate", { url: "https://preview.localhost:3001/orders/8842" });

    expect(calls).toEqual(["navigate:https://preview.localhost:3001/orders/8842"]);
    expect(assigned).toEqual([]);
    expect(pushed).toEqual([]);
  });

  it("falls back to location.assign without the Navigation API", () => {
    const { toolbar, assigned } = runInjectedScript({ ...AT }, undefined);

    toolbar("navigate", { url: "https://preview.localhost:3001/orders/8842" });

    expect(assigned).toEqual(["https://preview.localhost:3001/orders/8842"]);
  });

  it("swallows a rejected navigation instead of spilling it into the app's console", async () => {
    const rejections: unknown[] = [];
    const onRejection = (r: unknown) => rejections.push(r);
    process.on("unhandledRejection", onRejection);
    const { nav } = fakeNavigation({ rejectWith: "AbortError" });
    const { toolbar } = runInjectedScript({ ...AT }, nav);

    toolbar("navigate", { url: "https://preview.localhost:3001/orders/8842" });
    await new Promise((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", onRejection);

    expect(rejections).toEqual([]);
  });

  it("refuses a destination off the preview's own origin", () => {
    const { nav, calls } = fakeNavigation();
    const { toolbar, assigned } = runInjectedScript({ ...AT }, nav);

    toolbar("navigate", { url: "https://evil.example/x" });

    expect(assigned).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("ignores an unusable or absent url rather than throwing", () => {
    const { nav, calls } = fakeNavigation();
    const { toolbar, assigned } = runInjectedScript({ ...AT }, nav);

    toolbar("navigate", {});
    toolbar("navigate", { url: 42 });

    expect(assigned).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("ignores toolbar commands that did not come from the embedding window", () => {
    const { nav, calls } = fakeNavigation();
    const { toolbar, assigned, traversed } = runInjectedScript({ ...AT }, nav);

    const stranger = { postMessage: () => {} };
    toolbar("navigate", { url: "https://preview.localhost:3001/orders/8842" }, stranger);
    toolbar("reload", {}, stranger);
    toolbar("back", {}, stranger);

    expect(assigned).toEqual([]);
    expect(calls).toEqual([]);
    expect(traversed).toEqual([]);
  });
});

describe("injected preview script — home navigation", () => {
  const ROOT = "https://preview.localhost:3001/";

  it("performs a real navigation to root from a different path", () => {
    const { nav, calls } = fakeNavigation();
    const { toolbar, assigned, pushed } = runInjectedScript(
      { pathname: "/orders/8842", search: "?tab=open", hash: "" }, nav,
    );

    toolbar("navigate", { url: ROOT });

    expect(calls).toEqual([`navigate:${ROOT}`]);
    expect(assigned).toEqual([]);
    expect(pushed).toEqual([]);
  });

  it("does nothing when the preview is already at root", () => {
    const { nav, calls } = fakeNavigation();
    const { toolbar, assigned, pushed, dispatched } = runInjectedScript(
      { pathname: "/", search: "", hash: "" }, nav,
    );

    toolbar("navigate", { url: ROOT });

    expect(calls).toEqual([]);
    expect(assigned).toEqual([]);
    expect(pushed).toEqual([]);
    expect(dispatched).toEqual([]);
  });

  it("drops a query on the root path in place, and tells the router", () => {
    const { nav, calls } = fakeNavigation();
    const { toolbar, assigned, pushed, dispatched } = runInjectedScript(
      { pathname: "/", search: "?tab=open", hash: "" }, nav,
    );

    toolbar("navigate", { url: ROOT });

    expect(calls).toEqual([]);
    expect(assigned).toEqual([]);
    expect(pushed).toEqual([[null, "", ROOT]]);
    expect(dispatched).toEqual([{ type: "popstate", state: null }]);
  });

  it("returns a hash router to its root in place", () => {
    const { nav, calls } = fakeNavigation();
    const { toolbar, assigned, pushed, dispatched } = runInjectedScript(
      { pathname: "/", search: "", hash: "#/orders" }, nav,
    );

    toolbar("navigate", { url: ROOT });

    expect(calls).toEqual([]);
    expect(assigned).toEqual([]);
    expect(pushed).toEqual([[null, "", ROOT]]);
    expect(dispatched).toEqual([{
      type: "hashchange",
      oldURL: "https://preview.localhost:3001/#/orders",
      newURL: ROOT,
    }]);
  });
});

describe("the relay in a preview page", () => {
  const relay = { port: 4125, hosts: [], username: "s", credential: "secret" };
  const id = "11111111-1111-4111-8111-111111111111";
  const policy = { extraOrigins: [{ host: "shipit.example.com", protocol: "https:" }] } as unknown as
    Parameters<typeof mayCarryRelayPassword>[1];

  it("is added only when it is given, and once", () => {
    const page = "<html><head></head></html>";
    expect(injectPreviewBootstrap(page, {})).not.toContain(WEBRTC_RELAY_MARKER);
    const once = injectPreviewBootstrap(page, {}, relay);
    expect(once).toContain(`${WEBRTC_RELAY_MARKER}="`);
    expect(injectPreviewBootstrap(once, {}, relay).split(`${WEBRTC_RELAY_MARKER}="`)).toHaveLength(2);
  });

  it("may run under the page's own content security policy", () => {
    const hash = createHash("sha256").update(WEBRTC_RELAY_SOURCE).digest("base64");
    expect(allowPreviewBootstrapInCsp("script-src 'self'", { webrtc: true })).toContain(`'sha256-${hash}'`);
    expect(allowPreviewBootstrapInCsp("script-src 'self'")).not.toContain(hash);
  });

  it.each(["localhost:4123", "100-64-0-7.sslip.io:4123", "machine.tail1234.ts.net", "shipit.example.com"])(
    "is given to a page under ShipIt's own name %s", (name) => {
      expect(mayCarryRelayPassword({ host: `${id}--3000.${name}` }, policy)).toBe(true);
    },
  );

  // The proxy answers to any name, so a website could point one of its own at ShipIt.
  it.each(["evil.example", "evil.example:4123", "shipit.example.com.evil.example", "evil.localhost.example", "com", "com.", "COM:4123"])(
    "is not given to a page under another website's name %s", (name) => {
      expect(mayCarryRelayPassword({ host: `${id}--3000.${name}` }, policy)).toBe(false);
    },
  );

  it("is not given to a cross-origin read, or to a request that names no host", () => {
    const host = `${id}--3000.localhost:4123`;
    expect(mayCarryRelayPassword({ host, origin: "https://evil.example" }, policy)).toBe(false);
    expect(mayCarryRelayPassword({ host, origin: "null" }, policy)).toBe(false);
    expect(mayCarryRelayPassword({}, policy)).toBe(false);
  });
});

describe("allowPreviewBootstrapInCsp", () => {
  it("replaces script-src none with exact injected-script hashes", () => {
    const result = allowPreviewBootstrapInCsp("default-src 'self'; script-src 'none'; connect-src 'self'");
    expect(result).not.toContain("script-src 'none'");
    expect(result.match(/'sha256-[^']+'/g)).toHaveLength(3);
    expect(result).toContain("connect-src 'self'");
  });

  it("adds the hashes to an explicit script-src-elem, which governs inline scripts", () => {
    const result = allowPreviewBootstrapInCsp("script-src 'self'; script-src-elem 'self'");
    const elem = result.split("; ").find((part) => part.startsWith("script-src-elem "));
    expect(elem?.match(/'sha256-[^']+'/g)).toHaveLength(3);
    expect(elem).toContain("'self'");
  });

  it("matches directive names case-insensitively and after any whitespace", () => {
    const result = allowPreviewBootstrapInCsp("SCRIPT-SRC 'self'; script-src-elem\t'none', Script-Src-Elem 'self'");
    const [first, second] = result.split(", ").map((policy) => policy.split("; "));
    expect(first).toHaveLength(2);
    expect(second.map((part) => part.split(" ")[0])).toEqual(["Script-Src-Elem"]);
    for (const part of [...first, ...second]) expect(part.match(/'sha256-[^']+'/g)).toHaveLength(3);
    expect(result).not.toContain("'none'");
  });

  it("adds a script directive when only default-src exists", () => {
    expect(allowPreviewBootstrapInCsp("default-src 'none'")).toMatch(/script-src 'sha256-/);
  });

  // A browser ignores 'unsafe-inline' beside a hash, so adding one would stop the page's own scripts.
  it.each([
    "script-src 'self' 'unsafe-inline'",
    "script-src 'unsafe-inline' 'nonce-'",
    "script-src 'self'; script-src-elem 'self' 'UNSAFE-INLINE'",
    "default-src 'self' 'unsafe-inline'",
    "frame-ancestors 'self'",
  ])("leaves the directive alone where inline scripts already run: %s", (policy) => {
    const governing = policy.split("; ").at(-1);
    const result = allowPreviewBootstrapInCsp(policy).split("; ");
    expect(result).toContain(governing);
    expect(result).toHaveLength(policy.split("; ").length);
  });

  it.each(["'nonce-abc'", "'sha256-abc='", "'strict-dynamic'"])("adds the hashes where %s turns 'unsafe-inline' off", (source) => {
    const result = allowPreviewBootstrapInCsp(`script-src 'unsafe-inline' ${source}`);
    expect(result).toContain(source);
    expect(result.match(/'sha256-[^']{20,}'/g)).toHaveLength(3);
  });

  it("keeps the sources that scripts had from default-src", () => {
    expect(allowPreviewBootstrapInCsp("default-src 'self' https://cdn.example"))
      .toMatch(/^default-src 'self' https:\/\/cdn\.example; script-src 'self' https:\/\/cdn\.example 'sha256-/);
  });

  // The embed resolver's map rides as an attribute precisely so the hashed body
  // stays constant; a map baked into the body would invalidate this hash on
  // every response and silently disable the script on any page with a CSP.
  it("covers the embed resolver whatever session map it carries", () => {
    const result = allowPreviewBootstrapInCsp("script-src 'none'");
    const maps: Record<string, number>[] = [{ web: 3000 }, { a: 1, b: 2 }];
    for (const ports of maps) {
      const body = buildEmbedResolverScript(ports)
        .replace(/^<script[^>]*>/, "")
        .replace(/<\/script>$/, "");
      const hash = createHash("sha256").update(body).digest("base64");
      expect(result).toContain(`'sha256-${hash}'`);
    }
  });
});
