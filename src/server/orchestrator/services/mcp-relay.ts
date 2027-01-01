import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { Readable } from "node:stream";
import type { CredentialStore } from "../credential-store.js";
import { orchestratorOwnAddresses } from "../api-container-guard.js";
import {
  RELAY_MARK_HEADER,
  RELAY_MARK_QUERY,
  RELAY_REFUSED_HEADER,
} from "../mcp-relay-mark.js";
import type { McpHttpServerConfig, McpTestResult } from "../../shared/types/mcp-types.js";
import { testMcpHttpServer } from "../../shared/mcp-http-test.js";
import { getErrorMessage } from "../../shared/utils.js";
import { ServiceError } from "./types.js";

/**
 * docs/358-private-mcp-servers — the orchestrator's half of an MCP server that only the
 * user's private network can reach. The session names a server; the address, the key and
 * the caller's identity all come from here.
 */

const CONNECT_TIMEOUT_MS = 10_000;
/** Twice this is within the 5 s that the stand-in gives the list of tools. */
const CONNECT_RETRY_MS = 2_500;
/** As long as the stand-in in the session waits (`mcp-service-proxy.ts`). */
const CALL_TIMEOUT_MS = 15 * 60_000;
export const MAX_RELAY_CALLS_PER_SESSION = 16;

