import { describe, it, expect } from "vitest";
import { activityFromTool } from "./StreamingIndicator.js";

describe("activityFromTool", () => {
  it("returns Task label with description", () => {
    const result = activityFromTool("Task", { subagent_type: "Plan", description: "Plan approach" });
    expect(result).toEqual({ label: "Task: Plan approach" });
  });

  it("returns fallback label for Task without description", () => {
    const result = activityFromTool("Task", { subagent_type: "Code" });
    expect(result).toEqual({ label: "Running task..." });
  });

  it("returns Agent label with description", () => {
    const result = activityFromTool("Agent", { subagent_type: "Codex", description: "Review code" });
    expect(result).toEqual({ label: "Agent: Review code" });
  });

  it("returns skill label for Skill tool", () => {
    const result = activityFromTool("Skill", { skill: "commit" });
    expect(result).toEqual({ label: "Running skill: commit..." });
  });

  it("renders a plugin skill under its <alias>/<skill> label (docs/262 req 22)", () => {
    const result = activityFromTool("Skill", { skill: "plugins--assetgen--assetgen-aab26884689f" });
    expect(result).toEqual({ label: "Running skill: assetgen/assetgen..." });
  });

  it("returns fallback for Skill without skill name", () => {
    const result = activityFromTool("Skill", {});
    expect(result).toEqual({ label: "Running skill: unknown..." });
  });

  it("returns browser activity labels for known Playwright MCP tools", () => {
    expect(activityFromTool("mcp__playwright__browser_navigate", {})).toEqual({
      label: "Navigating to page",
    });
    expect(activityFromTool("mcp__playwright__browser_snapshot", {})).toEqual({
      label: "Reading page content",
    });
    expect(activityFromTool("mcp__playwright__browser_click", {})).toEqual({
      label: "Clicking element",
    });
    expect(activityFromTool("mcp__playwright__browser_take_screenshot", {})).toEqual({
      label: "Taking screenshot",
    });
  });

  it("returns generic label for unknown MCP tools", () => {
    expect(activityFromTool("mcp__foo__bar_baz", {})).toEqual({
      label: "Using bar baz...",
    });
  });
});
