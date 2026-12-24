import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fullReset } from "./misc.js";
import type { SessionManager } from "../sessions.js";
import type { SessionRunnerRegistry } from "../session-runner.js";
import type { ServiceManager } from "../service-manager.js";
import type { UsageManager } from "../usage.js";

describe("fullReset", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-full-reset-")); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("stops the services of a session without a runner before it deletes the workspace", async () => {
    const file = path.join(dir, "compose.yml");
    fs.writeFileSync(file, "services: {}");
    let fileAtStop: boolean | undefined;
    let stopOpts: unknown;
    const mgr = {
      stop: async (opts: unknown) => {
        stopOpts = opts;
        await new Promise((resolve) => setTimeout(resolve, 5));
        fileAtStop = fs.existsSync(file);
      },
    } as unknown as ServiceManager;
    const serviceManagers = new Map([["reclaimed", mgr]]);

    await fullReset(
      { clear: () => {} } as unknown as SessionManager,
      { clear: () => {} } as unknown as UsageManager,
      { ids: () => [], disposeAll: () => {} } as unknown as SessionRunnerRegistry,
      dir, undefined, undefined, new Map(), undefined, serviceManagers,
    );

    expect(stopOpts).toMatchObject({ removeVolumes: true });
    expect(fileAtStop).toBe(true);
    expect(serviceManagers.size).toBe(0);
    expect(fs.existsSync(file)).toBe(false);
  });
});
