import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { TestModule, TestRunEndReason } from "vitest/reporters";
import LLMReporter from "../vitest-llm-reporter.js";

afterEach(() => { vi.restoreAllMocks(); });

function report(results: unknown[], reason: TestRunEndReason, unhandled: { message: string }[] = []): string {
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((text) => { out += String(text); return true; });
  const mod = {
    relativeModuleId: "a.test.ts",
    errors: () => [],
    children: { allTests: () => results.map((result) => ({ fullName: "t", result: () => result })) },
  };
  new LLMReporter().onTestRunEnd([mod as unknown as TestModule], unhandled, reason);
  vi.restoreAllMocks();
  return out;
}

it("puts the caret under the reported column", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "llm-reporter-")), "a.test.ts");
  try {
    fs.writeFileSync(file, "one\nexpect(zz).toBe(2);\n");
    const out = report([{ state: "failed", errors: [{ message: "m", stacks: [{ file, line: 2, column: 12 }] }] }], "failed");
    const lines = out.split("\n");
    const caret = lines.findIndex((line) => line.trim() === "^");
    expect(lines[caret - 1].slice(lines[caret].indexOf("^"))).toBe("toBe(2);");
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

it("does not call an interrupted run a pass", () => {
  expect(report([{ state: "passed" }], "passed")).toMatch(/^PASS \|/m);
  expect(report([{ state: "passed" }], "interrupted")).toMatch(/^INTERRUPTED \|/m);
});

it("does not call a run with an unhandled error a pass", () => {
  expect(report([{ state: "passed" }], "passed", [{ message: "late rejection" }])).toMatch(/^FAIL \|/m);
});
