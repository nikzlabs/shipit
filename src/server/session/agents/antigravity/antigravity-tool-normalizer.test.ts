import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_TRANSCRIPT_TOOL_NAMES,
  antigravityMcpLabel,
  antigravitySubagentInput,
  normalizeAntigravityToolCall,
} from "./antigravity-tool-normalizer.js";
import { ANTIGRAVITY_TOOL_NAMES } from "../../../shared/agent-tool-names.js";

const PROBES = path.join(
  new URL("../../../../../docs/301-antigravity-harness/probes/", import.meta.url).pathname,
);

/** Left to render as themselves on purpose: the interactive tools' input shapes were never observed. */
const RENDERED_AS_THEMSELVES = new Set([
  "manage_task",
  "ask_custom_permission",
  "ask_permission",
  "ask_question",
]);

function toolNamesIn(capture: string): string[] {
  const observed = new Set<string>();
  for (const line of capture.split("\n")) {
    if (!line.trim()) continue;
    const name = (JSON.parse(line) as { step_update?: { tool_name?: string } })
      .step_update?.tool_name;
    if (name) observed.add(name);
  }
  return [...observed];
}

/** docs/272 Layer B: a captured name must be declared. */
function undeclaredToolNamesIn(capture: string): string[] {
  return toolNamesIn(capture)
    .filter((n) => !(ANTIGRAVITY_TOOL_NAMES as readonly string[]).includes(n));
}

/** Declared is not rendered: it also needs a card, an MCP label or a recorded decision (planning#337). */
function untreatedToolNamesIn(capture: string): string[] {
  return toolNamesIn(capture).filter((n) =>
    !(n in ANTIGRAVITY_TRANSCRIPT_TOOL_NAMES)
    && n !== "call_mcp_tool"
    && !RENDERED_AS_THEMSELVES.has(n));
}

describe("the Antigravity tool vocabulary", () => {
  it("only maps names the CLI actually offers", () => {
    for (const name of Object.keys(ANTIGRAVITY_TRANSCRIPT_TOOL_NAMES)) {
      expect(ANTIGRAVITY_TOOL_NAMES as readonly string[], `${name} is not a CLI tool`).toContain(name);
    }
  });

  it.each(["tour2.ndjson", "tour-1516.ndjson"])("declares and treats every tool name %s used", (file) => {
    const capture = fs.readFileSync(path.join(PROBES, file), "utf8");
    // An empty capture would satisfy both filters without checking anything.
    expect(toolNamesIn(capture).length).toBeGreaterThan(5);
    expect(undeclaredToolNamesIn(capture)).toEqual([]);
    expect(untreatedToolNamesIn(capture)).toEqual([]);
  });

  // The required negative control (docs/272 Step 2).
  it("flags a fabricated tool name in a capture, and still flags it once declared", () => {
    const capture = fs
      .readFileSync(path.join(PROBES, "tour2.ndjson"), "utf8")
      .replaceAll('"grep_search"', '"TaskCreateV2"');
    expect(undeclaredToolNamesIn(capture)).toEqual(["TaskCreateV2"]);
    expect(untreatedToolNamesIn(capture)).toEqual(["TaskCreateV2"]);
  });

  it("carries a write's body through to the card, not just its path", () => {
    expect(normalizeAntigravityToolCall("write_to_file", {
      TargetFile: "/workspace/a.ts", CodeContent: "export const a = 1;",
    })).toEqual({ name: "Write", input: { file_path: "/workspace/a.ts", content: "export const a = 1;" } });
  });

  it("renames the search fields each search tool actually sends", () => {
    expect(normalizeAntigravityToolCall("grep_search", {
      Query: "conversion-probe", SearchPath: "/workspace",
    })).toEqual({ name: "Grep", input: { pattern: "conversion-probe", path: "/workspace" } });
    expect(normalizeAntigravityToolCall("find_by_name", {
      Pattern: "package.json", SearchDirectory: "/workspace",
    })).toEqual({ name: "Glob", input: { pattern: "package.json", path: "/workspace" } });
  });

  it("turns the CLI's step list into the task panel's to-dos", () => {
    expect(normalizeAntigravityToolCall("update_steps", {
      steps: [
        { title: "a", status: "done" },
        { title: "b", status: "in_progress" },
        { title: "c", status: "pending" },
        { title: "d", status: "skipped" },
      ],
    })).toEqual({
      name: "TodoWrite",
      input: {
        todos: [
          { content: "a", status: "completed" },
          { content: "b", status: "in_progress" },
          { content: "c", status: "pending" },
          { content: "d", status: "completed" },
        ],
      },
    });
  });

  it("joins several subagents of one step into one card", () => {
    expect(antigravitySubagentInput([
      { type_name: "self", role: "Counter", initial_prompt: "Count." },
      { type_name: "research", role: "Reader", initial_prompt: "Read." },
    ])).toEqual({ subagent_type: "self, research", description: "Counter, Reader", prompt: "Count.\n\nRead." });
  });

  it("carries an edit's before and after text, so the diff renders", () => {
    expect(normalizeAntigravityToolCall("replace_file_content", {
      AbsolutePath: "/workspace/a.ts", TargetContent: "old", ReplacementContent: "new",
    })).toEqual({
      name: "Edit",
      input: { file_path: "/workspace/a.ts", old_string: "old", new_string: "new" },
    });
  });

  it("leaves background-task management as itself", () => {
    expect(normalizeAntigravityToolCall("manage_task", { Action: "kill", TaskId: "t-1" }))
      .toEqual({ name: "manage_task", input: { Action: "kill", TaskId: "t-1" } });
  });

  it("labels an MCP call by its server and tool, and unwraps its arguments", () => {
    expect(normalizeAntigravityToolCall("call_mcp_tool", {
      ServerName: "shipit", ToolName: "present", Arguments: { file: "/a.html" },
    })).toEqual({ name: "mcp__shipit__present", input: { file: "/a.html" } });
  });

  it("keeps an MCP call renderable when the wrapper names nothing", () => {
    expect(antigravityMcpLabel({ Arguments: {} })).toBeUndefined();
    expect(normalizeAntigravityToolCall("call_mcp_tool", { Arguments: {} }).name).toBe("call_mcp_tool");
  });

  it("passes an unmapped tool through untouched", () => {
    expect(normalizeAntigravityToolCall("generate_image", { Prompt: "x" }))
      .toEqual({ name: "generate_image", input: { Prompt: "x" } });
  });
});
