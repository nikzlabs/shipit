import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  classifySpawnFailure,
  recordSpawnInvocation,
} from "./spawn-telemetry.js";

describe("classifySpawnFailure", () => {
  it("maps 404 to parent_missing", () => {
    expect(classifySpawnFailure(404, "Parent session not found")).toBe("parent_missing");
  });

  it("maps 400 to invalid_request", () => {
    expect(classifySpawnFailure(400, "Invalid branch name")).toBe("invalid_request");
  });

  it("maps 429 to quota_per_turn when the message names the per-turn cap", () => {
    expect(classifySpawnFailure(429, "Per-turn spawn limit reached (4).")).toBe("quota_per_turn");
  });

  it("maps 429 to quota_per_parent otherwise", () => {
    expect(
      classifySpawnFailure(429, "This session already has 16 unfinished spawned children (max 16)."),
    ).toBe("quota_per_parent");
  });

  it("falls back to error for any other status", () => {
    expect(classifySpawnFailure(500, "boom")).toBe("error");
    expect(classifySpawnFailure(0, "network")).toBe("error");
  });
});

describe("recordSpawnInvocation", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  it("emits a structured `[spawn-telemetry]` log line per invocation", () => {
    recordSpawnInvocation({
      parentSessionId: "p1",
      spawnedByTurn: "turn-a",
      agentId: "claude",
      outcome: "success",
      statusCode: 200,
      childSessionId: "c1",
    });
    expect(logSpy).toHaveBeenCalledOnce();
    const line = logSpy.mock.calls[0][0] as string;
    expect(line).toContain("[spawn-telemetry]");
    expect(line).toContain("outcome=success");
    expect(line).toContain("status=200");
    expect(line).toContain("parent=p1");
    expect(line).toContain("agent=claude");
    expect(line).toContain("turn=turn-a");
    expect(line).toContain("child=c1");
  });

  it("omits the turn field when no spawnedByTurn is supplied", () => {
    recordSpawnInvocation({
      parentSessionId: "p1",
      agentId: "claude",
      outcome: "success",
      statusCode: 200,
      childSessionId: "c1",
    });
    const line = logSpy.mock.calls[0][0] as string;
    expect(line).not.toContain("turn=");
  });

  it("truncates oversize error messages to 200 chars", () => {
    const huge = "x".repeat(500);
    recordSpawnInvocation({
      parentSessionId: "p1",
      agentId: "claude",
      outcome: "error",
      statusCode: 500,
      errorMessage: huge,
    });
    const line = logSpy.mock.calls[0][0] as string;
    const match = /error="([^"]+)"/.exec(line);
    expect(match).not.toBeNull();
    expect(match![1].length).toBe(200);
  });
});
