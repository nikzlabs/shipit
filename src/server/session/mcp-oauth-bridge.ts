/**
 * docs/344-mcp-server-sign-in — the stdio MCP server an agent launches for one signed-in
 * HTTP server. It passes every message through unchanged and puts a current access token
 * on each HTTP request, so an agent that outlives a token keeps its tools.
 */
import crypto from "node:crypto";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { bridgeHeaderEnvPrefix } from "../shared/mcp-bridge-headers.js";
import { getErrorMessage } from "../shared/utils.js";

export interface OAuthBridgeOptions {
  serverName: string;
  url: string;
  /** Headers of the server's configuration, without Authorization. */
  headers: Record<string, string>;
  /** `rejected` is the digest of a token the server answered 401 to. */
  getToken(rejected?: string): Promise<string>;
  agent: Transport;
  reopenTimeoutMs?: number;
  log?: (line: string) => void;
}

const INTERNAL_ERROR = -32603;
const REOPEN_TIMEOUT_MS = 30_000;

export class OAuthBridge {
  private upstream: StreamableHTTPClientTransport | null = null;
  private initialize: JSONRPCMessage | null = null;
  private initialized: JSONRPCMessage | null = null;
  private reopening: Promise<void> | null = null;
  private reopenId = 0;

  constructor(private readonly opts: OAuthBridgeOptions) {}

  async start(): Promise<void> {
    const { agent } = this.opts;
    agent.onmessage = (message) => {
      void this.toServer(message);
    };
    agent.onclose = () => {
      void this.stop();
    };
    await agent.start();
  }

  async stop(): Promise<void> {
    const open = this.upstream;
    this.upstream = null;
    if (!open) return;
    // Ends the server's session; a server without one answers 405, which the transport accepts.
    await open.terminateSession().catch(() => undefined);
    await open.close().catch(() => undefined);
  }

  private async toServer(message: JSONRPCMessage): Promise<void> {
    try {
      if ("method" in message && message.method === "initialize") {
        this.initialize = message;
        this.upstream = await this.open((m) => this.toAgent(m));
      }
      if ("method" in message && message.method === "notifications/initialized") this.initialized = message;
      const used = this.upstream;
      if (!used) throw new Error("the MCP connection is not open");
      try {
        await used.send(message);
      } catch (err) {
        // The specification's answer to a session the server no longer has. Nothing ran.
        if (!(err instanceof StreamableHTTPError && err.code === 404 && used.sessionId)) throw err;
        await this.reopen(used);
        const reopened = this.upstream;
        if (!reopened) throw err;
        await reopened.send(message);
      }
    } catch (err) {
      const reason = `${this.opts.serverName}: ${describe(err)}`;
      this.opts.log?.(reason);
      if ("method" in message && "id" in message) {
        this.toAgent({ jsonrpc: "2.0", id: message.id, error: { code: INTERNAL_ERROR, message: reason } });
      }
    }
  }

  private toAgent(message: JSONRPCMessage): void {
    void this.opts.agent.send(message).catch(() => undefined);
  }

  private async open(deliver: (message: JSONRPCMessage) => void): Promise<StreamableHTTPClientTransport> {
    const transport = new StreamableHTTPClientTransport(new URL(this.opts.url), {
      fetch: (url, init) => this.fetchWithToken(url, init),
    });
    const initializeId = this.initialize && "id" in this.initialize ? this.initialize.id : undefined;
    transport.onmessage = (message) => {
      if ("result" in message && message.id === initializeId) {
        const version = (message.result as { protocolVersion?: unknown }).protocolVersion;
        if (typeof version === "string") transport.setProtocolVersion(version);
      }
      deliver(message);
    };
    // A broken stream; the next request reports what is wrong.
    transport.onerror = (err) => this.opts.log?.(`${this.opts.serverName}: ${describe(err)}`);
    await transport.start();
    return transport;
  }

