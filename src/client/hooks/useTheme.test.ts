import { describe, it, expect, afterEach, vi } from "vitest";
import { renderHook, cleanup, act } from "@testing-library/react";
import { useTheme, THEME_OPTIONS } from "./useTheme.js";

const ALL_THEME_CLASSES = THEME_OPTIONS.map((t) => t.id).filter((id) => id !== "light");

afterEach(() => {
  cleanup();
  localStorage.clear();

  document.documentElement.classList.remove(...ALL_THEME_CLASSES);
});

describe("useTheme", () => {
  it("defaults to dark when no stored preference and OS prefers dark", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("dark"),
      media: query,
    }));

    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    vi.unstubAllGlobals();
  });

  it("defaults to light when no stored preference and OS prefers light", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("light"),
      media: query,
    }));

    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);

    vi.unstubAllGlobals();
  });

  it("defaults to light when no stored preference and matchMedia is unavailable", () => {

    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("stored preference wins over OS color-scheme", () => {
    localStorage.setItem("shipit-theme", "midnight");
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("light"),
      media: query,
    }));

    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("midnight");

    vi.unstubAllGlobals();
  });

  it("reads stored theme from localStorage", () => {
    localStorage.setItem("shipit-theme", "light");
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("accepts custom stored theme name (extensible themes)", () => {
    localStorage.setItem("shipit-theme", "my-theme");
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("my-theme");

    expect(document.documentElement.classList.contains("my-theme")).toBe(true);
    document.documentElement.classList.remove("my-theme");
  });

  it("switches from dark to light", () => {
    localStorage.setItem("shipit-theme", "dark");
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("dark");

    act(() => result.current.setTheme("light"));

    expect(result.current.theme).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(localStorage.getItem("shipit-theme")).toBe("light");
  });

  it("handles localStorage being unavailable", () => {
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("localStorage unavailable");
    });
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("localStorage unavailable");
    });

    const { result } = renderHook(() => useTheme());

    expect(result.current.theme).toBe("light");

    act(() => result.current.setTheme("dark"));

    expect(result.current.theme).toBe("dark");

    getItemSpy.mockRestore();
    setItemSpy.mockRestore();
  });

  it("setTheme applies midnight theme class", () => {
    const { result } = renderHook(() => useTheme());

    act(() => result.current.setTheme("midnight"));

    expect(result.current.theme).toBe("midnight");
    expect(document.documentElement.classList.contains("midnight")).toBe(true);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(localStorage.getItem("shipit-theme")).toBe("midnight");
  });

  it("setTheme applies warm-light as class (light variant)", () => {
    const { result } = renderHook(() => useTheme());

    act(() => result.current.setTheme("warm-light"));

    expect(result.current.theme).toBe("warm-light");
    expect(document.documentElement.classList.contains("warm-light")).toBe(true);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("switching from one custom theme to another removes old class", () => {
    const { result } = renderHook(() => useTheme());

    act(() => result.current.setTheme("midnight"));
    expect(document.documentElement.classList.contains("midnight")).toBe(true);

    act(() => result.current.setTheme("forest"));
    expect(document.documentElement.classList.contains("forest")).toBe(true);
    expect(document.documentElement.classList.contains("midnight")).toBe(false);
  });

  it("THEME_OPTIONS includes all twenty themes", () => {
    const ids = THEME_OPTIONS.map((t) => t.id);
    expect(ids).toEqual([
      "light", "warm-light", "cool-light", "solarized-light", "claude-light", "codex-light", "opencode-light",
      "grok-light", "antigravity-light",
      "dark", "midnight", "forest", "rose",
      "claude", "codex", "opencode", "grok", "antigravity", "solarized", "high-contrast",
    ]);
  });
});
