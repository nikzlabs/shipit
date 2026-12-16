import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SettingsProposalCard } from "../SettingsProposalCard.js";
import { useMcpStore } from "../../stores/mcp-store.js";
import type {
  McpServerConfig,
  McpServerSignIn,
  SettingsProposalCard as CardData,
} from "../../../server/shared/types.js";

const AUTHORIZE = "https://login.example.net/authorize?state=s";
const tunes: McpServerConfig = { name: "tunes", type: "http", url: "https://mcp.example.com/mcp", enabled: true };
const created = (over: Partial<CardData> = {}): CardData => ({
  cardId: "set-1",
  target: { key: "mcp.servers", item: "tunes" },
  label: "MCP servers",
  description: "Tools from MCP servers.",
  path: "Settings › Integrations",
  from: "no such server",
  to: "created",
  operation: "add",
  phase: "applied",
  createdAt: "2026-12-16T00:00:00.000Z",
  outcome: "created the tunes MCP server",
  ...over,
});

class FakeChannel {
  static open: FakeChannel[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  constructor(readonly name: string) { FakeChannel.open.push(this); }
  postMessage(data: unknown): void {
    for (const channel of FakeChannel.open) if (channel !== this) channel.onmessage?.({ data });
  }
  close(): void { FakeChannel.open = FakeChannel.open.filter((c) => c !== this); }
}
const callbackSays = (data: unknown): void => {
  for (const channel of [...FakeChannel.open]) channel.onmessage?.({ data });
};

describe("sign-in on an applied MCP server card (docs/299-agent-settings-access req 15)", () => {
  let servers: McpServerConfig[];
  let signIns: Record<string, McpServerSignIn>;
  let calls: string[];
  let listAnswer: () => Promise<Response>;
  let signInAnswer: () => Response;
  let finishAnswer: (body: string) => Response;
  let popup: { opener: unknown; location: { href: string }; close: () => void };

  beforeEach(() => {
    useMcpStore.getState().reset();
    servers = [tunes];
    signIns = {};
    calls = [];
    FakeChannel.open = [];
    popup = { opener: window, location: { href: "" }, close: vi.fn() };
    finishAnswer = () => new Response("{}", { status: 404 });
    vi.stubGlobal("BroadcastChannel", FakeChannel);
    vi.stubGlobal("open", vi.fn(() => popup));
    listAnswer = () => Promise.resolve(new Response(JSON.stringify({ servers, signIns })));
    signInAnswer = () => new Response(JSON.stringify({
      authorizeUrl: AUTHORIZE, source: "server_tunes",
      prompt: { serverHost: "mcp.example.com", loginHost: "login.example.net", tokenHost: "login.example.net", scopes: ["library:read"] },
    }));
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      const call = `${init?.method ?? "GET"} ${input}`;
      calls.push(call);
      if (call === "GET /api/mcp-servers") return listAnswer();
      if (call === "POST /api/mcp-servers/tunes/sign-in") return Promise.resolve(signInAnswer());
      if (call === "POST /api/mcp-servers/tunes/sign-in/finish") return Promise.resolve(finishAnswer(init?.body as string));
      return Promise.resolve(new Response("{}", { status: 404 }));
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("offers Connect, names the login host and the access, and says Signed in afterwards", async () => {
    render(<SettingsProposalCard card={created()} />);
    expect(await screen.findByText("● Not signed in")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Connect tunes" }));

    const confirm = within(await screen.findByTestId("mcp-sign-in-tunes"));
    expect(confirm.getByText("login.example.net")).toBeInTheDocument();
    expect(confirm.getByText("library:read")).toBeInTheDocument();
    fireEvent.click(confirm.getByRole("button", { name: "Continue to login.example.net" }));
    expect(popup.location.href).toBe(AUTHORIZE);
    expect(await screen.findByText(/Finish the sign-in/)).toBeInTheDocument();

    signIns = { tunes: { connected: true, needsReconnect: false, issuer: "https://login.example.net" } };
    callbackSays({ source: "server_tunes", ok: true });
    expect(await screen.findByText("● Signed in")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /tunes/ })).not.toBeInTheDocument();
  });

  it("finishes from a pasted address when the server refuses ShipIt's address (docs/344-mcp-server-sign-in req 10)", async () => {
    signInAnswer = () => new Response(JSON.stringify({
      authorizeUrl: AUTHORIZE, source: "server_tunes", pasteBack: true,
      prompt: { serverHost: "mcp.example.com", loginHost: "login.example.net", tokenHost: "login.example.net", scopes: [] },
    }));
    const LANDED = "http://127.0.0.1/api/mcp-servers/oauth/callback?code=c&state=s";
    finishAnswer = (body) => (JSON.parse(body) as { address: string }).address === LANDED
      ? new Response(JSON.stringify({ ok: true, message: "Connected to tunes." }))
      : new Response(JSON.stringify({ error: "This address has no sign-in code." }), { status: 400 });
    render(<SettingsProposalCard card={created()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect tunes" }));
    expect(await screen.findByText(/does not accept ShipIt's plain-HTTP address/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Continue to login.example.net" }));

    // A tab, so the user can copy its address.
    expect(window.open).toHaveBeenCalledWith("about:blank", "shipit-mcp-sign-in-tunes", undefined);
    expect(popup.location.href).toBe(AUTHORIZE);
    const field = await screen.findByRole("textbox", { name: "Address the sign-in to tunes ended on" });

    fireEvent.change(field, { target: { value: "http://127.0.0.1/api/mcp-servers/oauth/callback?state=s" } });
    fireEvent.click(screen.getByRole("button", { name: "Finish sign-in" }));
    expect((await screen.findByRole("alert")).textContent).toBe("This address has no sign-in code.");

    signIns = { tunes: { connected: true, needsReconnect: false, issuer: "https://login.example.net" } };
    fireEvent.change(field, { target: { value: ` ${LANDED} ` } });
    fireEvent.click(screen.getByRole("button", { name: "Finish sign-in" }));
    expect(await screen.findByText("● Signed in")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(popup.close).toHaveBeenCalled();
  });

  it("ends the paste step when the sign-in lands another way, such as a forwarded port", async () => {
    signInAnswer = () => new Response(JSON.stringify({
      authorizeUrl: AUTHORIZE, source: "server_tunes", pasteBack: true,
      prompt: { serverHost: "a", loginHost: "b", tokenHost: "b", scopes: [] },
    }));
    signIns = { tunes: { connected: true, needsReconnect: true, issuer: "https://login.example.net" } };
    render(<SettingsProposalCard card={created({ target: { key: "mcp.servers[].enabled", item: "tunes" }, operation: "set" })} />);
    fireEvent.click(await screen.findByRole("button", { name: "Reconnect tunes" }));
    // The agent saw the server ask for a sign-in before this one.
    act(() => useMcpStore.setState({ statuses: { tunes: { state: "failed", reason: "auth required" } } }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue to b" }));
    await screen.findByRole("textbox", { name: "Address the sign-in to tunes ended on" });

    signIns = { tunes: { connected: true, needsReconnect: false, issuer: "https://login.example.net" } };
    await act(() => useMcpStore.getState().fetchServers());
    expect(await screen.findByText("● Signed in")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /tunes/ })).not.toBeInTheDocument();
    await waitFor(() => expect(popup.close).toHaveBeenCalled());
  });

  it("shows Signed in after a paste even when the list cannot be read again", async () => {
    signInAnswer = () => new Response(JSON.stringify({
      authorizeUrl: AUTHORIZE, source: "server_tunes", pasteBack: true,
      prompt: { serverHost: "a", loginHost: "b", tokenHost: "b", scopes: [] },
    }));
    finishAnswer = () => new Response(JSON.stringify({
      ok: true, message: "Connected to tunes.",
      signIn: { connected: true, needsReconnect: false, issuer: "https://login.example.net" },
    }));
    render(<SettingsProposalCard card={created()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect tunes" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue to b" }));
    const field = await screen.findByRole("textbox", { name: "Address the sign-in to tunes ended on" });
    listAnswer = () => Promise.resolve(new Response(JSON.stringify({ error: "orchestrator down" }), { status: 500 }));
    fireEvent.change(field, { target: { value: "http://127.0.0.1/api/mcp-servers/oauth/callback?code=c&state=s" } });
    fireEvent.click(screen.getByRole("button", { name: "Finish sign-in" }));
    expect(await screen.findByText("● Signed in")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("shows a failed sign-in on the card, with Try again", async () => {
    signInAnswer = () => new Response(JSON.stringify({ error: "did not ask for OAuth" }), { status: 502 });
    render(<SettingsProposalCard card={created()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect tunes" }));
    expect((await screen.findByRole("alert")).textContent).toBe("did not ask for OAuth");

    signInAnswer = () => new Response(JSON.stringify({
      authorizeUrl: AUTHORIZE, source: "server_tunes",
      prompt: { serverHost: "a", loginHost: "b", tokenHost: "b", scopes: [] },
    }));
    fireEvent.click(screen.getByRole("button", { name: "Try again: sign in to tunes" }));
    expect(await screen.findByRole("button", { name: "Continue to b" })).toBeInTheDocument();
  });

  it("drops a failure once the server is signed in elsewhere", async () => {
    signInAnswer = () => new Response(JSON.stringify({ error: "replaced" }), { status: 502 });
    render(<SettingsProposalCard card={created()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect tunes" }));
    await screen.findByRole("alert");

    signIns = { tunes: { connected: true, needsReconnect: false, issuer: "https://login.example.net" } };
    await act(() => useMcpStore.getState().fetchServers());
    expect(screen.getByText("● Signed in")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /tunes/ })).not.toBeInTheDocument();

    signIns = { tunes: { connected: true, needsReconnect: true, issuer: "https://login.example.net" } };
    await act(() => useMcpStore.getState().fetchServers());
    expect(screen.getByRole("button", { name: "Reconnect tunes" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("offers Reconnect on a card that changed the server, when its sign-in ended", async () => {
    signIns = { tunes: { connected: true, needsReconnect: true, issuer: "https://login.example.net" } };
    render(<SettingsProposalCard card={created({ target: { key: "mcp.servers[].enabled", item: "tunes" }, operation: "set" })} />);
    expect(await screen.findByText(/Sign-in ended/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reconnect tunes" })).toBeInTheDocument();
  });

  it("fetches again after a list that was already loading when the server was created", async () => {
    let release!: () => void;
    listAnswer = () => new Promise((resolve) => {
      release = () => resolve(new Response(JSON.stringify({ servers: [], signIns: {} })));
    });
    const stale = useMcpStore.getState().fetchServers();
    render(<SettingsProposalCard card={created()} />);
    listAnswer = () => Promise.resolve(new Response(JSON.stringify({ servers, signIns })));
    release();
    await act(() => stale);
    expect(await screen.findByText("● Not signed in")).toBeInTheDocument();
    expect(calls.filter((c) => c === "GET /api/mcp-servers")).toHaveLength(2);
  });

  it("says so when the server list cannot be read", async () => {
    listAnswer = () => Promise.resolve(new Response(JSON.stringify({ error: "orchestrator down" }), { status: 500 }));
    render(<SettingsProposalCard card={created()} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/Could not read the sign-in state: orchestrator down/);
  });

  it("does not show another MCP action's error as its own, during its read or after it", async () => {
    servers = [];
    let release!: () => void;
    listAnswer = () => new Promise((resolve) => {
      release = () => resolve(new Response(JSON.stringify({ servers, signIns })));
    });
    render(<SettingsProposalCard card={created()} />);
    await waitFor(() => expect(calls).toContain("GET /api/mcp-servers"));
    act(() => useMcpStore.setState({ error: "could not delete another server" }));
    await act(async () => release());
    await waitFor(() => expect(useMcpStore.getState().loading).toBe(false));
    act(() => useMcpStore.setState({ error: "could not delete a third server" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("is not offered on a removal, before Apply, on an old card, or for a server with its own credential", async () => {
    servers = [{ ...tunes, headers: { authorization: "$secret:mcp__tunes__x" } }, { ...tunes, name: "other" }];
    const { rerender } = render(<SettingsProposalCard card={created()} />);
    await waitFor(() => expect(useMcpStore.getState().servers).toHaveLength(2));
    expect(screen.queryByText("● Not signed in")).not.toBeInTheDocument();

    for (const over of [
      { operation: "remove" as const },
      { phase: "pending" as const },
      { phase: "dismissed" as const },
      { operation: undefined },
    ]) {
      rerender(<SettingsProposalCard card={created({ target: { key: "mcp.servers", item: "other" }, ...over })} />);
      expect(screen.queryByText("● Not signed in")).not.toBeInTheDocument();
    }
    rerender(<SettingsProposalCard card={created({ target: { key: "mcp.servers", item: "other" } })} />);
    expect(screen.getByText("● Not signed in")).toBeInTheDocument();
  });
});
