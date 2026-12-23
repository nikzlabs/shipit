import { once } from "node:events";
import http from "node:http";
import type { Duplex, Transform } from "node:stream";
import { stackLabel } from "./stack-label.js";
import type { SessionImages } from "./session-images.js";
import type { SessionGpu } from "./session-gpu.js";

export interface SessionInfo {
  sessionId: string;
  hostWorkspaceDir: string;
  dockerAccess: boolean;
  sessionNetworkName?: string;
  resourceLimits?: {
    /** Memory limit in bytes. */
    memory: number;
    /** CPU quota in microseconds per 100ms period. */
    cpuQuota: number;
    pidsLimit: number;
  };
  /** What the agent container started with (docs/325-session-gpu-access). */
  gpu?: SessionGpu;
}

export interface DockerProxyDeps {
  getSessionByContainerIp: (ip: string) => SessionInfo | undefined;
  /** Keeps each session to its own images and those from a registry. */
  images: SessionImages;
  /** Docker daemon socket path. Defaults to /var/run/docker.sock. */
  socketPath?: string;
  /** Suspend cached API trust checks across container starts; return the release callback. */
  onTopologyChange?: () => () => void;
  /** DOCKER_STACK (planning#584). */
  stackName?: string;
}

export const PARENT_SESSION_LABEL = "shipit-parent-session";

/**
 * Ownership the proxy writes over whatever labels the caller sent. The stack label is what the
 * boot sweeps and stop scripts select by; without it a session's own `docker run` outlived them.
 */
export function ownershipLabels(ctx: Pick<RequestContext, "session" | "stackName">): Record<string, string> {
  return { [PARENT_SESSION_LABEL]: ctx.session.sessionId, ...stackLabel(ctx.stackName) };
}
export const MAX_BODY_SIZE = 10 * 1024 * 1024;
export const DOCKER_SOCKET = "/var/run/docker.sock";

export const CONTAINER_NAME_RE = "[a-zA-Z0-9][a-zA-Z0-9_.-]*";

export interface Route {
  method: string;
  pattern: RegExp;
  handler: (ctx: RequestContext, match: RegExpMatchArray) => Promise<void>;
}

export interface RequestContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  session: SessionInfo;
  socketPath: string;
  images: SessionImages;
  /** Open only after reading and authorizing a start request, to limit caller-controlled holds. */
  beginTopologyChange?: () => () => void;
  stackName?: string;
  /** Set when the client asks to turn the connection into the container's streams (attach, exec). */
  upgrade?: ConnectionUpgrade;
}

/** As Node's `upgrade` event gives them. */
export interface ConnectionUpgrade {
  /** The connection. While Node 26 still reads the request's body from it, a wrapper that holds back what follows. */
  stream: Duplex;
  /** What the HTTP parser read past the request. */
  head: Buffer;
}

export function respond(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(json);
}

export function forbidden(res: http.ServerResponse, reason: string): void {
  respond(res, 403, { message: `Forbidden: ${reason}` });
}

export function badRequest(res: http.ServerResponse, reason: string): void {
  respond(res, 400, { message: `Bad request: ${reason}` });
}

export async function readBody(req: http.IncomingMessage, maxSize: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on("data", (chunk: Buffer) => {
      if (rejected) return;
      size += chunk.length;
      if (size > maxSize) {
        rejected = true;
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => { if (!rejected) resolve(Buffer.concat(chunks)); });
    req.on("error", (err) => { if (!rejected) reject(err); });
  });
}

/**
 * A body the proxy inspects field by field, so a non-object is a request no check can read. Every
 * route that reads a body forwards this object re-serialized rather than the received bytes, so
 * the daemon decodes what the checks read.
 */
export function parseJsonObjectBody(buf: Buffer): Record<string, unknown> {
  const text = buf.toString().trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export async function forwardToDocker(
  socketPath: string,
  method: string,
  path: string,
  headers: Record<string, string | string[] | undefined>,
  body?: Buffer,
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const reqHeaders: Record<string, string | string[] | undefined> = { ...headers };
    delete reqHeaders.host;
    delete reqHeaders.connection;

    if (body) {
      reqHeaders["content-length"] = String(body.length);
    }

    const opts: http.RequestOptions = {
      socketPath,
      path,
      method,
      headers: reqHeaders,
    };

    const dockerReq = http.request(opts, (dockerRes) => {
      const chunks: Buffer[] = [];
      dockerRes.on("data", (chunk: Buffer) => chunks.push(chunk));
      dockerRes.on("end", () => {
        resolve({
          statusCode: dockerRes.statusCode ?? 500,
          headers: dockerRes.headers,
          body: Buffer.concat(chunks),
        });
      });
      dockerRes.on("error", reject);
    });

    dockerReq.on("error", reject);
    if (body) dockerReq.write(body);
    dockerReq.end();
  });
}

