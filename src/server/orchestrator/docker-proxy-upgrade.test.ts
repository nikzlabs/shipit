import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDockerProxy, PARENT_SESSION_LABEL } from "./docker-proxy.js";
import { FakeImageStore, testSessionImages } from "./image-test-helpers.js";

/** Everything written to one connection, for a peer that ends when the other side does. */
class Peer {
  received = "";
  ended = false;
  closed = false;
  constructor(readonly socket: net.Socket) {
    socket.on("data", (chunk) => { this.received += chunk.toString(); });
    socket.on("end", () => { this.ended = true; });
    socket.on("close", () => { this.closed = true; });
    socket.on("error", () => { /* closed */ });
  }
}

describe("attach and exec through the Docker proxy", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docker-proxy-upgrade-"));
  const socketPath = path.join(dir, "docker.sock");
  const owners: Record<string, string> = { mine: "session-1", foreign: "session-2" };
  let daemon: net.Server;
  let proxy: http.Server;
  /** The daemon's connections that carried an attach or an exec start, and what it answers there. */
  let streams: Peer[];
  let answer: string;
  let requests: string[];
  let beforeAnswer: (() => Promise<void>) | undefined;
  let clients: Peer[];

  const UPGRADED = "HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n";

  beforeEach(async () => {
    streams = [];
    requests = [];
    beforeAnswer = undefined;
    clients = [];
    answer = UPGRADED;
    // Raw, as Docker is after it has taken the connection over.
    daemon = net.createServer({ allowHalfOpen: true }, (socket) => {
      socket.on("error", () => { /* closed */ });
      socket.once("data", (first) => {
        const text = first.toString();
        const line = text.split("\r\n", 1)[0];
        requests.push(line);
        if (/\/(?:attach|start|wait|logs)/.test(line)) {
          const peer = new Peer(socket);
          peer.received = text;
          streams.push(peer);
          const { headers } = split(text);
          const wait = (): void => {
            if (split(peer.received).body.length < Number(/content-length: (\d+)/i.exec(headers)?.[1] ?? 0)) socket.once("data", wait);
            else socket.write(answer);
          };
          wait();
          return;
        }
        const json = JSON.stringify(
          line.includes("/exec/") ? { ContainerID: line.includes("other-exec") ? "foreign" : "mine" }
            : line.startsWith("POST") ? { Id: "created" }
              : { HostConfig: {}, Config: { Labels: { [PARENT_SESSION_LABEL]: owners[/containers\/(\w+)/.exec(line)?.[1] ?? ""] } } },
        );
        void (async () => {
          await beforeAnswer?.();
          socket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${json.length}\r\nConnection: close\r\n\r\n${json}`);
        })();
      });
    });
    await new Promise<void>((resolve) => daemon.listen(socketPath, resolve));
    proxy = createDockerProxy({
      getSessionByContainerIp: () => ({ sessionId: "session-1", hostWorkspaceDir: dir, dockerAccess: true }),
      images: testSessionImages(new FakeImageStore()),
      socketPath,
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  });

  afterEach(async () => {
    for (const { socket } of [...clients, ...streams]) socket.destroy();
    proxy.closeAllConnections();
    await Promise.all([proxy, daemon].map((server) => new Promise((resolve) => server.close(resolve))));
  });

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  function split(text: string): { headers: string; body: string } {
    const at = text.indexOf("\r\n\r\n");
    return { headers: text.slice(0, at), body: text.slice(at + 4) };
  }

  function connect(...parts: string[]): Peer {
    const peer = new Peer(net.connect({ port: (proxy.address() as AddressInfo).port, host: "127.0.0.1", allowHalfOpen: true }));
    clients.push(peer);
    void (async () => {
      for (const part of parts) {
        peer.socket.write(part);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    })();
    return peer;
  }

  const request = (target: string, headers = "", body = ""): string =>
    `POST /v1.47${target} HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n${headers}\r\n${body}`;
  const attach = (id: string): string => request(`/containers/${id}/attach?stdin=1&stdout=1&stream=1`, "Content-Length: 0\r\n");
  const execBody = JSON.stringify({ Detach: false, Tty: false });
  const execHeaders = `Content-Type: application/json\r\nContent-Length: ${execBody.length}\r\n`;

  it("joins the client to the container's streams, and keeps the output open after the input ends", async () => {
    const client = connect(attach("mine"));
    await vi.waitFor(() => expect(client.received).toBe(UPGRADED));
    client.socket.end("typed");
    await vi.waitFor(() => expect(streams[0].ended).toBe(true));
    expect(split(streams[0].received).body).toBe("typed");
    expect(client.closed).toBe(false);
    streams[0].socket.end("printed after the input ended");
    await vi.waitFor(() => expect(client.closed).toBe(true));
    expect(client.received).toBe(`${UPGRADED}printed after the input ended`);
  });

  it.each([
    ["in one packet", [request("/exec/my-exec/start", execHeaders, execBody)]],
    ["after its headers", [request("/exec/my-exec/start", execHeaders), execBody.slice(0, 7), execBody.slice(7)]],
  ])("passes on the body of an exec start that arrives %s, apart from the input", async (_how, parts) => {
    const client = connect(...parts);
    await vi.waitFor(() => expect(client.received).toBe(UPGRADED));
    const { headers, body } = split(streams[0].received);
    expect(body).toBe(execBody);
    expect(headers).toMatch(/content-type: application\/json/i);
    client.socket.write("input");
    await vi.waitFor(() => expect(split(streams[0].received).body).toBe(`${execBody}input`));
  });

  it("loses none of the input when the body came apart from the headers", async () => {
    const client = connect(request("/exec/my-exec/start", execHeaders));
    await new Promise((resolve) => setTimeout(resolve, 50));
    client.socket.write(execBody);
    await vi.waitFor(() => expect(client.received).toBe(UPGRADED));
    const input = "x".repeat(1024 * 1024);
    client.socket.end(input);
    await vi.waitFor(() => expect(streams[0].ended).toBe(true));
    expect(split(streams[0].received).body.length).toBe(execBody.length + input.length);
  });

  it("runs an exec whose input ended with the request", async () => {
    const client = connect();
    client.socket.end(`${request("/exec/my-exec/start", execHeaders, execBody)}input`);
    await vi.waitFor(() => expect(streams[0]?.ended).toBe(true));
    expect(split(streams[0].received).body).toBe(`${execBody}input`);
    streams[0].socket.end("printed");
    await vi.waitFor(() => expect(client.received).toBe(`${UPGRADED}printed`));
  });

  it("passes on output that comes in one packet with Docker's answer", async () => {
    answer = `${UPGRADED}printed`;
    const client = connect(attach("mine"));
    await vi.waitFor(() => expect(client.received).toBe(`${UPGRADED}printed`));
  });

  it("does not run an exec whose client broke the connection meanwhile", async () => {
    const client = connect();
    client.socket.write(request("/exec/my-exec/start", execHeaders, execBody));
    beforeAnswer = async () => {
      client.socket.resetAndDestroy();
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    await vi.waitFor(() => expect(requests.filter((line) => line.includes("/json"))).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(streams).toEqual([]);
  });

  it("closes without waiting for what lasts as long as a container, but waits for a start", async () => {
    const attached = connect(attach("mine"));
    const execed = connect(request("/exec/my-exec/start", execHeaders, execBody));
    await vi.waitFor(() => expect([attached.received, execed.received]).toEqual([UPGRADED, UPGRADED]));
    answer = "";
    const waiting = connect("POST /containers/mine/wait HTTP/1.1\r\nHost: docker\r\nContent-Length: 0\r\n\r\n");
    const following = connect("GET /containers/mine/logs?follow=1 HTTP/1.1\r\nHost: docker\r\n\r\n");
    const starting = connect("POST /containers/mine/start HTTP/1.1\r\nHost: docker\r\nContent-Length: 0\r\n\r\n");
    await vi.waitFor(() => expect(streams).toHaveLength(5));
    const closed = vi.fn();
    proxy.close(closed);
    await vi.waitFor(() => expect([attached, execed, waiting, following].map((client) => client.ended)).toEqual([true, true, true, true]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closed).not.toHaveBeenCalled();
    const start = streams.find((peer) => peer.received.includes("/containers/mine/start"))!;
    start.socket.end("HTTP/1.1 204 No Content\r\n\r\n");
    await vi.waitFor(() => expect(starting.received).toMatch(/^HTTP\/1\.1 204 /));
    starting.socket.end();
    await vi.waitFor(() => expect(closed).toHaveBeenCalled());
  });

  it("drops an attach that comes before the answer to an earlier request", async () => {
    const client = connect(`GET /v1.47/containers/mine/json HTTP/1.1\r\nHost: docker\r\n\r\n${attach("mine")}`);
    await vi.waitFor(() => expect(client.closed || client.ended).toBe(true));
    expect(streams).toEqual([]);
  });

  it.each([
    ["a container", attach("foreign")],
    ["an exec", request("/exec/other-exec/start", execHeaders, execBody)],
  ])("refuses %s of another session", async (_what, text) => {
    const client = connect(`${text}${attach("mine")}`);
    await vi.waitFor(() => expect(client.ended).toBe(true));
    expect(client.received).toMatch(/^HTTP\/1\.1 403 [\s\S]*does not belong to this session/);
    expect(streams).toEqual([]);
  });

  it("passes on Docker's refusal, and nothing that the client sent after its request", async () => {
    answer = "HTTP/1.1 409 Conflict\r\nContent-Type: text/plain\r\nContent-Length: 7\r\n\r\nstopped";
    const client = connect(`${attach("mine")}POST /containers/create HTTP/1.1\r\nHost: docker\r\nContent-Length: 0\r\n\r\n`);
    await vi.waitFor(() => expect(client.ended).toBe(true));
    expect(client.received).toMatch(/^HTTP\/1\.1 409 [\s\S]*stopped$/);
    client.socket.write("POST /containers/create HTTP/1.1\r\nHost: docker\r\nContent-Length: 0\r\n\r\n");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(split(streams[0].received).body).toBe("");
    expect(requests.filter((line) => line.includes("create"))).toEqual([]);
  });

  it("refuses a body without a length, which the two sides could cut at different places", async () => {
    const client = connect(request("/exec/my-exec/start", "Transfer-Encoding: chunked\r\n", "0\r\n\r\n"));
    await vi.waitFor(() => expect(client.received).toMatch(/^HTTP\/1\.1 400 /));
    expect(streams).toEqual([]);
  });

  it("closes the other side when the client goes away, and when Docker does", async () => {
    const gone = connect(attach("mine"));
    await vi.waitFor(() => expect(gone.received).toBe(UPGRADED));
    gone.socket.resetAndDestroy();
    await vi.waitFor(() => expect(streams[0].closed || streams[0].ended).toBe(true));

    const left = connect(attach("mine"));
    await vi.waitFor(() => expect(left.received).toBe(UPGRADED));
    streams[1].socket.destroy();
    await vi.waitFor(() => expect(left.ended).toBe(true));
  });

  it("answers an upgrade offered on another endpoint as the plain request it also is", async () => {
    const body = JSON.stringify({ Image: "" });
    const client = connect(request("/containers/create", `Content-Length: ${body.length}\r\n`, body));
    await vi.waitFor(() => expect(client.received).toMatch(/^HTTP\/1\.1 200 [\s\S]*created/));
  });

  it("resizes the terminal of the session's own containers and execs only", async () => {
    const resize = async (target: string): Promise<number> =>
      (await fetch(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}${target}/resize?h=41&w=101`, { method: "POST" })).status;
    expect(await resize("/v1.47/containers/mine")).toBe(200);
    expect(await resize("/v1.47/exec/my-exec")).toBe(200);
    expect(await resize("/v1.47/containers/foreign")).toBe(403);
    expect(await resize("/v1.47/exec/other-exec")).toBe(403);
    expect(requests.filter((line) => line.includes("resize"))).toHaveLength(2);
  });

  it("answers an attach without an upgrade", async () => {
    answer = "HTTP/1.1 200 OK\r\nContent-Type: application/vnd.docker.raw-stream\r\n\r\nprinted";
    const client = connect("POST /containers/mine/attach?stdout=1 HTTP/1.1\r\nHost: docker\r\nUpgrade: tcp\r\nContent-Length: 0\r\n\r\n");
    await vi.waitFor(() => expect(client.received).toMatch(/^HTTP\/1\.1 200 [\s\S]*printed/));
    expect(streams[0].received).not.toMatch(/upgrade/i);
  });
});
