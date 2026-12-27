import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { McpServerSettings } from "./McpServerSettings.js";
import { useMcpStore } from "../stores/mcp-store.js";
import type { McpServerConfig, McpServerSignIn } from "../../server/shared/types.js";

const tunes: McpServerConfig = { name: "tunes", type: "http", url: "https://mcp.example.com/mcp", enabled: true };
const AUTHORIZE = "https://login.example.net/authorize?state=s";

class FakeChannel {
  static open: FakeChannel[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  constructor(readonly name: string) { FakeChannel.open.push(this); }
  close(): void { FakeChannel.open = FakeChannel.open.filter((c) => c !== this); }
}

/** What the callback page sends. */
function callbackSays(data: unknown): void {
  for (const channel of [...FakeChannel.open]) channel.onmessage?.({ data });
}

describe("sign-in on a hand-added MCP server's row (docs/344-mcp-server-sign-in req 1)", () => {
  let servers: McpServerConfig[];
  let signIns: Record<string, McpServerSignIn>;
  let calls: string[];
  let signInAnswer: () => Response;
  let popup: { opener: unknown; location: { href: string }; close: () => void };
  let open: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    useMcpStore.getState().reset();
    servers = [tunes];
    signIns = {};
    calls = [];
    FakeChannel.open = [];
    popup = { opener: window, location: { href: "" }, close: vi.fn() };
    open = vi.fn(() => popup);
    vi.stubGlobal("BroadcastChannel", FakeChannel);
    vi.stubGlobal("open", open);
    signInAnswer = () => new Response(JSON.stringify({
      authorizeUrl: AUTHORIZE, source: "server_tunes", state: "s",
      prompt: {
        serverHost: "mcp.example.com", loginHost: "login.example.net", tokenHost: "login.example.net",
        scopes: ["library:read", "credits:spend"],
      },
    }));
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      const call = `${init?.method ?? "GET"} ${input}`;
      calls.push(call);
      if (call === "GET /api/mcp-servers") return Promise.resolve(new Response(JSON.stringify({ servers, signIns })));
      if (call === "POST /api/mcp-servers/tunes/sign-in") return Promise.resolve(signInAnswer());
      if (call === "DELETE /api/mcp-servers/tunes/sign-in") {
        signIns = {};
        return Promise.resolve(new Response("{}"));
      }
      return Promise.resolve(new Response(JSON.stringify({ providers: [] })));
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const row = async () => within(await screen.findByTestId("mcp-server-tunes"));
  const openConfirm = async () => {
    render(<McpServerSettings />);
    fireEvent.click(await (await row()).findByRole("button", { name: "Connect tunes" }));
    return within(await screen.findByTestId("mcp-sign-in-tunes"));
  };

  it("names the login host and the scopes before any window opens, and opens it on Continue", async () => {
    const confirm = await openConfirm();
    expect(confirm.getByText("login.example.net")).toBeTruthy();
    expect(confirm.getByText("mcp.example.com")).toBeTruthy();
    expect(confirm.getByText("library:read, credits:spend")).toBeTruthy();
    expect(open).not.toHaveBeenCalled();

    fireEvent.click(confirm.getByRole("button", { name: "Continue to login.example.net" }));
    expect(popup.location.href).toBe(AUTHORIZE);
    expect(popup.opener).toBeNull();
    expect(await (await row()).findByText(/Finish the sign-in/)).toBeTruthy();

    signIns = { tunes: { connected: true, needsReconnect: false, issuer: "https://login.example.net" } };
    callbackSays({ source: "server_other", ok: true });
    callbackSays({ source: "server_tunes", ok: true });
    expect(await (await row()).findByText("● Signed in")).toBeTruthy();
    expect((await row()).getByRole("button", { name: "Reconnect tunes" })).toBeTruthy();
    expect((await row()).getByRole("button", { name: "Disconnect tunes" })).toBeTruthy();
    expect(FakeChannel.open).toHaveLength(0);
  });

  it("names the token host when it is another one", async () => {
    signInAnswer = () => new Response(JSON.stringify({
      authorizeUrl: AUTHORIZE, source: "server_tunes",
      prompt: { serverHost: "a.example", loginHost: "b.example", tokenHost: "c.example", scopes: [] },
    }));
    expect((await openConfirm()).getByText("c.example")).toBeTruthy();
  });

  it("Cancel before and during the sign-in leaves the row as it was", async () => {
    const confirm = await openConfirm();
    fireEvent.click(confirm.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("mcp-sign-in-tunes")).toBeNull();
    expect(open).not.toHaveBeenCalled();

    fireEvent.click((await row()).getByRole("button", { name: "Connect tunes" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue to login.example.net" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel the sign-in to tunes" }));
    await waitFor(() => expect(popup.close).toHaveBeenCalled());
    expect(screen.queryByRole("alert")).toBeNull();
    expect((await row()).getByRole("button", { name: "Connect tunes" })).toBeTruthy();
  });

  it("keeps a new sign-in when the cancelled one ends after it", async () => {
    const confirm = await openConfirm();
    fireEvent.click(confirm.getByRole("button", { name: "Continue to login.example.net" }));
    const answer = globalThis.fetch;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      if (input === "/api/mcp-servers") await gate;
      return answer(input, init);
    });

    fireEvent.click(await screen.findByRole("button", { name: "Cancel the sign-in to tunes" }));
    fireEvent.click((await row()).getByRole("button", { name: "Connect tunes" }));
    await screen.findByTestId("mcp-sign-in-tunes");
    await act(async () => { release(); await new Promise((resolve) => { setTimeout(resolve, 20); }); });
    expect(screen.getByTestId("mcp-sign-in-tunes")).toBeInTheDocument();
  });

