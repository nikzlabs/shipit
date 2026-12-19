import { describe, it, expect } from "vitest";
import { autoCompactWindowFor, withAutoCompactWindow } from "./claude-compact-window.js";
import { GLOBAL_SETTINGS } from "../shared/settings-catalogue/global-settings.js";

function store(values: Record<string, unknown>): Parameters<typeof autoCompactWindowFor>[1] {
  return {
    getDeclaredSetting: ((key: keyof typeof GLOBAL_SETTINGS) =>
      key in values ? values[key] : GLOBAL_SETTINGS[key].type.read(undefined)) as never,
  };
}

describe("autoCompactWindowFor", () => {
  it("leaves Claude Code's window alone by default and passes a set one", () => {
    expect(autoCompactWindowFor("claude", store({}))).toBeUndefined();
    expect(autoCompactWindowFor("claude", store({ "advanced.claudeAutoCompactWindow": 600_000 }))).toBe(600_000);
  });

  it("has no value for another harness or without a store", () => {
    for (const id of ["codex", "opencode", "opencode2", "grok", "antigravity"] as const) {
      expect(autoCompactWindowFor(id, store({ "advanced.claudeAutoCompactWindow": 600_000 }))).toBeUndefined();
    }
    expect(autoCompactWindowFor("claude", undefined)).toBeUndefined();
  });

  it("refuses a value under Claude Code's 100K minimum", () => {
    const type = GLOBAL_SETTINGS["advanced.claudeAutoCompactWindow"].type;
    expect(type.validate(50_000, "Window").ok).toBe(false);
    expect(type.validate(null, "Window").ok).toBe(true);
    expect(type.validate(400_000, "Window").ok).toBe(true);
  });
});

describe("withAutoCompactWindow", () => {
  it("marks the spawn identity with a set window, so a change retires a resident", () => {
    expect(withAutoCompactWindow("claude|a", 600_000)).toBe("claude|a|compactwindow=600000");
    expect(withAutoCompactWindow("claude|a", 400_000)).not.toBe(withAutoCompactWindow("claude|a", 600_000));
    expect(withAutoCompactWindow("claude|a", undefined)).toBe("claude|a");
    expect(withAutoCompactWindow(undefined, 600_000)).toBeUndefined();
  });
});
