import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { loadBootstrapData } from "./session-data.js";
import { useSettingsStore } from "../stores/settings-store.js";

describe("HTTP responses versus a newer GitHub status", () => {
  beforeEach(() => {
    useSettingsStore.setState({ githubStatus: { authenticated: false }, githubOnboarded: null });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  const bootstrap = {
    sessions: [], repos: [], agents: [], templates: [],
    githubStatus: { authenticated: false, onboarded: false },
    settings: { gitIdentity: { name: "a", email: "b" }, systemPrompt: "", agents: [], failoverCutoffs: {}, accountSelectionMode: {} },
  };

  it("takes the bootstrap status when nothing newer arrived", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(bootstrap))));
    await loadBootstrapData();
    expect(useSettingsStore.getState().githubOnboarded).toBe(false);
  });

  it("reports a token that ShipIt could not save by its cause, not as an invalid token", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "nothing was saved" }), { status: 500 })));
    await expect(useSettingsStore.getState().submitGitHubToken("ghp_x")).rejects.toThrow("nothing was saved");
    await expect(useSettingsStore.getState().gitHubLogout()).rejects.toThrow("nothing was saved");
  });

  it("does not let a slow logout response undo a newer reconnect", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      useSettingsStore.getState().setGithubStatus({ authenticated: true, onboarded: true });
      return new Response(JSON.stringify({ status: { authenticated: false, onboarded: true } }));
    }));
    await useSettingsStore.getState().gitHubLogout();
    expect(useSettingsStore.getState().githubStatus.authenticated).toBe(true);
  });

  it("does not bring the first-run step back over a connect that arrived meanwhile", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      useSettingsStore.getState().setGithubStatus({ authenticated: true, onboarded: true });
      return new Response(JSON.stringify(bootstrap));
    }));
    await loadBootstrapData();
    expect(useSettingsStore.getState().githubStatus.authenticated).toBe(true);
    expect(useSettingsStore.getState().githubOnboarded).toBe(true);
  });
});
