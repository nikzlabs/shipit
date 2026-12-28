import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { McpServerSettings } from "./McpServerSettings.js";
import { useMcpStore } from "../stores/mcp-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { useSessionStore } from "../stores/session-store.js";
import type { McpServerConfig } from "../../server/shared/types.js";

const stdioConfig: McpServerConfig = {
  name: "linear",
  type: "stdio",
  command: "npx",
  args: ["-y", "@anthropic-ai/linear-mcp"],
  env: { LINEAR_API_KEY: "$secret:mcp__linear__LINEAR_API_KEY" },
  enabled: true,
};

const notionServer: McpServerConfig = {
  name: "notion",
  type: "http",
  url: "https://mcp.notion.com/mcp",
  headers: { Authorization: "Bearer $platform:notion_oauth" },
  enabled: true,
};

function notionProvider(connected: boolean) {
  return {
    id: "notion_oauth",
    label: "Notion",
    description: "Connect to your Notion workspace.",
    mcpUrl: "https://mcp.notion.com/mcp",
    defaultServerName: "notion",
    status: { source: "notion_oauth", connected },
  };
}

const originalFetch = globalThis.fetch;

class FakeFetch {
  routes: { match: RegExp; method: string; respond: (body: unknown) => { status?: number; body: unknown } }[] = [];
  calls: { method: string; url: string; body?: unknown }[] = [];

  on(method: string, match: RegExp, respond: (body: unknown) => unknown): this {
    this.routes.push({
      match,
      method,
      respond: (body) => {
        const r = respond(body) as { status?: number; body: unknown };
        if (r && typeof r === "object" && "body" in r) return r;
        return { status: 200, body: r };
      },
    });
    return this;
  }

  install(): void {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : (input as URL).toString();
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(init.body as string) as unknown) : undefined;
      this.calls.push({ method, url, body });
      const route = this.routes.find((r) => r.method === method && r.match.test(url));
      if (!route) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: `no fake route for ${method} ${url}` }), { status: 404 }),
        );
      }
      const { status = 200, body: respBody } = route.respond(body);
      return Promise.resolve(new Response(JSON.stringify(respBody), { status }));
    }) as typeof fetch;
  }
}

function fakeServers(servers: McpServerConfig[], providers: ReturnType<typeof notionProvider>[] = []): FakeFetch {
  const fake = new FakeFetch();
  fake.on("GET", /^\/api\/mcp-servers$/, () => ({ servers }));
  fake.on("GET", /\/oauth\/providers$/, () => ({ providers }));
  fake.install();
  return fake;
}

async function openEditor(name: string): Promise<void> {
  await waitFor(() => {
    expect(screen.getByTestId(`mcp-server-${name}`)).toBeInTheDocument();
  });
  fireEvent.click(screen.getByRole("button", { name: `Edit ${name}` }));
}

async function savedBody(fake: FakeFetch) {
  await waitFor(() => {
    expect(fake.calls.some((c) => c.method === "PUT")).toBe(true);
  });
  return fake.calls.find((c) => c.method === "PUT")!.body as {
    config: { env?: Record<string, string>; headers?: Record<string, string> };
    secrets: Record<string, string>;
  };
}

function renderPanel({ activeSession = false } = {}) {
  useSessionStore.getState().setSessionId(activeSession ? "session-1" : undefined);
  render(<McpServerSettings />);
}