export function pipeToDocker(
  socketPath: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  overridePath?: string,
  transformResponse?: Transform,
): Promise<void> {
  const reqHeaders: Record<string, string | string[] | undefined> = { ...req.headers };
  delete reqHeaders.host;
  delete reqHeaders.connection;
  // Docker would answer 101 on its own, which this request cannot carry.
  delete reqHeaders.upgrade;

  const opts: http.RequestOptions = {
    socketPath,
    path: overridePath ?? req.url,
    method: req.method,
    headers: reqHeaders,
  };

  const dockerReq = http.request(opts, (dockerRes) => {
    const headers = { ...dockerRes.headers };
    if (transformResponse) delete headers["content-length"];
    res.writeHead(dockerRes.statusCode ?? 500, headers);
    // `docker run` starts the container only once its wait request is answered, which ends with the container.
    res.flushHeaders();
    dockerRes.on("error", () => {
      res.destroy();
    });
    (transformResponse ? dockerRes.pipe(transformResponse) : dockerRes).pipe(res);
  });

  dockerReq.on("error", (err) => {
    if (!res.headersSent) {
      respond(res, 502, { message: `Docker daemon error: ${err.message}` });
    }
  });

  res.on("close", () => {
    if (!dockerReq.destroyed) dockerReq.destroy();
  });

  req.pipe(dockerReq);

  // Await completion before releasing a topology hold.
  return new Promise<void>((resolve) => {
    res.on("close", resolve);
    res.on("finish", resolve);
    dockerReq.on("error", () => resolve());
  });
}

/**
 * Exactly the body, so that nothing after it is taken for part of it. Node 24 leaves the body of an
 * upgrade request in front of the connection's data; Node 26 parses it.
 */
async function readUpgradeBody(req: http.IncomingMessage, { stream, head }: ConnectionUpgrade): Promise<Buffer> {
  if (req.headers["transfer-encoding"] !== undefined) throw new Error("An upgrade request needs a Content-Length");
  const length = Number(req.headers["content-length"] ?? 0);
  if (length > MAX_BODY_SIZE) throw new Error("Request body too large");
  const parts = [await readBody(req, MAX_BODY_SIZE)];
  let missing = length - parts[0].length;
  if (head.length > 0) stream.unshift(head);
  while (missing > 0) {
    const part = stream.read(Math.min(missing, stream.readableLength || missing)) as Buffer | null;
    if (part) {
      parts.push(part);
      missing -= part.length;
    } else if (stream.readableEnded || stream.destroyed) {
      throw new Error("The request ended before its body");
    } else {
      const settled = new AbortController();
      await Promise.race(["readable", "end", "close"].map((event) => once(stream, event, { signal: settled.signal })))
        .finally(() => settled.abort());
    }
  }
  return Buffer.concat(parts);
}

/**
 * Attach and exec: joins the client's connection to Docker's. Only Docker's 101 makes the
 * connection the container's streams. Before it, bytes passed on unread would be requests that no
 * route here checked.
 */
export async function upgradeToDocker(
  socketPath: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  upgrade: ConnectionUpgrade,
): Promise<void> {
  const { stream } = upgrade;
  let body: Buffer;
  try {
    body = await readUpgradeBody(req, upgrade);
  } catch (err) {
    badRequest(res, (err as Error).message);
    return;
  }
  const contentType = req.headers["content-type"];
  const dockerReq = http.request({
    socketPath,
    path: req.url,
    method: req.method,
    headers: {
      ...(contentType ? { "content-type": contentType } : {}),
      "content-length": String(body.length),
      connection: "Upgrade",
      upgrade: "tcp",
    },
  });
  const abandon = (): void => { dockerReq.destroy(); };
  stream.on("close", abandon);

  dockerReq.on("upgrade", (dockerRes, dockerSocket, dockerHead) => {
    stream.off("close", abandon);
    dockerSocket.on("error", () => { /* its close follows */ });
    if (stream.destroyed) {
      dockerSocket.destroy();
      return;
    }
    stream.on("close", () => dockerSocket.destroy());
    // Reads on after the pipe is gone, or input that the command never took hides the client's close.
    dockerSocket.on("close", () => { stream.end(); stream.resume(); });
    req.socket.setKeepAlive(true, 30_000);

    res.detachSocket(req.socket);
    const type = dockerRes.headers["content-type"];
    stream.write(
      `HTTP/1.1 101 UPGRADED\r\n${type ? `Content-Type: ${type}\r\n` : ""}Connection: Upgrade\r\nUpgrade: tcp\r\n\r\n`,
    );
    if (dockerHead.length > 0) dockerSocket.unshift(dockerHead);
    // Each direction ends on its own: a command can print after its input has ended.
    dockerSocket.pipe(stream);
    stream.pipe(dockerSocket);
  });
  dockerReq.on("response", (dockerRes) => {
    res.writeHead(dockerRes.statusCode ?? 500, dockerRes.headers);
    dockerRes.on("error", () => res.destroy());
    dockerRes.pipe(res);
  });
  dockerReq.on("error", (err) => {
    if (!res.headersSent && !stream.destroyed) respond(res, 502, { message: `Docker daemon error: ${err.message}` });
  });
  dockerReq.end(body);
}
