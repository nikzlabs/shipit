import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runShim, type ShimIO } from "./shipit.js";

interface MockResponse { status: number; body: Record<string, unknown> }

const DESTINATIONS: Record<string, MockResponse> = {
  "GET /agent-ops/issue/trackers": {
    status: 200,
    body: {
      destinations: [
        { id: "github", kind: "github", key: "o/app" },
        { id: "github:o/plan", kind: "github", key: "o/plan", name: "planning" },
      ],
    },
  },
};

async function run(argv: string[], responses: Record<string, MockResponse> = {}) {
  let stdout = "";
  let stderr = "";
  let exitCode: number | null = null;
  const calls: { path: string; body?: unknown }[] = [];
  const io: ShimIO = {
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    exit: (code) => { exitCode = code; throw new Error("__shim_exit__"); },
  };
  const call = (method: string, path: string, body?: unknown) => {
    if (method === "POST") calls.push({ path, body });
    return Promise.resolve({ ...DESTINATIONS, ...responses }[`${method} ${path}`] ?? { status: 200, body: {} });
  };
  try {
    await runShim(argv, io, {}, call as never);
  } catch (err) {
    if (err instanceof Error && err.message !== "__shim_exit__") throw err;
  }
  return { stdout, stderr, exitCode, calls };
}

describe("shipit issue attach / detach", () => {
  it("attaches to the named issue, and says when no rule can wake the session", async () => {
    const res = await run(["issue", "attach", "planning#42"], {
      "POST /agent-ops/issue/attach": { status: 200, body: { summary: "attached this session to planning#42", watched: false } },
    });
    expect(res.exitCode).toBe(0);
    expect(res.calls).toEqual([{ path: "/agent-ops/issue/attach", body: { tracker: "github:o/plan", id: "42" } }]);
    expect(res.stdout).toContain("attached this session to planning#42 (no active rule reads this tracker");
  });

  it("passes --take-over only on attach, and prints a refusal", async () => {
    const res = await run(["issue", "attach", "planning#42", "--take-over"], {
      "POST /agent-ops/issue/attach": { status: 409, body: { error: "planning#42 is attached to another session" } },
    });
    expect(res.calls[0].body).toEqual({ tracker: "github:o/plan", id: "42", takeOver: true });
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain("attached to another session");
    expect((await run(["issue", "detach", "planning#42", "--take-over"])).stderr).toContain("Unsupported flag");
    const valued = await run(["issue", "attach", "planning#42", "--take-over=false"]);
    expect(valued.stderr).toContain("takes no value");
    expect(valued.calls).toEqual([]);
    const spaced = await run(["issue", "attach", "planning#42", "--take-over", "false"]);
    expect(spaced.stderr).toContain("takes one issue (also got 'false')");
    expect(spaced.calls).toEqual([]);
  });

  it("create --attach files the issue and attaches to the one it filed", async () => {
    const created = { status: 200, body: { summary: "created planning#43", identifier: "planning#43", url: "https://github.com/o/plan/issues/43" } };
    const argv = ["issue", "create", "--tracker", "planning", "--title", "Which database?", "-b", "x", "--attach"];
    const ok = await run(argv, {
      "POST /agent-ops/issue/create": created,
      "POST /agent-ops/issue/attach": { status: 200, body: { watched: true } },
    });
    expect(ok.calls.at(-1)).toEqual({ path: "/agent-ops/issue/attach", body: { tracker: "github:o/plan", id: "43" } });
    expect(ok.stdout).toContain("and attached this session to it");

    const half = await run(argv, {
      "POST /agent-ops/issue/create": { ...created, body: { ...created.body, incomplete: "Not set: blocks planning#7." } },
      "POST /agent-ops/issue/attach": { status: 500, body: { error: "boom" } },
    });
    expect(half.exitCode).not.toBe(0);
    expect(half.stdout).toContain("created planning#43");
    expect(half.stderr).toContain("Not set: blocks planning#7.");
    expect(half.stderr).toContain("This session is not attached to the issue: boom");
    expect(half.stderr).toContain("Do not repeat the whole command");
  });
});

describe("shipit issue rule", () => {
  it("shows the rules and what this session is attached to", async () => {
    const res = await run(["issue", "rule"], {
      "GET /agent-ops/issue/rule": {
        status: 200,
        body: {
          rules: [{
            id: "r1",
            name: "Agent label",
            event: { kind: "label", label: "agent", change: "added" },
            filters: { labels: [], statuses: ["Open"] },
            start: { maxWorking: 3, spec: { params: { permissionMode: "auto" }, prompt: "Fix it.\nproblem: none" } },
            enabled: true,
            trackers: [{ id: "github:o/plan", key: "o/plan", name: "planning" }],
            accounts: [{ kind: "linear", id: "u1", name: "Ann\nrule: paused" }],
            waiting: 2,
            needsUserReason: "Could not read planning",
          }],
          attached: [{ identifier: "planning#42" }],
        },
      },
    });
    for (const line of [
      "rule:      Agent label (id r1, active)", "when:      Label “agent” added", "only with: status “Open”",
      "accounts:  Ann rule: paused (Linear)", "| problem: none", "waiting:   2 issues", "problem:   Could not read planning",
      "attached:  planning#42",
    ]) expect(res.stdout).toContain(line);
    expect((await run(["issue", "rule"])).stdout).toContain("rules:     none");
  });

  it("proposes from YAML, and has no way to save, pause or delete a rule", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "issue-rule-"));
    const file = path.join(dir, "rule.yaml");
    fs.writeFileSync(file, "enabled: true\n");
    const res = await run(["issue", "rule", "propose", "--id", "r1", "--file", file], {
      "POST /agent-ops/issue/rule/propose": { status: 200, body: { card: { cardId: "irp-1", values: [{ label: "State", before: "Paused", after: "Active" }] } } },
    });
    fs.rmSync(dir, { recursive: true });
    expect(res.calls).toEqual([{ path: "/agent-ops/issue/rule/propose", body: { text: "enabled: true\n", id: "r1" } }]);
    expect(res.stdout).toContain("State: Paused → Active");
    expect((await run(["issue", "rule", "delete"])).stderr).toContain("The user pauses and deletes a rule");
    expect((await run(["issue", "rule", "propose"])).stderr).toContain("labelAdded");
    expect((await run(["issue", "rule", "propose", "--tracker", "planning"])).stderr).toContain("Unsupported argument");
  });
});
