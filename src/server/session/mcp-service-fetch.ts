import { AsyncLocalStorage } from "node:async_hooks";
import http from "node:http";
import { Readable } from "node:stream";

/** A server can leave a notification unanswered, and nothing waits for the answer. */
const NOTIFICATION_TIMEOUT_MS = 10_000;

const callSignal = new AsyncLocalStorage<AbortSignal>();

/**
 * Runs one MCP request, and ends its {@link untimedFetch} requests when it settles. The SDK does not: a
 * cancelled request, or a server that does not close its answer, leaves the stream open.
 */
export async function withRequestsEndedAfter<T>(work: () => Promise<T>): Promise<T> {
  const settled = new AbortController();
  try {
    return await callSignal.run(settled.signal, work);
  } finally {
    settled.abort();
  }
}

/**
 * docs/358-private-mcp-servers — for the session's own worker, which never compresses an answer. The global
 * `fetch` ends a request that is silent for five minutes, and a tool call can take longer.
 */
export async function untimedFetch(
  input: string | URL,
  init: RequestInit = {},
  notificationTimeoutMs = NOTIFICATION_TIMEOUT_MS,
): Promise<Response> {
  const url = new URL(input);
  const body = typeof init.body === "string" ? init.body : undefined;
  // The SDK tells the server about a cancelled call in the same context.
  const limit = isNotification(body) ? AbortSignal.timeout(notificationTimeoutMs) : callSignal.getStore();
  const signals = [init.signal, limit].filter((s) => s !== undefined && s !== null);
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = http.request(url, {
      method: init.method ?? "GET",
      headers: {
        ...Object.fromEntries(new Headers(init.headers).entries()),
        ...(body !== undefined ? { "content-length": Buffer.byteLength(body) } : {}),
      },
      agent: false,
      ...(signals.length > 0 ? { signal: AbortSignal.any(signals) } : {}),
    }, resolve);
    req.on("error", reject);
    req.end(body);
  });
  const status = res.statusCode ?? 502;
  const headers = new Headers();
  for (const [name, value] of Object.entries(res.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const bodyless = [204, 205, 304].includes(status);
  if (bodyless) res.resume();
  // An error of the connection must also not become an uncaught exception here.
  res.on("error", () => undefined);
  return new Response(bodyless ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers });
}

function isNotification(body: string | undefined): boolean {
  if (body === undefined) return false;
  try {
    return (JSON.parse(body) as { id?: unknown }).id === undefined;
  } catch {
    return false;
  }
}
