import { describe, it, expect } from "vitest";
import { runShim, type ShimIO } from "./shipit.js";

interface Reply { status: number; body: Record<string, unknown> }

async function run(argv: string[], reply: Reply = { status: 200, body: {} }) {
  let [stdout, stderr] = ["", ""];
  let exitCode: number | null = null;
  const calls: { method: string; path: string; body: unknown }[] = [];
  const io: ShimIO = {
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    exit: (code) => {
      exitCode = code;
      throw new Error("__shim_exit__");
    },
  };
  try {
    await runShim(["timer", ...argv], io, {}, (async (method: string, path: string, body: unknown) => {
      calls.push({ method, path, body });
      return reply;
    }) as never);
  } catch (err) {
    if (err instanceof Error && err.message !== "__shim_exit__") throw err;
  }
  return { stdout, stderr, exitCode, calls };
}

const TIMER = { id: "1a2b", note: "Check the deploy.\nThen test.", due: "2026-12-25 09:00 (Europe/Zurich)" };

describe("shipit timer (docs/354-session-timers)", () => {
  it("sets one, and names the zone that the time is in", async () => {
    const out = await run(
      ["set", "--at", "2026-12-25 09:00", "--time-zone", "Europe/Zurich", "--note", "Check"],
      { status: 200, body: { timer: TIMER } },
    );
    expect(out.calls).toEqual([{
      method: "POST", path: "/agent-ops/timers", body: { at: "2026-12-25 09:00", timeZone: "Europe/Zurich", note: "Check" },
    }]);
    expect(out.stdout).toContain("due:    2026-12-25 09:00 (Europe/Zurich)");
    expect(out.exitCode).toBe(0);
  });

  it.each([
    [["set", "--in", "45m"], /note is required/],
    [["read", "1a2b"], /takes no id/],
    [["set", "--in", "45m", "--note", "a", "--note-file", "b"], /not both/],
    [["set", "--at", "2026-12-25", "09:00", "--note", "a"], /Quote a time/],
    [["set", "--every", "5m", "--note", "a"], /Unsupported flag/],
    [["cancel"], /name one timer id/],
    [["snooze"], /Unsupported shipit timer subcommand/],
    [["__proto__"], /Unsupported shipit timer subcommand/],
  ])("refuses %j before it calls the server", async (argv, message) => {
    const out = await run(argv);
    expect(out.stderr).toMatch(message);
    expect(out.exitCode).toBe(2);
    expect(out.calls).toEqual([]);
  });

  it("prints what the server refused", async () => {
    const out = await run(["set", "--in", "x", "--note", "a"], { status: 400, body: { error: '"x" is not a duration.' } });
    expect(out.stderr).toContain('"x" is not a duration.');
    expect(out.exitCode).toBe(1);
  });

  it("reads the due notes whole, and says how late one is", async () => {
    const out = await run(["read"], { status: 200, body: { timers: [{ ...TIMER, late: "1 h 15 min" }] } });
    expect(out.calls).toEqual([{ method: "POST", path: "/agent-ops/timers/read", body: { all: false } }]);
    expect(out.stdout).toContain("--- timer 1a2b · due 2026-12-25 09:00 (Europe/Zurich) · 1 h 15 min late\nCheck the deploy.\nThen test.");
  });

  it("says why there is no note", async () => {
    expect((await run(["read"], { status: 200, body: { timers: [] } })).stdout).toMatch(/Nothing is due.*disarmed/);
    expect((await run(["read"], { status: 200, body: { timers: [], waiting: 2 } })).stdout).toMatch(/2 timer note\(s\) wait until the user/);
  });

  it("lists and cancels", async () => {
    expect((await run(["list"], { status: 200, body: { timers: [TIMER] } })).stdout).toContain("--- timer 1a2b · due");
    expect((await run(["list"], { status: 200, body: { timers: [] } })).stdout).toContain("No timer is armed");
    const out = await run(["cancel", "1a2b"], { status: 200, body: { timer: TIMER } });
    expect(out.calls[0].path).toBe("/agent-ops/timers/1a2b/cancel");
  });

  it("prints its own help", async () => {
    expect((await run(["set", "--help"])).stdout).toContain("shipit timer set --in 45m");
    expect((await run([])).stdout).toContain("Wait for the EVENT");
  });
});