  it("shows why a sign-in failed: at the start, on the login page, and when the popup is blocked", async () => {
    signInAnswer = () => new Response(JSON.stringify({ error: "did not ask for OAuth" }), { status: 502 });
    render(<McpServerSettings />);
    fireEvent.click(await (await row()).findByRole("button", { name: "Connect tunes" }));
    expect((await screen.findByRole("alert")).textContent).toBe("did not ask for OAuth");

    signInAnswer = () => new Response(JSON.stringify({
      authorizeUrl: AUTHORIZE, source: "server_tunes",
      prompt: { serverHost: "a", loginHost: "b", tokenHost: "b", scopes: [] },
    }));
    const proceed = async () => {
      fireEvent.click((await row()).getByRole("button", { name: "Connect tunes" }));
      fireEvent.click(await screen.findByRole("button", { name: "Continue to b" }));
    };
    await proceed();
    callbackSays({ source: "server_tunes", ok: false, message: "You said no" });
    expect((await screen.findByRole("alert")).textContent).toBe("You said no");

    open.mockReturnValueOnce(null);
    await proceed();
    expect((await screen.findByRole("alert")).textContent).toMatch(/Popup was blocked/);
  });

  it("does not wait forever for a window the user closed", async () => {
    const confirm = await openConfirm();
    vi.useFakeTimers();
    try {
      fireEvent.click(confirm.getByRole("button", { name: "Continue to login.example.net" }));
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    } finally {
      vi.useRealTimers();
    }
    expect((await screen.findByRole("alert")).textContent).toMatch(/not finished in 10 minutes/);
  });

  it("offers a reconnect when the sign-in has ended, and disconnects", async () => {
    signIns = { tunes: { connected: true, needsReconnect: true, issuer: "https://login.example.net" } };
    render(<McpServerSettings />);
    expect(await (await row()).findByText(/Sign-in ended/)).toBeTruthy();
    fireEvent.click((await row()).getByRole("button", { name: "Disconnect tunes" }));
    expect(await (await row()).findByRole("button", { name: "Connect tunes" })).toBeTruthy();
    expect(calls).toContain("DELETE /api/mcp-servers/tunes/sign-in");
  });

  it("is not offered where the server has its own credential, or is not HTTP", async () => {
    servers = [
      { ...tunes, headers: { authorization: "$secret:mcp__tunes__x" } },
      { name: "local", type: "stdio", command: "npx", enabled: true },
    ];
    render(<McpServerSettings />);
    await screen.findByTestId("mcp-server-local");
    expect(screen.queryByRole("button", { name: /^Connect/ })).toBeNull();
  });
});