const REFUSED = new net.BlockList();
for (const [base, bits] of [["0.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) {
  REFUSED.addSubnet(base, bits, "ipv4");
}
for (const [base, bits] of [["::", 128], ["::1", 128], ["fe80::", 10], ["ff00::", 8]] as const) {
  REFUSED.addSubnet(base, bits, "ipv6");
}

function blocks(list: net.BlockList, address: string): boolean {
  const bare = address.replace(/%.*$/, "");
  // An IPv4 address written as IPv6 matches the IPv4 rules.
  return list.check(bare, net.isIP(bare) === 6 ? "ipv6" : "ipv4");
}

/** Never one of ShipIt's own addresses, this machine's loopback, or a link-local address. */
export function isRefusedRelayAddress(address: string, own: readonly string[] = orchestratorOwnAddresses()): boolean {
  const bare = address.replace(/%.*$/, "");
  if (net.isIP(bare) === 0 || blocks(REFUSED, bare)) return true;
  const ownList = new net.BlockList();
  for (const each of own) {
    const plain = each.replace(/%.*$/, "");
    const family = net.isIP(plain);
    if (family !== 0) ownList.addAddress(plain, family === 6 ? "ipv6" : "ipv4");
  }
  return blocks(ownList, bare);
}

export type LookupAll = (
  hostname: string,
  callback: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
) => void;

const systemLookup: LookupAll = (hostname, callback) => {
  dns.lookup(hostname, { all: true }, callback);
};

const refusedAddress = (host: string): Error =>
  new Error(`${host} is ShipIt's own address, a loopback address or a link-local address, which ShipIt does not call`);

export interface RelayNetwork {
  lookup?: LookupAll;
  isRefused?: (address: string) => boolean;
  connectTimeoutMs?: number;
  connectRetryMs?: number;
}

/** Checked on the address that is connected to, which a second DNS answer cannot change. */
function guardedLookup({ lookup = systemLookup, isRefused = isRefusedRelayAddress }: RelayNetwork): net.LookupFunction {
  return (hostname, options, callback) => {
    lookup(hostname, (err, addresses) => {
      if (err) {
        callback(err, "", 0);
        return;
      }
      try {
        if (addresses.length === 0 || addresses.some((a) => isRefused(a.address))) throw refusedAddress(hostname);
      } catch (refusal) {
        callback(refusal as Error, "", 0);
        return;
      }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

export interface RelayTarget {
  url: string;
  key: string;
}

/** The server a call may go to, read again for each call. */
export function relayTarget(credentialStore: CredentialStore, name: string): RelayTarget {
  const server = credentialStore.getMcpServer(name);
  if (server?.type !== "http" || !server.viaShipIt) {
    throw new ServiceError(404, `ShipIt passes no calls on to an MCP server named "${name}"`);
  }
  if (!server.enabled) throw new ServiceError(403, `The MCP server "${name}" is turned off`);
  return targetOf(credentialStore, server);
}

function targetOf(credentialStore: CredentialStore, server: McpHttpServerConfig): RelayTarget {
  const key = credentialStore.getMcpRelayKey(server.name);
  if (!key) throw new ServiceError(409, `The MCP server "${server.name}" has no key. Make a new one in Settings`);
  return { url: server.url, key };
}

export interface RelayCaller {
  sessionId: string;
  /** Absent for a session without a repository. */
  repository?: string | undefined;
}

/** The only headers of the session's request that go on. */
const FORWARDED_HEADERS = ["content-type", "accept", "mcp-protocol-version"] as const;

function relayHeaders(
  target: RelayTarget,
  from: Record<string, string | string[] | undefined>,
  caller: RelayCaller | null,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of FORWARDED_HEADERS) {
    const value = from[name];
    if (typeof value === "string") headers[name] = value;
  }
  headers["accept-encoding"] = "identity";
  headers.authorization = `Bearer ${target.key}`;
  headers[RELAY_MARK_HEADER] = "1";
  if (caller) {
    headers["x-shipit-session"] = caller.sessionId;
    // Percent-encoded where it is not plain, because a header value is ASCII.
    if (caller.repository) headers["x-shipit-repository"] = encodeURI(caller.repository);
  }
  return headers;
}

/** What went wrong, in words for the user, without the address's path or the key. */
function describeFailure(target: RelayTarget, err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const host = new URL(target.url).host;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return `ShipIt could not find the name in ${host}. Try the server's IP address instead`;
  }
  if (code === "ECONNREFUSED") return `${host} refused the connection`;
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return `ShipIt has no network route to ${host}`;
  return `${host}: ${getErrorMessage(err)}`;
}

/**
 * A single attempt now and then gets lost, so another one starts beside it, and the first connection wins.
 * Nothing of the request is known here, so no attempt can send it.
 */
function connectToServer(url: URL, host: string, network: RelayNetwork, signal: AbortSignal): Promise<net.Socket> {
  const { connectTimeoutMs = CONNECT_TIMEOUT_MS, connectRetryMs = CONNECT_RETRY_MS } = network;
  const secure = url.protocol === "https:";
  const literal = net.isIP(host) !== 0;
  const address = { host, port: Number(url.port) || (secure ? 443 : 80), lookup: guardedLookup(network) };
  return new Promise((resolve, reject) => {
    const attempts = new Set<net.Socket>();
    let settled = false;
    const settle = (result: net.Socket | Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearInterval(retry);
      signal.removeEventListener("abort", onAbort);
      for (const socket of attempts) if (socket !== result) socket.destroy();
      if (result instanceof net.Socket) resolve(result);
      else reject(result);
    };
    const attempt = (): void => {
      const first = attempts.size === 0;
      // Only the first attempt's error ends the call, so a server that is away fails as fast as with one attempt.
      const failed = (err: unknown): void => { if (first) settle(err as Error); };
      try {
        // Node looks up names only.
        if (literal && (network.isRefused ?? isRefusedRelayAddress)(host)) throw refusedAddress(host);
        const socket = secure
          ? tls.connect({ ...address, ...(literal ? {} : { servername: host }) })
          : net.connect(address);
        attempts.add(socket);
        socket.setNoDelay(true);
        socket.once(secure ? "secureConnect" : "connect", () => settle(socket));
        socket.on("error", failed);
        if (settled) socket.destroy();
      } catch (err) {
        // Uncaught in the timer, it would end the orchestrator.
        failed(err);
      }
    };
    const onAbort = (): void => settle(signal.reason as Error);
    const deadline = setTimeout(() => {
      settle(new Error(`no connection after ${connectTimeoutMs / 1000} seconds. Check that the server runs and that no firewall blocks it`));
    }, connectTimeoutMs);
    const retry = setInterval(attempt, connectRetryMs);
    signal.addEventListener("abort", onAbort);
    if (signal.aborted) onAbort();
    else attempt();
  });
}

/** Resolves when the server's answer begins. The caller reads the stream, or destroys it. */
export async function sendToRelayedServer(opts: {
  target: RelayTarget;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer | string;
  caller: RelayCaller | null;
  signal?: AbortSignal | undefined;
  network?: RelayNetwork | undefined;
}): Promise<http.IncomingMessage> {
  const { target, network = {} } = opts;
  const url = new URL(target.url);
  url.searchParams.set(RELAY_MARK_QUERY, "1");
  url.hash = "";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const limit = AbortSignal.timeout(CALL_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, limit]) : limit;
  const failed = (err: unknown): ServiceError => new ServiceError(502, describeFailure(target, err));
  const socket = await connectToServer(url, host, network, signal).catch((err: unknown) => { throw failed(err); });
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const secure = url.protocol === "https:";
    const req = (secure ? https : http).request(url, {
      method: "POST",
      headers: { ...relayHeaders(target, opts.headers, opts.caller), "content-length": Buffer.byteLength(opts.body) },
      createConnection: () => socket,
      // Without an agent, Node takes 80 for https too, and then names the port in `Host`.
      defaultPort: secure ? 443 : 80,
      signal,
    }, resolve);
    req.on("error", (err) => reject(failed(err)));
    req.end(opts.body);
  }).catch((err: unknown) => {
    // A header that Node does not accept throws before the request owns the socket.
    socket.destroy();
    throw err;
  });
  // An error after the headers must not become an uncaught exception; the reader sees the stream end.
  response.on("error", () => undefined);
  const refuse = (reason: string): never => {
    response.destroy();
    throw new ServiceError(502, reason);
  };
  const status = response.statusCode ?? 502;
  if (response.headers[RELAY_REFUSED_HEADER] !== undefined) {
    refuse("The server's address leads back to ShipIt, which refuses such calls");
  }
  if (status >= 300 && status < 400) refuse("The server answered with a redirect, which ShipIt does not follow");
  if ((response.headers["content-encoding"] ?? "identity") !== "identity") {
    refuse("The server compressed its answer although ShipIt asked it not to");
  }
  return response;
}

/** The test button. It runs here and not in a session, because no session can reach the server. */
export async function testRelayedServer(
  credentialStore: CredentialStore,
  server: McpHttpServerConfig,
  network?: RelayNetwork,
): Promise<McpTestResult> {
  try {
    const target = targetOf(credentialStore, server);
    const relayFetch: typeof fetch = async (_input, init) => {
      const response = await sendToRelayedServer({
        target,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: typeof init?.body === "string" ? init.body : "",
        caller: null,
        signal: init?.signal ?? undefined,
        network,
      });
      const status = response.statusCode ?? 502;
      const bodyless = [204, 205, 304].includes(status);
      if (bodyless) response.resume();
      return new Response(bodyless ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>, {
        status,
        headers: { "content-type": response.headers["content-type"] ?? "" },
      });
    };
    return { ok: true, tools: await testMcpHttpServer(target.url, {}, relayFetch) };
  } catch (err) {
    const message = getErrorMessage(err);
    return {
      ok: false,
      error: /^HTTP 40[13]\b/.test(message)
        ? `${message}: the server does not accept the key. Enter ShipIt's key on the server, or make a new one`
        : message,
    };
  }
}
