import { describe, it, expect, vi } from "vitest";
import { installHarness, makeWorkspace } from "./install-controller-test-helpers.js";
import {
  formatEmptyDepDirsFailureMessage,
  formatInstallFailureMessage,
  formatStaleDepDirsFailureMessage,
} from "./install-failure.js";

describe("formatInstallFailureMessage", () => {
  it("returns just the command + code when there is no stderr", () => {
    expect(formatInstallFailureMessage("npm install", 1, "")).toBe(
      'Command "npm install" exited with code 1',
    );
  });

  it("appends the stderr tail so the failure says WHY (the EACCES case)", () => {
    const stderr =
      "npm error code EACCES\n" +
      "npm error syscall open\n" +
      "npm error path /workspace/package-lock.json\n" +
      "npm error errno -13\n" +
      "npm error Error: EACCES: permission denied, open '/workspace/package-lock.json'\n";
    const msg = formatInstallFailureMessage("npm install", 1, stderr);
    expect(msg).toContain('Command "npm install" exited with code 1');
    expect(msg).toContain("EACCES: permission denied");
  });

  it("keeps only the last few non-empty lines", () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const msg = formatInstallFailureMessage("npm ci", 7, lines);
    expect(msg).toContain("line 19");
    expect(msg).toContain("line 14");
    expect(msg).not.toContain("line 13");
  });

  it("ignores blank/whitespace-only trailing lines", () => {
    const msg = formatInstallFailureMessage("npm install", 1, "boom\n\n   \n");
    expect(msg).toBe('Command "npm install" exited with code 1\nboom');
  });

  it("names every empty dep dir, and both ways out of the failure", () => {
    const msg = formatEmptyDepDirsFailureMessage(["game/node_modules", "tools/debug/node_modules"]);
    expect(msg).toContain("game/node_modules");
    expect(msg).toContain("tools/debug/node_modules");
    expect(msg).toContain("agent.dep-dirs");
    expect(msg).toContain("dep dirs empty");
  });

  it("reads as singular for one dir", () => {
    expect(formatEmptyDepDirsFailureMessage(["node_modules"])).toContain("dep dir empty");
  });

  it("names the disagreeing packages, and caps the examples it lists", () => {
    const msg = formatStaleDepDirsFailureMessage(
      [
        {
          depDir: "game/node_modules",
          mismatches: [
            { packagePath: "node_modules/vite", expected: "5.4.0", found: "4.0.0" },
            { packagePath: "node_modules/rollup", expected: "4.0.0", found: null },
            { packagePath: "node_modules/esbuild", expected: "0.21.0", found: "0.19.0" },
            { packagePath: "node_modules/postcss", expected: "8.4.0", found: "8.3.0" },
          ],
        },
      ],
      3,
    );
    expect(msg).toContain("game/node_modules");
    expect(msg).toContain("node_modules/vite: lockfile wants 5.4.0, tree has 4.0.0");
    expect(msg).toContain("node_modules/rollup: lockfile wants 4.0.0, tree has nothing");
    expect(msg).not.toContain("postcss");
    expect(msg).toContain("+1 more");
    expect(msg).not.toContain("agent.dep-dirs");
  });

  it("reads as singular for one stale dir, and says nothing about a cap when all fit", () => {
    const msg = formatStaleDepDirsFailureMessage(
      [{ depDir: "node_modules", mismatches: [{ packagePath: "node_modules/a", expected: "2.0.0", found: "1.0.0" }] }],
      3,
    );
    expect(msg).toContain("dep dir out of date");
    expect(msg).not.toContain("more");
  });
});

describe("the stderr of a failed install", () => {
  it("is cut to its end in the failure message, also when it is one long line", async () => {
    const command = "head -c 200000 /dev/zero | tr '\\0' x >&2; echo THE-END >&2; exit 3";
    const harness = installHarness();
    try {
      const { workspaceDir, stateDir } = makeWorkspace(`  install:\n    - ${JSON.stringify(command)}\n`);
      harness.register(workspaceDir, stateDir);
      await harness.app.inject({ method: "POST", url: "/install", payload: { commands: [command] } });
      const failure = await vi.waitFor(() => {
        const event = harness.events.find((e) => e.type === "install_error");
        expect(event).toBeDefined();
        return event!;
      }, { timeout: 10_000 });
      const { message } = failure.data as { message: string };
      expect(message).toMatch(/exited with code 3\nx{1000,}THE-END$/);
      expect(message.length).toBeLessThan(65 * 1024);
    } finally {
      await harness.close();
    }
  });
});