describe("McpServerSettings (docs/088)", () => {
  beforeEach(() => {
    useMcpStore.getState().reset();
    useSessionStore.getState().setSessionId(undefined);
  });

  afterEach(() => {
    cleanup();
    useSessionStore.getState().setSessionId(undefined);
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("renders the empty state when no servers exist", async () => {
    fakeServers([]);
    renderPanel();
    await waitFor(() => {
      expect(screen.getByText(/No MCP servers configured/)).toBeInTheDocument();
    });
  });

  it("lists existing servers and shows the add button", async () => {
    fakeServers([stdioConfig]);
    renderPanel({ activeSession: true });
    await waitFor(() => {
      expect(screen.getByTestId("mcp-server-linear")).toBeInTheDocument();
    });
    expect(screen.getByTestId("mcp-add-server")).toBeInTheDocument();
  });

  it("renders a per-server status badge from useMcpStore.statuses", async () => {
    fakeServers([stdioConfig]);
    renderPanel({ activeSession: true });
    await waitFor(() => {
      expect(screen.getByTestId("mcp-server-linear")).toBeInTheDocument();
    });

    useMcpStore.getState().applyStatus("linear", "failed", "missing secret: LINEAR_API_KEY");

    await waitFor(() => {
      expect(screen.getByText(/failed — missing secret: LINEAR_API_KEY/)).toBeInTheDocument();
    });
  });

  it("disables the Test button when no session is active", async () => {
    fakeServers([stdioConfig]);
    renderPanel();
    await waitFor(() => {
      expect(screen.getByTestId("mcp-server-linear")).toBeInTheDocument();
    });
    const testBtn = screen.getByRole("button", { name: "Test" });
    expect(testBtn).toBeDisabled();
  });

  it("shows the add form when '+ Add MCP Server' is clicked", async () => {
    fakeServers([]);
    renderPanel();
    await waitFor(() => {
      expect(screen.getByTestId("mcp-add-server")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("mcp-add-server"));
    expect(screen.getByTestId("mcp-server-form")).toBeInTheDocument();
    expect(screen.getByText("Add MCP Server")).toBeInTheDocument();
  });

  it("surfaces a validation error for invalid names", async () => {
    fakeServers([]);
    renderPanel();
    await waitFor(() => {
      expect(screen.getByTestId("mcp-add-server")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("mcp-add-server"));

    const nameInput = screen.getByPlaceholderText("sentry");
    fireEvent.change(nameInput, { target: { value: "Bad-Name" } });

    fireEvent.click(screen.getByRole("button", { name: "Save MCP server" }));

    await waitFor(() => {
      expect(
        screen.getByText(/Name must be lowercase alphanumeric/),
      ).toBeInTheDocument();
    });
  });

  it("requires a command for stdio servers", async () => {
    fakeServers([]);
    renderPanel();
    fireEvent.click(await screen.findByTestId("mcp-add-server"));

    fireEvent.change(screen.getByPlaceholderText("sentry"), {
      target: { value: "ok" },
    });
    const commandInput = screen.getByPlaceholderText("npx") as HTMLInputElement;
    fireEvent.change(commandInput, { target: { value: "" } });

    fireEvent.click(screen.getByRole("button", { name: "Save MCP server" }));

    await waitFor(() => {
      expect(
        screen.getByText(/Command is required for stdio servers/),
      ).toBeInTheDocument();
    });
  });

  it("displays the store-level error banner when one is set", async () => {
    const fake = new FakeFetch();
    fake.on("GET", /^\/api\/mcp-servers$/, () => ({
      status: 500,
      body: { error: "backend unavailable" },
    }));
    fake.on("GET", /\/oauth\/providers$/, () => ({ providers: [] }));
    fake.install();

    renderPanel();

    await waitFor(() => {
      expect(screen.getByText("backend unavailable")).toBeInTheDocument();
    });
  });

  it("populates the form when editing an existing server (secrets are NOT echoed)", async () => {
    fakeServers([stdioConfig]);
    renderPanel();
    await openEditor("linear");
    expect(screen.getByText('Edit "linear"')).toBeInTheDocument();

    expect(screen.getByDisplayValue("LINEAR_API_KEY")).toBeInTheDocument();
    const valueInputs = screen.getAllByPlaceholderText("(unchanged)");
    expect(valueInputs).toHaveLength(1);
    expect((valueInputs[0] as HTMLInputElement).value).toBe("");
  });

  it("submits a rename with no secrets at all, so the server must carry them (planning#565)", async () => {
    const fake = fakeServers([stdioConfig]);
    fake.on("PUT", /\/api\/mcp-servers\/linear$/, () => ({ server: stdioConfig }));
    renderPanel();
    await openEditor("linear");

    fireEvent.change(screen.getByDisplayValue("linear"), { target: { value: "linearprod" } });
    fireEvent.click(screen.getByRole("button", { name: "Save MCP server" }));

    const body = await savedBody(fake);
    expect(body.config.env).toEqual({
      LINEAR_API_KEY: "$secret:mcp__linearprod__LINEAR_API_KEY",
    });
    expect(body.secrets).toEqual({});
  });

  it("keeps a reference expression the form cannot represent, moving it on rename", async () => {
    // A header whose value wraps the reference, under a key that is not the
    // secret's name — the shape an agent-written config has.
    const sentry: McpServerConfig = {
      name: "sentry",
      type: "http",
      url: "https://mcp.sentry.dev/mcp",
      headers: { Authorization: "Bearer $secret:mcp__sentry__TOKEN" },
      enabled: true,
    };
    const fake = fakeServers([sentry]);
    fake.on("PUT", /\/api\/mcp-servers\/sentry$/, () => ({ server: sentry }));
    renderPanel();
    await openEditor("sentry");

    fireEvent.change(screen.getByDisplayValue("sentry"), { target: { value: "sentryprod" } });
    fireEvent.click(screen.getByRole("button", { name: "Save MCP server" }));

    const body = await savedBody(fake);
    expect(body.config.headers).toEqual({
      Authorization: "Bearer $secret:mcp__sentryprod__TOKEN",
    });
  });

  it("writes a typed value to the secret its own row refers to", async () => {
    // Two rows whose keys are not their secrets' names: deriving the target
    // from the key would write this row's value into the other row's secret.
    const aliased: McpServerConfig = {
      name: "linear",
      type: "stdio",
      command: "npx",
      env: {
        API_KEY: "$secret:mcp__linear__TOKEN",
        BACKUP: "$secret:mcp__linear__API_KEY",
      },
      enabled: true,
    };
    const fake = fakeServers([aliased]);
    fake.on("PUT", /\/api\/mcp-servers\/linear$/, () => ({ server: aliased }));
    renderPanel();
    await openEditor("linear");

    fireEvent.change(screen.getByLabelText("Environment variables — value 1"), {
      target: { value: "rotated" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save MCP server" }));

    const body = await savedBody(fake);
    expect(body.secrets).toEqual({ mcp__linear__TOKEN: "rotated" });
    expect(body.config.env).toEqual(aliased.env);
  });

  it("gives a new row its own secret when the derived name is already referenced", async () => {
    // The state a key rename leaves behind: the row is called TOKEN, its secret
    // is still called API_KEY. Adding an API_KEY row must not land on it.
    const renamedRow: McpServerConfig = {
      name: "linear",
      type: "stdio",
      command: "npx",
      env: { TOKEN: "$secret:mcp__linear__API_KEY" },
      enabled: true,
    };
    const fake = fakeServers([renamedRow]);
    fake.on("PUT", /\/api\/mcp-servers\/linear$/, () => ({ server: renamedRow }));
    renderPanel();
    await openEditor("linear");

    fireEvent.click(screen.getByRole("button", { name: "+ Add variable" }));
    fireEvent.change(screen.getByLabelText("Environment variables — name 2"), {
      target: { value: "API_KEY" },
    });
    fireEvent.change(screen.getByLabelText("Environment variables — value 2"), {
      target: { value: "fresh" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save MCP server" }));

    const body = await savedBody(fake);
    expect(body.config.env?.TOKEN).toBe("$secret:mcp__linear__API_KEY");
    expect(body.secrets).toEqual({ mcp__linear__API_KEY_2: "fresh" });
    expect(body.config.env?.API_KEY).toBe("$secret:mcp__linear__API_KEY_2");
  });

  it("rotates the right secret when one expression names it more than once", async () => {
    const repeated: McpServerConfig = {
      name: "linear",
      type: "stdio",
      command: "npx",
      env: {
        API_KEY: "$secret:mcp__linear__TOKEN $secret:mcp__linear__TOKEN",
        BACKUP: "$secret:mcp__linear__API_KEY",
      },
      enabled: true,
    };
    const fake = fakeServers([repeated]);
    fake.on("PUT", /\/api\/mcp-servers\/linear$/, () => ({ server: repeated }));
    renderPanel();
    await openEditor("linear");

    fireEvent.change(screen.getByLabelText("Environment variables — value 1"), {
      target: { value: "rotated" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save MCP server" }));

    const body = await savedBody(fake);
    expect(body.secrets).toEqual({ mcp__linear__TOKEN: "rotated" });
    expect(body.config.env).toEqual(repeated.env);
  });

  it("keeps an OAuth $platform: reference through an unrelated edit", async () => {
    const notion: McpServerConfig = {
      ...notionServer,
      headers: { Authorization: "Bearer $platform:notion_oauth" },
    };
    const fake = fakeServers([notion]);
    fake.on("PUT", /\/api\/mcp-servers\/notion$/, () => ({ server: notion }));
    renderPanel();
    await openEditor("notion");

    fireEvent.change(screen.getByDisplayValue("https://mcp.notion.com/mcp"), {
      target: { value: "https://mcp.notion.com/v1/mcp" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save MCP server" }));

    const body = await savedBody(fake);
    expect(body.config.headers).toEqual({ Authorization: "Bearer $platform:notion_oauth" });
  });

  it("keeps the credential when only the row's key is renamed (planning#565)", async () => {
    const fake = fakeServers([stdioConfig]);
    fake.on("PUT", /\/api\/mcp-servers\/linear$/, () => ({ server: stdioConfig }));
    renderPanel();
    await openEditor("linear");

    // The key names the variable the server reads, not the secret behind it.
    fireEvent.change(screen.getByDisplayValue("LINEAR_API_KEY"), {
      target: { value: "LINEAR_TOKEN" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save MCP server" }));

    const body = await savedBody(fake);
    expect(body.config.env).toEqual({
      LINEAR_TOKEN: "$secret:mcp__linear__LINEAR_API_KEY",
    });
    expect(body.secrets).toEqual({});
  });

  it("folds an OAuth-managed server into the connection card and hides the duplicate row", async () => {
    fakeServers([notionServer], [notionProvider(true)]);
    renderPanel({ activeSession: true });
    await waitFor(() => {
      expect(screen.getByTestId("mcp-oauth-notion_oauth")).toBeInTheDocument();
    });

    expect(screen.queryByTestId("mcp-server-notion")).toBeNull();

    const card = screen.getByTestId("mcp-oauth-notion_oauth");
    expect(within(card).getByText(/● Connected/)).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Test" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Disable notion" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Disconnect Notion" })).toBeInTheDocument();
  });

  it("reconciles stale tokens: auth-required status downgrades 'Connected' to Reconnect", async () => {
    fakeServers([notionServer], [notionProvider(true)]);
    renderPanel({ activeSession: true });
    await waitFor(() => {
      expect(screen.getByTestId("mcp-oauth-notion_oauth")).toBeInTheDocument();
    });

    useMcpStore.getState().applyStatus("notion", "failed", "authentication required");

    const card = await waitFor(() => screen.getByTestId("mcp-oauth-notion_oauth"));
    await waitFor(() => {
      expect(within(card).getByText(/Authentication required/)).toBeInTheDocument();
    });
    expect(within(card).queryByText(/● Connected/)).toBeNull();
    expect(within(card).getByRole("button", { name: "Reconnect Notion" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Disconnect Notion" })).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Test" })).toBeNull();
  });

  it("clearStatus drops the stale auth-required entry (used after Reconnect)", () => {
    useMcpStore.getState().applyStatus("notion", "failed", "authentication required");
    expect(useMcpStore.getState().statuses.notion).toBeDefined();

    useMcpStore.getState().clearStatus("notion");
    expect(useMcpStore.getState().statuses.notion).toBeUndefined();

    useMcpStore.getState().clearStatus("never-existed");
  });

  it("still shows an orphan OAuth-managed row when the provider is disconnected", async () => {
    fakeServers([notionServer], [notionProvider(false)]);
    renderPanel({ activeSession: true });
    await waitFor(() => {
      expect(screen.getByTestId("mcp-server-notion")).toBeInTheDocument();
    });

    const row = screen.getByTestId("mcp-server-notion");
    expect(within(row).getByText(/via Notion connection/)).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: "Edit notion" })).toBeNull();
  });
});

describe("a server that ShipIt calls (docs/358-private-mcp-servers)", () => {
  const planner: McpServerConfig = {
    name: "planner", type: "http", url: "http://100.101.102.103:8080/mcp", viaShipIt: true, enabled: true,
  };

  beforeEach(() => {
    useMcpStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });

  it("is added without headers, and shows its key until the user is done", async () => {
    const fake = fakeServers([]);
    fake.on("POST", /^\/api\/mcp-servers$/, () => ({ server: planner, relayKey: "made-by-shipit" }));
    renderPanel();
    fireEvent.click(await screen.findByTestId("mcp-add-server"));
    fireEvent.change(screen.getByPlaceholderText("sentry"), { target: { value: "planner" } });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "http" } });
    expect(screen.getByText("+ Add header")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: /Reach it through ShipIt/ }));
    expect(screen.queryByText("+ Add header")).toBeNull();
    const url = screen.getByPlaceholderText("http://100.101.102.103:8080/mcp");
    fireEvent.change(url, { target: { value: "http://192.168.1.20/mcp" } });
    expect(screen.getByText(/sent unencrypted/)).toBeInTheDocument();
    fireEvent.change(url, { target: { value: planner.url } });
    expect(screen.queryByText(/sent unencrypted/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save MCP server" }));

    expect(await screen.findByLabelText("Key for planner")).toHaveValue("made-by-shipit");
    expect(fake.calls.find((c) => c.method === "POST")?.body).toEqual({ config: planner, secrets: {} });
    fireEvent.click(screen.getByRole("button", { name: "Hide the key for planner" }));
    expect(screen.queryByLabelText("Key for planner")).toBeNull();
  });

  it("can be tested without a session, given a new key, and not signed in to", async () => {
    const fake = fakeServers([planner]);
    fake.on("POST", /\/planner\/test$/, () => ({ ok: true, tools: [{ name: "echo" }] }));
    fake.on("POST", /\/planner\/relay-key$/, () => ({ relayKey: "second" }));
    renderPanel();
    const row = within(await screen.findByTestId("mcp-server-planner"));
    expect(row.queryByRole("button", { name: "Connect planner" })).toBeNull();
    fireEvent.click(row.getByRole("button", { name: "Test" }));
    expect(await row.findByText(/1 tool\(s\): echo/)).toBeInTheDocument();
    fireEvent.click(row.getByRole("button", { name: "New key for planner" }));
    expect(await row.findByLabelText("Key for planner")).toHaveValue("second");
    expect(row.queryByText(/1 tool\(s\): echo/)).toBeNull();
  });

  it("keeps showing a new key after a rename", async () => {
    const fake = fakeServers([planner]);
    fake.on("PUT", /planner$/, () => ({ server: { ...planner, name: "plans" } }));
    useMcpStore.setState({ servers: [planner], newRelayKeys: { planner: "second" } });
    await useMcpStore.getState().updateServer("planner", { ...planner, name: "plans" });
    expect(useMcpStore.getState().newRelayKeys).toEqual({ plans: "second" });
  });

  it("is not offered in local mode", async () => {
    fakeServers([]);
    useUiStore.setState({ runtimeMode: "local" });
    try {
      renderPanel();
      fireEvent.click(await screen.findByTestId("mcp-add-server"));
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "http" } });
      expect(screen.queryByRole("checkbox", { name: /Reach it through ShipIt/ })).toBeNull();
    } finally {
      useUiStore.setState({ runtimeMode: "containerized" });
    }
  });

  it("keeps the choice fixed in an edit, and in the saved server", async () => {
    const fake = fakeServers([planner]);
    fake.on("PUT", /planner$/, () => ({ server: planner }));
    renderPanel();
    await openEditor("planner");
    expect(screen.getByRole("checkbox", { name: /Reach it through ShipIt/ })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Save MCP server" }));
    expect((await savedBody(fake)).config).toEqual(planner);
  });
});
