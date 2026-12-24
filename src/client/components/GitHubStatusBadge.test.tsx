import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, renderHook, screen, cleanup, fireEvent, act } from "@testing-library/react";
import { GitHubStatusBadge } from "./GitHubStatusBadge.js";
import { useGitHubGateVisible } from "../utils/github-connection.js";
import { useSettingsStore } from "../stores/settings-store.js";
import { useUiStore } from "../stores/ui-store.js";

const settings = () => useSettingsStore.getState();

beforeEach(() => {
  useSettingsStore.setState({ githubStatus: { authenticated: false }, githubOnboarded: null });
});
afterEach(cleanup);

const gateUp = () => renderHook(() => useGitHubGateVisible()).result.current;

describe("GitHub connection: first-run step versus header message (docs/257 reqs 11, 12)", () => {
  it("shows neither before the server has answered", () => {
    render(<GitHubStatusBadge />);
    expect(gateUp()).toBe(false);
    expect(screen.queryByText("GitHub")).toBeNull();
  });

  it("blocks on a first run, without the header message", () => {
    settings().setGithubStatus({ authenticated: false, onboarded: false });
    render(<GitHubStatusBadge />);
    expect(gateUp()).toBe(true);
    expect(screen.queryByText("GitHub")).toBeNull();
  });

  it("replaces the step with the header message once GitHub was connected and is lost", () => {
    settings().setGithubStatus({ authenticated: false, onboarded: false });
    render(<GitHubStatusBadge />);
    act(() => settings().setGithubStatus({ authenticated: true, onboarded: true }));
    expect(gateUp()).toBe(false);
    expect(screen.queryByText("GitHub")).toBeNull();

    act(() => settings().setGithubStatus({ authenticated: false, onboarded: true }));
    expect(gateUp()).toBe(false);
    expect(screen.getByText("GitHub")).toBeInTheDocument();
    expect(screen.getByText("reconnect needed")).toBeInTheDocument();
  });

  it("opens Settings → Integrations", () => {
    settings().setGithubStatus({ authenticated: false, onboarded: true });
    render(<GitHubStatusBadge />);
    fireEvent.click(screen.getByRole("button", { name: "reconnect needed" }));
    expect(useUiStore.getState().settingsOpen).toBe(true);
    expect(useUiStore.getState().settingsTab).toBe("integrations");
  });
});