  /** Repeats the agent's handshake on a new session. The agent sees none of it. */
  private reopen(gone: StreamableHTTPClientTransport): Promise<void> {
    if (this.upstream !== gone) return this.reopening ?? Promise.resolve();
    this.reopening ??= (async () => {
      const { initialize, initialized } = this;
      if (!initialize) throw new Error("the MCP connection is not open");
      const id = `shipit-reopen-${++this.reopenId}`;
      let answered: (message: JSONRPCMessage) => void = () => undefined;
      const answer = new Promise<JSONRPCMessage>((resolve) => { answered = resolve; });
      const transport = await this.open((message) => {
        if ("id" in message && message.id === id && !("method" in message)) {
          if ("result" in message) {
            const version = (message.result as { protocolVersion?: unknown }).protocolVersion;
            if (typeof version === "string") transport.setProtocolVersion(version);
          }
          answered(message);
        } else {
          this.toAgent(message);
        }
      });
      const handshake = async (): Promise<void> => {
        await transport.send({ ...initialize, id });
        const reply = await answer;
        if ("error" in reply) throw new Error(`the server refused a new session: ${reply.error.message}`);
        if (initialized) await transport.send(initialized);
      };
      // A stream that ends before the answer raises nothing here, and every later request waits for this.
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("the server did not answer the request for a new session")),
          this.opts.reopenTimeoutMs ?? REOPEN_TIMEOUT_MS,
        );
      });
      try {
        await Promise.race([handshake(), deadline]);
        // stop() ran meanwhile.
        if (this.upstream !== gone) throw new Error("the MCP connection is not open");
      } catch (err) {
        await transport.close().catch(() => undefined);
        throw err;
      } finally {
        clearTimeout(timer);
      }
      this.upstream = transport;
      await gone.close().catch(() => undefined);
    })().finally(() => {
      this.reopening = null;
    });
    return this.reopening;
  }

  private async fetchWithToken(url: string | URL, init?: RequestInit): Promise<Response> {
    const send = (token: string): Promise<Response> => {
      const headers = new Headers(init?.headers);
      for (const [name, value] of Object.entries(this.opts.headers)) headers.set(name, value);
      headers.set("Authorization", `Bearer ${token}`);
      // The token is for this URL. The transport follows a redirect itself, within the origin only.
      return fetch(url, { ...init, headers, redirect: "manual" });
    };
    const token = await this.opts.getToken();
    const first = await send(token);
    if (first.status !== 401) return first;
    const next = await this.opts.getToken(digest(token));
    if (next === token) return first;
    await first.body?.cancel().catch(() => undefined);
    return send(next);
  }
}

function digest(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function describe(err: unknown): string {
  if (err instanceof StreamableHTTPError && err.code === 401) {
    return "the server rejected the sign-in. Press Reconnect on it under Settings › Integrations › MCP servers.";
  }
  const cause = err instanceof Error ? err.cause : undefined;
  return cause instanceof Error ? `${getErrorMessage(err)}: ${cause.message}` : getErrorMessage(err);
}

/** The server's other configured headers, as `signedInEntry` passes them. */
export function headersFromEnv(serverName: string, env: NodeJS.ProcessEnv): Record<string, string> {
  const prefix = bridgeHeaderEnvPrefix(serverName);
  return Object.fromEntries(
    Object.entries(env)
      .filter(([key, value]) => key.startsWith(prefix) && value?.includes(": "))
      .map(([, value]) => {
        const at = value!.indexOf(": ");
        return [value!.slice(0, at), value!.slice(at + 2)];
      }),
  );
}

export async function requestAccessToken(
  workerUrl: string,
  server: { serverName: string; url: string },
  rejected?: string,
): Promise<string> {
  const res = await fetch(`${workerUrl}/agent-ops/mcp/access-token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      server: server.serverName,
      url: server.url,
      ...(rejected !== undefined ? { rejected } : {}),
    }),
  });
  const body = await res.json().catch(() => ({})) as { accessToken?: unknown; error?: unknown };
  if (res.ok && typeof body.accessToken === "string") return body.accessToken;
  throw new Error(typeof body.error === "string" ? body.error : `ShipIt answered ${res.status} for the sign-in`);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1])) {
  const [serverName, url, workerUrl] = process.argv.slice(2);
  if (!serverName || !url || !URL.canParse(url) || !workerUrl) {
    process.stderr.write("usage: mcp-oauth-bridge <server> <url> <worker-url>\n");
    process.exit(2);
  }
  const bridge = new OAuthBridge({
    serverName,
    url,
    headers: headersFromEnv(serverName, process.env),
    getToken: (rejected) => requestAccessToken(workerUrl, { serverName, url }, rejected),
    agent: new StdioServerTransport(),
    log: (line) => process.stderr.write(`[mcp-oauth-bridge] ${line}\n`),
  });
  await bridge.start();
  // The agent closing stdin is the end of this server; an open stream must not keep it.
  process.stdin.on("end", () => {
    void bridge.stop().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_000).unref();
  });
}
