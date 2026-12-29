import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { antigravityInstructionMessages } from "./instructions.js";

const HOOK = fileURLToPath(new URL("./instructions-hook.ts", import.meta.url));

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-instructions-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const body = (message: string): string => message.slice(message.indexOf("\n\n") + 2);
const lines = (n: number, tag: string): string =>
  Array.from({ length: n }, (_, i) => `${tag}${String(i)} ${"x".repeat(60)}\n`).join("");

describe("antigravityInstructionMessages", () => {
  it("splits a long prompt into messages under the CLI's limit and loses nothing", () => {
    const prompt = lines(1500, "é") + "y".repeat(90_000);
    const messages = antigravityInstructionMessages(prompt, dir);
    expect(messages.length).toBeGreaterThan(3);
    for (const m of messages) expect(Buffer.byteLength(m)).toBeLessThan(40_000);
    expect(messages.map(body).join("")).toBe(prompt);
  });

  it("keeps the messages before an addition as they were", () => {
    const before = antigravityInstructionMessages(lines(1000, "L"), dir);
    const after = antigravityInstructionMessages(lines(1000, "L") + lines(1000, "M"), dir);
    expect(after.length).toBeGreaterThan(before.length);
    expect(after.slice(0, before.length - 1)).toEqual(before.slice(0, -1));
  });

  it("leaves a short AGENTS.md and GEMINI.md to the CLI, and then omits CLAUDE.md", () => {
    for (const name of ["AGENTS.md", "GEMINI.md", "CLAUDE.md"]) fs.writeFileSync(path.join(dir, name), name);
    expect(antigravityInstructionMessages(undefined, dir)).toEqual([]);
  });

  it("adds only the part of a long AGENTS.md that the CLI cuts off", () => {
    const text = lines(600, "L");
    fs.writeFileSync(path.join(dir, "AGENTS.md"), text);
    const rest = antigravityInstructionMessages(undefined, dir).map(body).join("");
    expect(text.endsWith(rest)).toBe(true);
    const kept = text.length - rest.length;
    expect(kept).toBeLessThanOrEqual(24_000);
    expect(kept).toBeGreaterThan(23_900);
  });

  it("sends CLAUDE.md when there is no AGENTS.md, unless GEMINI.md is the same file", () => {
    fs.writeFileSync(path.join(dir, "CLAUDE.md"), "CLAUDE-TEXT");
    expect(antigravityInstructionMessages(undefined, dir).map(body)).toEqual(["CLAUDE-TEXT"]);
    fs.symlinkSync("CLAUDE.md", path.join(dir, "GEMINI.md"));
    expect(antigravityInstructionMessages(undefined, dir)).toEqual([]);
  });

  it("sends the rest of a file once when AGENTS.md and GEMINI.md are the same file", () => {
    fs.writeFileSync(path.join(dir, "AGENTS.md"), lines(600, "L"));
    fs.symlinkSync("AGENTS.md", path.join(dir, "GEMINI.md"));
    expect(antigravityInstructionMessages(undefined, dir)).toHaveLength(1);
  });
});

describe("the instructions hook", () => {
  const step = (type: string, content = ""): string => `${JSON.stringify({ source: "SYSTEM", type, content })}\n`;

  function hook(messages: string[], input: Record<string, unknown>): string[] {
    const files = path.join(dir, "messages");
    fs.rmSync(files, { recursive: true, force: true });
    fs.mkdirSync(files);
    messages.forEach((m, i) => {
      fs.writeFileSync(path.join(files, `${String(i + 1).padStart(2, "0")}.md`), m);
    });
    const out = execFileSync(process.execPath, [HOOK, files], { input: JSON.stringify(input), encoding: "utf8" });
    const { injectSteps = [] } = JSON.parse(out) as {
      injectSteps?: { systemMessage: { systemMessage: string } }[];
    };
    return injectSteps.map((s) => s.systemMessage.systemMessage);
  }

  function transcript(text: string): string {
    const file = path.join(dir, "transcript_full.jsonl");
    fs.writeFileSync(file, text);
    return file;
  }

  it("injects into a conversation that has no instructions yet", () => {
    const messages = antigravityInstructionMessages("A prompt", dir);
    expect(hook(messages, { transcriptPath: transcript(step("USER_INPUT")), invocationNum: 0 })).toEqual(messages);
  });

  it("injects nothing while they are in the context, and again after a compaction", () => {
    const messages = antigravityInstructionMessages("A prompt", dir);
    const present = step("SYSTEM_MESSAGE", messages[0]);
    expect(hook(messages, { transcriptPath: transcript(present), invocationNum: 3 })).toEqual([]);
    expect(hook(messages, { transcriptPath: transcript(present + step("CHECKPOINT")), invocationNum: 3 }))
      .toEqual(messages);
  });

  it("injects only the message that changed", () => {
    fs.writeFileSync(path.join(dir, "CLAUDE.md"), "one");
    const before = antigravityInstructionMessages("A prompt", dir);
    fs.writeFileSync(path.join(dir, "CLAUDE.md"), "two");
    const after = antigravityInstructionMessages("A prompt", dir);
    const file = transcript(before.map((m) => step("SYSTEM_MESSAGE", m)).join(""));
    expect(hook(after, { transcriptPath: file, invocationNum: 0 })).toEqual([after[1]]);
  });

  it("injects a text again when it changed and then changed back", () => {
    const [a, b] = ["A prompt", "B prompt"].map((text) => antigravityInstructionMessages(text, dir));
    const seen = (sent: string[]): string => transcript(sent.map((m) => step("SYSTEM_MESSAGE", m)).join(""));
    expect(hook(a, { transcriptPath: seen([...a, ...b]), invocationNum: 0 })).toEqual(a);
    expect(hook(a, { transcriptPath: seen([...a, ...b, ...a]), invocationNum: 1 })).toEqual([]);
  });

  it("tells the parts of one text apart", () => {
    fs.writeFileSync(path.join(dir, "AGENTS.md"), lines(1500, "L"));
    const messages = antigravityInstructionMessages(lines(1000, "P"), dir);
    expect(messages.length).toBeGreaterThan(3);
    const file = transcript(messages.map((m) => step("SYSTEM_MESSAGE", m)).join(""));
    expect(hook(messages, { transcriptPath: file, invocationNum: 1 })).toEqual([]);
  });

  it("injects once per turn when the transcript cannot be read", () => {
    const messages = antigravityInstructionMessages("A prompt", dir);
    expect(hook(messages, { transcriptPath: path.join(dir, "none"), invocationNum: 0 })).toEqual(messages);
    expect(hook(messages, { transcriptPath: path.join(dir, "none"), invocationNum: 1 })).toEqual([]);
  });
});
