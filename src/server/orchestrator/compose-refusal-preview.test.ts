import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { ServiceManager } from "./service-manager.js";
import { testServiceManager } from "./compose-test-helpers.js";
import { ContainerSessionRunner } from "./container-session-runner.js";
import { buildComposeAttachReplay } from "./compose-attach-replay.js";
import type { WsServerMessage } from "../shared/types.js";

const RUNNING = "services:\n  web:\n    image: node:20\n    user: '1001:1001'\n    ports: ['3000:3000']\n";
const MERGE_KEY = `x-base: &base\n  image: node:20\nservices:\n  web:\n    <<: *base\n    user: '1001:1001'\n    ports: ['3000:3000']\n`;

describe("a compose file refused on a reconcile (#3697)", () => {
  let tmpDir: string | undefined;
  let current: ServiceManager | undefined;

  afterEach(async () => {
    await current?.stop();
    current = undefined;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  });

  async function runningPreview() {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "compose-refusal-"));
    const workspaceDir = path.join(tmpDir, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const composePath = path.join(workspaceDir, "docker-compose.yml");
    fs.writeFileSync(composePath, RUNNING);
    const responses: Record<string, string> = {
      ps: JSON.stringify({ Service: "web", ID: "abc123", State: "running", ExitCode: 0 }),
      inspect: JSON.stringify([{ NetworkSettings: { Networks: { "shipit-session-s1": { IPAddress: "172.20.0.2" } } } }]),
    };
    const mgr = testServiceManager({
      sessionId: "s1",
      workspaceDir,
      serviceEnvDir: path.join(tmpDir, "service-env"),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      containServicesFn: async () => undefined,
      composeRunner: async () => undefined,
      composeQuery: async (args) => responses[args.find((a) => a in responses) ?? ""] ?? "",
      pollIntervalMs: 0,
    });
    current = mgr;
    // It would spawn the real docker CLI.
    vi.spyOn(mgr, "streamLogs").mockImplementation(() => undefined);
    const runner = new ContainerSessionRunner({
      sessionId: "s1",
      sessionDir: workspaceDir,
      defaultAgentId: "claude",
      workerUrl: "http://127.0.0.1:1",
    });
    const emitted: WsServerMessage[] = [];
    runner.on("message", (msg: WsServerMessage) => emitted.push(msg));
    runner.setServiceManager(mgr);
    await mgr.start();
    expect(runner.buildPreviewStatus()).toMatchObject({ running: true, port: 3000 });
    emitted.length = 0;
    return { mgr, runner, emitted, composePath };
  }

  it.each([
    ["a rule of contained sessions", MERGE_KEY, "YAML merge keys"],
    ["invalid YAML", "services: [\n", "not valid YAML"],
  ])("replaces the running preview with the error: %s", async (_name, content, reason) => {
    const { mgr, runner, emitted, composePath } = await runningPreview();
    fs.writeFileSync(composePath, content);

    await expect(mgr.reconcile()).rejects.toThrow(reason);

    // In this order: the client clears its error on a list.
    expect(emitted).toEqual([
      { type: "service_list", sessionId: "s1", services: [] },
      expect.objectContaining({ type: "preview_status", running: false }),
      { type: "compose_error", sessionId: "s1", message: expect.stringContaining(reason) as string },
    ]);

    expect(runner.buildPreviewStatus()).toMatchObject({ running: false });
    expect(buildComposeAttachReplay(mgr, "s1")).toContainEqual({
      type: "compose_error", sessionId: "s1", message: expect.stringContaining(reason) as string,
    });
  });

  it("brings the preview back when the file is accepted again", async () => {
    const { mgr, runner, composePath } = await runningPreview();
    fs.writeFileSync(composePath, MERGE_KEY);
    await expect(mgr.reconcile()).rejects.toThrow();

    fs.writeFileSync(composePath, RUNNING);
    await mgr.reconcile();

    expect(mgr.startError).toBeNull();
    expect(runner.buildPreviewStatus()).toMatchObject({ running: true, port: 3000 });
  });

  it("clears the error when the project stops declaring a compose file", async () => {
    const { mgr, emitted, composePath } = await runningPreview();
    fs.writeFileSync(composePath, MERGE_KEY);
    await expect(mgr.reconcile()).rejects.toThrow();
    emitted.length = 0;

    mgr.updateComposeConfig({ file: "docker-compose.yml", dockerSocket: false }, { noProjectCompose: true });
    await mgr.reconcile();

    expect(mgr.startError).toBeNull();
    expect(emitted.map((m) => m.type)).toContain("service_list");
  });

  it("reports nothing for a refusal that a stop overtook", async () => {
    const { mgr, emitted, composePath } = await runningPreview();
    fs.writeFileSync(composePath, MERGE_KEY);

    const reconciling = mgr.reconcile();
    await mgr.stop();
    await expect(reconciling).rejects.toThrow();

    expect(mgr.startError).toBeNull();
    expect(emitted.map((m) => m.type)).not.toContain("compose_error");
  });
});
