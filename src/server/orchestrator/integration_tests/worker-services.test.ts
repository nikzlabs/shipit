import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { InjectOptions } from "fastify";
import { SessionWorker } from "../../session/session-worker.js";
import {
  FakeWorkerAgent,
  collectSSE,
  waitFor,
} from "./container-test-helpers.js";

interface ServiceRequest {
  requestId: string;
  action: string;
  name?: string;
  lines?: number;
  timeoutMs?: number;
}

describe("Worker Service Endpoints", () => {
  let worker: SessionWorker;

  beforeEach(async () => {
    worker = new SessionWorker({
      agentFactory: () => new FakeWorkerAgent(),
      port: 0,
      host: "127.0.0.1",
    });
    await worker.start();
  });

  afterEach(async () => {
    await worker.stop();
  });

  // The worker answers the request only after the callback, so `pending` is awaited last.
  async function roundTrip(request: InjectOptions, reply: { result?: unknown; error?: string }) {
    const events: { type: string; data: unknown }[] = [];
    const address = worker.getApp().addresses()[0];
    const sse = collectSSE(`http://${address.address}:${address.port}`, (type, data) => {
      events.push({ type, data });
    });
    await new Promise(r => setTimeout(r, 100));

    const pending = worker.getApp().inject(request);
    await waitFor(() => events.some(e => e.type === "service_request"), 3000, "service_request SSE event");
    const event = events.find(e => e.type === "service_request")!.data as ServiceRequest;

    const callback = await worker.getApp().inject({
      method: "POST",
      url: "/services/_callback",
      payload: { requestId: event.requestId, ...reply },
    });
    expect(callback.statusCode).toBe(200);
    const response = await pending;
    sse.close();
    return { event, response };
  }

  it.each<[url: string, missing: string, error: string, request: InjectOptions]>([
    ["/services/start", "name", "name is required", { method: "POST", payload: {} }],
    ["/services/stop", "name", "name is required", { method: "POST", payload: {} }],
    ["/services/restart", "name", "name is required", { method: "POST", payload: {} }],
    ["/services/_callback", "requestId", "requestId is required", { method: "POST", payload: {} }],
    ["/services/logs", "name", "name is required", { method: "GET" }],
  ])("returns 400 for %s without %s", async (url, _missing, error, request) => {
    const res = await worker.getApp().inject({ ...request, url });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error });
  });

  it("returns 404 for /services/_callback with unknown requestId", async () => {
    const res = await worker.getApp().inject({
      method: "POST",
      url: "/services/_callback",
      payload: { requestId: "unknown-123" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("emits service_request SSE event for /services/list", async () => {
    const { event, response } = await roundTrip(
      { method: "GET", url: "/services/list" },
      { result: { services: [{ name: "web", status: "running", port: 3000, preview: "auto" }] } },
    );

    expect(event.action).toBe("list");
    expect(event.requestId).toBeDefined();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      services: [{ name: "web", status: "running", port: 3000, preview: "auto" }],
    });
  });

  it("emits service_request SSE event for /services/start", async () => {
    const { event, response } = await roundTrip(
      { method: "POST", url: "/services/start", payload: { name: "db" } },
      { result: { ok: true, name: "db", status: "running" } },
    );

    expect(event.action).toBe("start");
    expect(event.name).toBe("db");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true, name: "db", status: "running" });
  });

  it("emits a service_request SSE event for /services/logs, carrying --lines", async () => {
    const { event, response } = await roundTrip(
      { method: "GET", url: "/services/logs?name=web&lines=50" },
      { result: { name: "web", logs: "boot line" } },
    );

    expect(event.action).toBe("logs");
    expect(event.name).toBe("web");
    expect(event.lines).toBe(50);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ name: "web", logs: "boot line" });
  });

  it("consumes timeoutMs locally rather than forwarding it to the orchestrator", async () => {
    const { event } = await roundTrip(
      { method: "POST", url: "/services/start", payload: { name: "db", timeoutMs: 30_000 } },
      { result: { name: "db", status: "running" } },
    );

    expect(event.action).toBe("start");
    expect(event.name).toBe("db");
    expect(event.timeoutMs).toBeUndefined();
  });

  it("resolves with error when callback contains error", async () => {
    const { response } = await roundTrip(
      { method: "POST", url: "/services/stop", payload: { name: "nonexistent" } },
      { error: "Unknown service: nonexistent" },
    );

    expect(response.statusCode).toBe(500);
  });
});
