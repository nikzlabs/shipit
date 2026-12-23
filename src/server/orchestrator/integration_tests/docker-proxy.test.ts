import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createDockerProxy, PARENT_SESSION_LABEL } from "../docker-proxy.js";
import type { DockerProxyDeps } from "../docker-proxy.js";
import { addPulled, FakeImageStore, testSessionImages } from "../image-test-helpers.js";

function createMockDaemon() {
  const containers = new Map<string, { labels: Record<string, string>; running: boolean; hostConfig: Record<string, unknown> }>();
  const networks = new Map<string, { labels: Record<string, string> }>();
  const volumes = new Map<string, { labels: Record<string, string> }>();
  const execs = new Map<string, string>();
  let ctr = 0;
  let execCtr = 0;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "docker-int-"));
  const socketPath = path.join(tmpDir, "docker.sock");

  const server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    const method = (req.method ?? "GET").toUpperCase();
    const chunks: Buffer[] = [];

    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      const raw = Buffer.concat(chunks).toString();
      if (raw) try { body = JSON.parse(raw); } catch { /* */ }

      const json = (status: number, data: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };

      if (url === "/_ping") { res.writeHead(200); res.end("OK"); return; }

      if ((/\/containers\/create/.exec(url)) && method === "POST") {
        ctr++;
        const id = `c-${ctr}`;
        containers.set(id, {
          labels: (body.Labels ?? {}) as Record<string, string>,
          running: false,
          hostConfig: (body.HostConfig ?? {}) as Record<string, unknown>,
        });
        json(201, { Id: id });
        return;
      }

      if ((/\/containers\/json/.exec(url)) && method === "GET") {
        json(200, [...containers.entries()].filter(() => true).map(([id, c]) => ({
          Id: id, Labels: c.labels, State: c.running ? "running" : "created",
        })));
        return;
      }

      const inspMatch = /\/containers\/([^/]+)\/json/.exec(url);
      if (inspMatch && method === "GET") {
        const c = containers.get(inspMatch[1]);
        if (!c) { json(404, { message: "not found" }); return; }
        json(200, {
          Id: inspMatch[1],
          Config: { Labels: c.labels },
          State: { Running: c.running },
          HostConfig: c.hostConfig,
        });
        return;
      }

      const startMatch = /\/containers\/([^/]+)\/start/.exec(url);
      if (startMatch && method === "POST") {
        const c = containers.get(startMatch[1]);
        if (!c) { json(404, {}); return; }
        c.running = true;
        json(204, {});
        return;
      }

      const stopMatch = /\/containers\/([^/]+)\/stop/.exec(url);
      if (stopMatch && method === "POST") {
        const c = containers.get(stopMatch[1]);
        if (!c) { json(404, {}); return; }
        c.running = false;
        json(204, {});
        return;
      }

      const killMatch = /\/containers\/([^/]+)\/kill/.exec(url);
      if (killMatch && method === "POST") {
        const c = containers.get(killMatch[1]);
        if (!c) { json(404, {}); return; }
        c.running = false;
        json(204, {});
        return;
      }

      const logsMatch = /\/containers\/([^/]+)\/logs/.exec(url);
      if (logsMatch && method === "GET") {
        const c = containers.get(logsMatch[1]);
        if (!c) { json(404, {}); return; }
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end("fake log output\n");
        return;
      }

      const delMatch = (/\/containers\/([^/]+)$/.exec(url)) && method === "DELETE";
      if (delMatch) {
        const id = /\/containers\/([^/]+)$/.exec(url)![1];
        containers.delete(id);
        json(204, {});
        return;
      }

      const execCreateMatch = /\/containers\/([^/]+)\/exec/.exec(url);
      if (execCreateMatch && method === "POST") {
        const cid = execCreateMatch[1];
        if (!containers.has(cid)) { json(404, {}); return; }
        execCtr++;
        const eid = `e-${execCtr}`;
        execs.set(eid, cid);
        json(201, { Id: eid });
        return;
      }

      const execInspMatch = /\/exec\/([^/]+)\/json/.exec(url);
      if (execInspMatch && method === "GET") {
        const cid = execs.get(execInspMatch[1]);
        if (!cid) { json(404, {}); return; }
        json(200, { ID: execInspMatch[1], ContainerID: cid });
        return;
      }

      const execStartMatch = /\/exec\/([^/]+)\/start/.exec(url);
      if (execStartMatch && method === "POST") {
        if (!execs.has(execStartMatch[1])) { json(404, {}); return; }
        json(200, {});
        return;
      }

      if ((/\/networks\/create/.exec(url)) && method === "POST") {
        const id = `n-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        networks.set(id, { labels: (body.Labels ?? {}) as Record<string, string> });
        json(201, { Id: id });
        return;
      }

      if ((/\/networks(\?|$)/.exec(url)) && method === "GET" && !(/\/networks\/[^?]/.exec(url))) {
        json(200, [...networks.entries()].map(([id, n]) => ({ Id: id, Name: id, Labels: n.labels })));
        return;
      }

      const netInspMatch = /\/networks\/([^/?]+)$/.exec(url);
      if (netInspMatch && method === "GET") {
        const n = networks.get(netInspMatch[1]);
        if (!n) { json(404, {}); return; }
        json(200, { Id: netInspMatch[1], Labels: n.labels });
        return;
      }

      if (netInspMatch && method === "DELETE") {
        const id = /\/networks\/([^/?]+)$/.exec(url)![1];
        networks.delete(id);
        json(204, {});
        return;
      }

      if ((/\/networks\/[^/]+\/connect/.exec(url)) && method === "POST") {
        json(200, {});
        return;
      }

      if ((/\/networks\/[^/]+\/disconnect/.exec(url)) && method === "POST") {
        json(200, {});
        return;
      }

      if ((/\/volumes\/create/.exec(url)) && method === "POST") {
        const name = (body.Name as string) ?? `v-${Date.now()}`;
        volumes.set(name, { labels: (body.Labels ?? {}) as Record<string, string> });
        json(201, { Name: name, Labels: (body.Labels ?? {}) });
        return;
      }

      if ((/\/volumes(\?|$)/.exec(url)) && method === "GET" && !(/\/volumes\/[^?]/.exec(url))) {
        json(200, { Volumes: [...volumes.entries()].map(([n, v]) => ({ Name: n, Labels: v.labels })) });
        return;
      }

      const volInspMatch = /\/volumes\/([^/?]+)$/.exec(url);
      if (volInspMatch && method === "GET") {
        const v = volumes.get(volInspMatch[1]);
        if (!v) { json(404, {}); return; }
        json(200, { Name: volInspMatch[1], Labels: v.labels });
        return;
      }

      if (volInspMatch && method === "DELETE") {
        const name = /\/volumes\/([^/?]+)$/.exec(url)![1];
        volumes.delete(name);
        json(204, {});
        return;
      }

      json(404, { message: `unhandled: ${method} ${url}` });
    });
  });

  return {
    server, socketPath, containers, networks, volumes, execs,
    close: () => new Promise<void>((r) => {
      server.close(() => {
        try { fs.unlinkSync(socketPath); } catch { /* */ }
        try { fs.rmdirSync(tmpDir); } catch { /* */ }
        r();
      });
    }),
  };
}

function req(
  proxyUrl: string, method: string, urlPath: string, body?: unknown,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, proxyUrl);
    const headers: Record<string, string> = {};
    let bodyStr: string | undefined;
    if (body) {
      bodyStr = JSON.stringify(body);
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(bodyStr));
    }
    const r = http.request({ hostname: u.hostname, port: Number(u.port), path: u.pathname + u.search, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { parsed = text; }
        resolve({ status: res.statusCode ?? 500, body: parsed });
      });
    });
    r.on("error", reject);
    if (bodyStr) r.write(bodyStr);
    r.end();
  });
}

describe("Docker proxy integration", () => {
  let daemon: ReturnType<typeof createMockDaemon>;
  let proxy: http.Server;
  let proxyUrl: string;

  beforeEach(async () => {
    daemon = createMockDaemon();
    await new Promise<void>((r) => daemon.server.listen(daemon.socketPath, r));

    const store = new FakeImageStore();
    const images = testSessionImages(store);
    await addPulled(store, images, "alpine");
    const deps: DockerProxyDeps = {
      getSessionByContainerIp: (ip) => {
        if (ip === "127.0.0.1") {
          return {
            sessionId: "sess-1",
            hostWorkspaceDir: "/workspace/sessions/sess-1",
            dockerAccess: true,
            sessionNetworkName: "shipit-session-sess1",
          };
        }
        return undefined;
      },
      socketPath: daemon.socketPath,
      images,
    };

    proxy = createDockerProxy(deps);
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const addr = proxy.address() as AddressInfo;
    proxyUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((r) => proxy.close(() => r()));
    await daemon.close();
  });

  describe("container lifecycle (create → start → logs → stop → rm)", () => {
    it("completes full container lifecycle", async () => {
      const createRes = await req(proxyUrl, "POST", "/v1.41/containers/create", {
        Image: "alpine", Cmd: ["echo", "hello"], HostConfig: {},
      });
      expect(createRes.status).toBe(201);
      const containerId = (createRes.body as any).Id;
      expect(containerId).toBeTruthy();

      const container = daemon.containers.get(containerId);
      expect(container?.labels[PARENT_SESSION_LABEL]).toBe("sess-1");

      const startRes = await req(proxyUrl, "POST", `/v1.41/containers/${containerId}/start`);
      expect([200, 204]).toContain(startRes.status);
      expect(daemon.containers.get(containerId)?.running).toBe(true);

      const logsRes = await req(proxyUrl, "GET", `/v1.41/containers/${containerId}/logs?stdout=true`);
      expect(logsRes.status).toBe(200);

      const stopRes = await req(proxyUrl, "POST", `/v1.41/containers/${containerId}/stop`);
      expect([200, 204]).toContain(stopRes.status);
      expect(daemon.containers.get(containerId)?.running).toBe(false);

      const rmRes = await req(proxyUrl, "DELETE", `/v1.41/containers/${containerId}`);
      expect([200, 204]).toContain(rmRes.status);
      expect(daemon.containers.has(containerId)).toBe(false);
    });

    it("session network is injected into container create", async () => {
      const createRes = await req(proxyUrl, "POST", "/v1.41/containers/create", {
        Image: "alpine", HostConfig: {},
      });
      expect(createRes.status).toBe(201);
      const container = daemon.containers.get((createRes.body as any).Id);
      expect(container?.labels[PARENT_SESSION_LABEL]).toBe("sess-1");
      expect(container?.hostConfig.NetworkMode).toBe("shipit-session-sess1");
    });

    it("exec lifecycle through proxy", async () => {
      const createRes = await req(proxyUrl, "POST", "/v1.41/containers/create", {
        Image: "alpine", HostConfig: {},
      });
      const containerId = (createRes.body as any).Id;

      const execRes = await req(proxyUrl, "POST", `/v1.41/containers/${containerId}/exec`, {
        Cmd: ["ls", "-la"],
      });
      expect(execRes.status).toBe(201);
      const execId = (execRes.body as any).Id;

      const inspectRes = await req(proxyUrl, "GET", `/v1.41/exec/${execId}/json`);
      expect(inspectRes.status).toBe(200);
      expect((inspectRes.body as any).ContainerID).toBe(containerId);

      const startRes = await req(proxyUrl, "POST", `/v1.41/exec/${execId}/start`, {
        Detach: false, Tty: false,
      });
      expect(startRes.status).toBe(200);
    });
  });

  describe("network lifecycle (create → list → connect → disconnect → delete)", () => {
    it("completes full network lifecycle", async () => {
      const createRes = await req(proxyUrl, "POST", "/v1.41/networks/create", {
        Name: "my-app-net",
      });
      expect(createRes.status).toBe(201);
      const networkId = (createRes.body as any).Id;

      const network = daemon.networks.get(networkId);
      expect(network?.labels[PARENT_SESSION_LABEL]).toBe("sess-1");

      const listRes = await req(proxyUrl, "GET", "/v1.41/networks");
      expect(listRes.status).toBe(200);
      const nets = listRes.body as any[];
      expect(nets.length).toBe(1);
      expect(nets[0].Id).toBe(networkId);

      const containerRes = await req(proxyUrl, "POST", "/v1.41/containers/create", {
        Image: "alpine", HostConfig: {},
      });
      const containerId = (containerRes.body as any).Id;

      const connectRes = await req(proxyUrl, "POST", `/v1.41/networks/${networkId}/connect`, {
        Container: containerId,
      });
      expect(connectRes.status).toBe(200);

      const disconnectRes = await req(proxyUrl, "POST", `/v1.41/networks/${networkId}/disconnect`, {
        Container: containerId,
      });
      expect(disconnectRes.status).toBe(200);

      const deleteRes = await req(proxyUrl, "DELETE", `/v1.41/networks/${networkId}`);
      expect([200, 204]).toContain(deleteRes.status);
      expect(daemon.networks.has(networkId)).toBe(false);
    });
  });

  describe("volume lifecycle (create → list → inspect → delete)", () => {
    it("completes full volume lifecycle", async () => {
      const createRes = await req(proxyUrl, "POST", "/v1.41/volumes/create", {
        Name: "my-data-vol",
      });
      expect(createRes.status).toBe(201);
      expect(daemon.volumes.get("my-data-vol")?.labels[PARENT_SESSION_LABEL]).toBe("sess-1");

      daemon.volumes.set("foreign-vol", { labels: { [PARENT_SESSION_LABEL]: "other-session" } });
      const listRes = await req(proxyUrl, "GET", "/v1.41/volumes");
      expect(listRes.status).toBe(200);
      const data = listRes.body as any;
      expect(data.Volumes.length).toBe(1);
      expect(data.Volumes[0].Name).toBe("my-data-vol");

      const inspectRes = await req(proxyUrl, "GET", "/v1.41/volumes/my-data-vol");
      expect(inspectRes.status).toBe(200);

      const deleteRes = await req(proxyUrl, "DELETE", "/v1.41/volumes/my-data-vol");
      expect([200, 204]).toContain(deleteRes.status);
      expect(daemon.volumes.has("my-data-vol")).toBe(false);
    });
  });

  describe("cross-session isolation", () => {
    it("cannot access containers from other sessions", async () => {
      daemon.containers.set("foreign-c", {
        labels: { [PARENT_SESSION_LABEL]: "other-session" },
        running: true,
        hostConfig: {},
      });

      const listRes = await req(proxyUrl, "GET", "/v1.41/containers/json");
      expect((listRes.body as any[]).length).toBe(0);

      expect((await req(proxyUrl, "GET", "/v1.41/containers/foreign-c/json")).status).toBe(403);
      expect((await req(proxyUrl, "POST", "/v1.41/containers/foreign-c/start")).status).toBe(403);
      expect((await req(proxyUrl, "POST", "/v1.41/containers/foreign-c/stop")).status).toBe(403);
      expect((await req(proxyUrl, "POST", "/v1.41/containers/foreign-c/kill")).status).toBe(403);
      expect((await req(proxyUrl, "DELETE", "/v1.41/containers/foreign-c")).status).toBe(403);
    });

    it("cannot access networks from other sessions", async () => {
      daemon.networks.set("foreign-n", { labels: { [PARENT_SESSION_LABEL]: "other" } });

      expect((await req(proxyUrl, "GET", "/v1.41/networks/foreign-n")).status).toBe(403);
      expect((await req(proxyUrl, "DELETE", "/v1.41/networks/foreign-n")).status).toBe(403);
    });

    it("cannot access volumes from other sessions", async () => {
      daemon.volumes.set("foreign-v", { labels: { [PARENT_SESSION_LABEL]: "other" } });

      expect((await req(proxyUrl, "GET", "/v1.41/volumes/foreign-v")).status).toBe(403);
      expect((await req(proxyUrl, "DELETE", "/v1.41/volumes/foreign-v")).status).toBe(403);
    });

    it("network connect rejects foreign container", async () => {
      const netRes = await req(proxyUrl, "POST", "/v1.41/networks/create", { Name: "owned-net" });
      const networkId = (netRes.body as any).Id;

      daemon.containers.set("foreign-c", { labels: { [PARENT_SESSION_LABEL]: "other" }, running: true, hostConfig: {} });

      const res = await req(proxyUrl, "POST", `/v1.41/networks/${networkId}/connect`, {
        Container: "foreign-c",
      });
      expect(res.status).toBe(403);
    });
  });
});
