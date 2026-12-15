import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { antigravityTranscriptFile } from "../../../shared/antigravity-home.js";
import { antigravityToolArguments } from "./tool-arguments.js";

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-args-"));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function write(answers: { step_index: number; calls: [string, Record<string, unknown>][] }[]): void {
  const file = antigravityTranscriptFile(home, "c");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, answers.map((a) => `${JSON.stringify({
    step_index: a.step_index, source: "MODEL", type: "PLANNER_RESPONSE",
    tool_calls: a.calls.map(([name, args]) => ({ name, args })),
  })}\n`).join(""));
}

const find = (stepIndex: number, file: string, used = new Set<string>(), name = "write_file") =>
  antigravityToolArguments({ home, conversationId: "c", stepIndex, name, path: file, used });

describe("antigravityToolArguments", () => {
  it("takes the call from the last answer before the step, not from an earlier or later one", () => {
    write([
      { step_index: 1, calls: [["write_file", { Path: "/a", Content: "1" }]] },
      { step_index: 3, calls: [["write_file", { Path: "/a", Content: "2" }]] },
      { step_index: 5, calls: [["write_file", { Path: "/a", Content: "3" }]] },
    ]);
    expect(find(4, "/a")).toMatchObject({ Content: "2" });
  });

  it("keeps parallel calls apart, also on the same file", () => {
    write([{
      step_index: 1,
      calls: [
        ["write_file", { Path: "/b", Content: "b" }],
        ["write_file", { Path: "/a", Content: "first" }],
        ["write_file", { Path: "/a", Content: "second" }],
      ],
    }]);
    const used = new Set<string>();
    expect(find(2, "/b", used)).toMatchObject({ Content: "b" });
    expect(find(3, "/a", used)).toMatchObject({ Content: "first" });
    expect(find(4, "/a", used)).toMatchObject({ Content: "second" });
  });

  it("gives nothing when the last answer has no such call, or there is no transcript", () => {
    write([
      { step_index: 1, calls: [["write_file", { Path: "/a", Content: "old" }]] },
      { step_index: 3, calls: [["read_file", { Path: "/a" }]] },
    ]);
    expect(find(4, "/a")).toBeUndefined();
    expect(antigravityToolArguments({
      home, conversationId: "other", stepIndex: 2, name: "write_file", path: "/a", used: new Set(),
    })).toBeUndefined();
  });
});
