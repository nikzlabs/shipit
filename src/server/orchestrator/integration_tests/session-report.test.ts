import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Keep naming local and preserve the supplied titles.
vi.mock("../session-namer.js", () => ({
  generateSessionName: vi.fn().mockResolvedValue({ name: null }),
}));

import type { FastifyInstance } from "fastify";
import { clearSessionReportRateLimits } from "../services/session-report.js";
import type { FakeClaudeProcess } from "./test-helpers.js";
import { waitFor } from "./container-test-helpers.js";
import { createSpawnTestApp, type SpawnTestApp } from "./spawn-test-helpers.js";

const REPO_URL = "https://github.com/owner/session-report-test.git";

describe("Integration: session report (docs/233)", () => {
  let spawnApp: SpawnTestApp;
  let app: FastifyInstance;
  let spawnedAgents: FakeClaudeProcess[];
  let createParent: SpawnTestApp["createParent"];

  beforeEach(async () => {
    clearSessionReportRateLimits();
    spawnApp = await createSpawnTestApp(REPO_URL);
    ({ app, spawnedAgents, createParent } = spawnApp);
  });

  afterEach(() => spawnApp.close());

  const spawnChild = (parentId: string, title: string) =>
    spawnApp.spawnChild(parentId, { prompt: `Work on ${title}`, title });

  function report(sessionId: string, payload: Record<string, unknown>) {
    return app.inject({ method: "POST", url: `/api/sessions/${sessionId}/report`, payload });
  }

  async function reportCards(sessionId: string): Promise<Record<string, unknown>[]> {
    const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/history` });
    const messages = (res.json() as { messages: { sessionReport?: Record<string, unknown> }[] }).messages;
    return messages.filter((m) => m.sessionReport).map((m) => m.sessionReport!);
  }

  it("a child resolves ITSELF and its parent, but never its siblings", { timeout: 20_000 }, async () => {
    const parentId = await createParent();
    const childA = await spawnChild(parentId, "Druid catalog");
    const childB = await spawnChild(parentId, "Elementalist catalog");

    const res = await app.inject({ method: "GET", url: `/api/sessions/${childB}/cohort` });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      self: { id: string; title: string };
      parent?: { id: string };
      children: unknown[];
    };
    expect(body.self).toMatchObject({ id: childB, title: "Elementalist catalog" });
    expect(body.parent?.id).toBe(parentId);
    expect(body).not.toHaveProperty("siblings");
    expect(res.body).not.toContain(childA);
    expect(body.children).toEqual([]);

    const parentRes = await app.inject({ method: "GET", url: `/api/sessions/${parentId}/cohort` });
    const parentBody = parentRes.json() as { parent?: unknown; children: { id: string }[] };
    expect(parentBody.parent).toBeUndefined();
    expect(parentBody.children.map((c) => c.id).sort()).toEqual([childA, childB].sort());
  });

  it("delivers a child's report to the parent as a card and an inbox message", { timeout: 20_000 }, async () => {
    const parentId = await createParent();
    const childId = await spawnChild(parentId, "Elementalist catalog");

    const res = await report(childId, {
      body: "The shared regen command deletes every catalog, not just mine.",
      subject: "regen wipes data/catalogs",
      severity: "blocker",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      to: "parent",
      severity: "blocker",
      recipients: [{ sessionId: parentId, relation: "child", woken: true }],
    });

    const cards = await reportCards(parentId);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      fromSessionId: childId,
      severity: "blocker",
      subject: "regen wipes data/catalogs",
      relation: "child",
    });

    // docs/328-session-message-inbox — the parent's turn says that a message waits; the
    // report itself is what the parent's agent reads from its inbox.
    await waitFor(
      () => spawnedAgents.some((a) => a.runCalled && a.lastPrompt?.includes("shipit session inbox")),
      10_000,
      "the parent's inbox turn started",
    );
    const told = spawnedAgents.find((a) => a.lastPrompt?.includes("shipit session inbox"))!;
    expect(told.lastPrompt).not.toContain("deletes every catalog");

    const inbox = await app.inject({ method: "POST", url: `/api/sessions/${parentId}/inbox/read`, payload: {} });
    const messages = inbox.json().messages as { text: string; from?: { sessionId: string } }[];
    expect(messages).toHaveLength(1);
    expect(messages[0]!.from?.sessionId).toBe(childId);
    expect(messages[0]!.text).toContain("report from child");
    expect(messages[0]!.text).toContain("BLOCKER");
    expect(messages[0]!.text).toContain("deletes every catalog");
  });

  it("rejects sibling/cohort delivery without touching any transcript", { timeout: 30_000 }, async () => {
    const parentId = await createParent();
    const druid = await spawnChild(parentId, "Druid catalog");
    const necro = await spawnChild(parentId, "Necromancer catalog");
    const elem = await spawnChild(parentId, "Elementalist catalog");
    const sessionIds = [parentId, druid, necro, elem];
    await waitFor(
      () => spawnedAgents.filter((agent) => agent.runCalled).length === 3,
      10_000,
      "initial child turns started",
    );
    const agentsBefore = spawnedAgents.map((agent) => ({
      runCalled: agent.runCalled,
      lastPrompt: agent.lastPrompt,
    }));
    const queuesBefore = await Promise.all(sessionIds.map(async (sessionId) => {
      const status = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/status` });
      return (status.json() as { queueLength: number }).queueLength;
    }));

    const res = await report(elem, { body: "Do not run npm run regen.", to: "cohort", severity: "warn" });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: string }).error).toMatch(/only to their parent/i);

    expect(await reportCards(parentId)).toHaveLength(0);
    expect(await reportCards(druid)).toHaveLength(0);
    expect(await reportCards(necro)).toHaveLength(0);
    expect(await reportCards(elem)).toHaveLength(0);
    expect(spawnedAgents.map((agent) => ({
      runCalled: agent.runCalled,
      lastPrompt: agent.lastPrompt,
    }))).toEqual(agentsBefore);
    const queuesAfter = await Promise.all(sessionIds.map(async (sessionId) => {
      const status = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/status` });
      return (status.json() as { queueLength: number }).queueLength;
    }));
    expect(queuesAfter).toEqual(queuesBefore);
  });

  it("rejects a report from a session with no parent", { timeout: 20_000 }, async () => {
    const parentId = await createParent();
    const res = await report(parentId, { body: "nobody to tell" });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: string }).error).toMatch(/no parent/i);
  });

  it("rejects an invalid severity without touching any transcript", { timeout: 20_000 }, async () => {
    const parentId = await createParent();
    const childId = await spawnChild(parentId, "Elementalist catalog");

    const res = await report(childId, { body: "hi", severity: "urgent" });
    expect(res.statusCode).toBe(400);
    expect(await reportCards(parentId)).toHaveLength(0);
  });
});
