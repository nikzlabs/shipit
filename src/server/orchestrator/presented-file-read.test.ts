import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseManager } from "../shared/database.js";
import { PresentStore } from "./present-store.js";
import { readPresentedFile } from "./presented-file-read.js";
import type { SessionRunnerInterface } from "./session-runner.js";

describe("readPresentedFile", () => {
  let db: DatabaseManager;
  let presentStore: PresentStore;
  const proxyPresentRaw = vi.fn<(id: string) => Promise<{ content: string }>>();
  const runnerRegistry = { get: () => ({ proxyPresentRaw }) as unknown as SessionRunnerInterface };
  const read = (sessionId: string, filePath: string) =>
    readPresentedFile({ presentStore, runnerRegistry }, sessionId, filePath);

  beforeEach(() => {
    db = new DatabaseManager(":memory:");
    presentStore = new PresentStore(db);
    proxyPresentRaw.mockReset().mockResolvedValue({ content: "# Notes" });
    presentStore.record({
      presentId: "p1", sessionId: "s1", filePath: "/tmp/./a.md", resolvedPath: "/tmp/./a.md",
      mimeType: "text/markdown", createdAt: "2026-12-28T00:00:00.000Z",
    });
  });
  afterEach(() => { db.close(); });

  it("reads a presented file through the session's container", async () => {
    expect(await read("s1", "/tmp/a.md")).toBe("# Notes");
    expect(proxyPresentRaw).toHaveBeenCalledWith("p1");
  });

  it.each([["s1", "/etc/passwd"], ["s2", "/tmp/a.md"]])("reads nothing for %s %s, which is not presented there", async (id, file) => {
    expect(await read(id, file)).toBeNull();
    expect(proxyPresentRaw).not.toHaveBeenCalled();
  });

  it("is null when the file is gone, and an error when the container does not answer", async () => {
    proxyPresentRaw.mockRejectedValueOnce(new Error("Presentation file is no longer on disk"));
    expect(await read("s1", "/tmp/a.md")).toBeNull();
    proxyPresentRaw.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(read("s1", "/tmp/a.md")).rejects.toMatchObject({ statusCode: 503 });
    await expect(readPresentedFile({ presentStore, runnerRegistry: { get: () => undefined } }, "s1", "/tmp/a.md"))
      .rejects.toMatchObject({ statusCode: 503 });
  });
});
