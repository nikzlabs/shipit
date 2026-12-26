import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseManager } from "../shared/database.js";
import type { WsServerMessage } from "../shared/types.js";
import { createLocalPresentOps, type LocalPresentOps } from "./local-present.js";
import { PresentStore } from "./present-store.js";

describe("createLocalPresentOps", () => {
  let root: string;
  let db: DatabaseManager;
  let store: PresentStore;
  let messages: WsServerMessage[];
  let ops: LocalPresentOps;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "local-present-"));
    const sessionDir = path.join(root, "workspace");
    await mkdir(sessionDir);
    await writeFile(path.join(sessionDir, "README.md"), "# Read me");
    await writeFile(path.join(root, "outside.md"), "secret");
    db = new DatabaseManager(":memory:");
    store = new PresentStore(db);
    messages = [];
    ops = createLocalPresentOps({ sessionId: "s1", sessionDir, emitMessage: (m) => { messages.push(m); } }, store);
  });

  afterEach(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  it("presents, serves and removes a document", async () => {
    const entry = await ops.presentFile("README.md");
    expect(entry).toMatchObject({ filePath: "README.md", mimeType: "text/markdown" });
    expect(messages).toEqual([{ type: "present_content", sessionId: "s1", ...entry }]);
    expect(store.listForClient("s1")).toEqual([entry]);
    expect((await ops.proxyPresentRaw(entry.presentId)).content).toBe("# Read me");
    expect((await ops.presentFile("./README.md")).presentId).toBe(entry.presentId);

    await ops.removePresentation(entry.presentId);
    expect(messages.at(-1)).toEqual({ type: "present_cleared", sessionId: "s1", presentId: entry.presentId });
    await expect(ops.proxyPresentRaw(entry.presentId)).rejects.toThrow("not found");
  });

  it("presents an uploaded document", async () => {
    await mkdir(path.join(root, "uploads"));
    await writeFile(path.join(root, "uploads", "notes.md"), "uploaded");
    const { presentId } = await ops.presentFile("/uploads/notes.md");
    expect((await ops.proxyPresentRaw(presentId)).content).toBe("uploaded");
  });

  it.each(["missing.md", "../outside.md"])("refuses %s", async (file) => {
    await expect(ops.presentFile(file)).rejects.toThrow("Could not read file");
    expect(store.listForClient("s1")).toEqual([]);
  });
});
