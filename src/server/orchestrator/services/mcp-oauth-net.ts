import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";
import { ServiceError } from "./types.js";

/**
 * docs/344-mcp-server-sign-in — the orchestrator fetches URLs that an MCP server
 * chose, from a network position the server does not have. So: https only, a
 * public address only (checked on the address that is connected to, which a
 * second DNS answer cannot change), no redirects, and a bounded body.
 */

const OAUTH_MAX_BODY_BYTES = 256 * 1024;

const PRIVATE_V4 = new net.BlockList();
for (const [base, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) PRIVATE_V4.addSubnet(base, bits, "ipv4");

// Only global unicast is public, without the ranges that embed another address.
const GLOBAL_V6 = new net.BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
const EMBEDDED_V6 = new net.BlockList();
for (const [base, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  EMBEDDED_V6.addSubnet(base, bits, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !PRIVATE_V4.check(address, "ipv4");
  if (family !== 6) return false;
  const bare = address.replace(/%.*$/, "");
  return GLOBAL_V6.check(bare, "ipv6") && !EMBEDDED_V6.check(bare, "ipv6");
}

type LookupAll = (
  hostname: string,
  callback: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
) => void;

const systemLookup: LookupAll = (hostname, callback) => {
  dns.lookup(hostname, { all: true }, callback);
};

/** A hostname with any non-public answer is refused whole, so a mixed answer is not a way in. */
export function createPublicLookup(lookup: LookupAll = systemLookup): net.LookupFunction {
  return (hostname, options, callback) => {
    lookup(hostname, (err, addresses) => {
      if (err) {
        callback(err, "", 0);
        return;
      }
      if (addresses.length === 0 || addresses.some((a) => !isPublicAddress(a.address))) {
        callback(new Error(`${hostname} is not on the public internet`), "", 0);
        return;
      }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

/** Throws unless `raw` is an https URL that is safe to fetch or to open in the user's browser. */
export function requirePublicHttpsUrl(raw: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ServiceError(502, `The ${label} is not a valid URL`);
  }
  if (url.protocol !== "https:") throw new ServiceError(502, `The ${label} must be an https URL`);
  if (url.username || url.password) throw new ServiceError(502, `The ${label} must not contain a user name or password`);
  if (url.hash) throw new ServiceError(502, `The ${label} must not contain a fragment`);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) !== 0 && !isPublicAddress(host)) {
    throw new ServiceError(502, `The ${label} is not on the public internet`);
  }
  return url;
}

/** `fetch` for OAuth traffic. A redirect is returned as its 3xx response, never followed. */
export function createOAuthFetch(lookup: net.LookupFunction = createPublicLookup()): typeof fetch {
  return (input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return new Promise<Response>((resolve, reject) => {
      const url = requirePublicHttpsUrl(raw, "OAuth URL");
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const body = typeof init?.body === "string" ? init.body : undefined;
      if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body));
      const req = https.request(
        url,
        { method: init?.method ?? "GET", headers, lookup, agent: false, signal: init?.signal ?? undefined },
        (res: http.IncomingMessage) => {
          const status = res.statusCode ?? 502;
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            for (const v of Array.isArray(value) ? value : [value ?? ""]) responseHeaders.append(name, v);
          }
          const bodyless = status < 200 || [204, 205, 304].includes(status);
          if (bodyless) res.resume();
          resolve(new Response(
            bodyless ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>,
            { status: status < 200 ? 502 : status, headers: responseHeaders },
          ));
        },
      );
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  };
}

export const oauthFetch = createOAuthFetch();

/** The body as text, or null when it is larger than any OAuth document should be. */
async function readCappedText(res: Response): Promise<string | null> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > OAUTH_MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** A JSON object body; null for anything else. */
export async function readJsonObject(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const text = await readCappedText(res);
    if (text === null) return null;
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export interface OAuthErrorBody {
  /** RFC 6749 `error`, when the body is the JSON the RFC defines. */
  code?: string;
  /** Short enough to show. */
  text: string;
}

export async function readOAuthError(res: Response): Promise<OAuthErrorBody> {
  let text = "";
  try {
    text = (await readCappedText(res)) ?? "";
  } catch {
    // The status alone is reported.
  }
  try {
    const parsed = JSON.parse(text) as { error?: unknown; error_description?: unknown };
    if (typeof parsed.error === "string") {
      const description = typeof parsed.error_description === "string" ? `: ${parsed.error_description}` : "";
      return { code: parsed.error, text: `${parsed.error}${description}`.slice(0, 300) };
    }
  } catch {
    // Not JSON.
  }
  return { text: text.slice(0, 300) || res.statusText };
}
