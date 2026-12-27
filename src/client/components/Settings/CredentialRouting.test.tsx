/**
 * Failover cutoffs (docs/150-multiple-provider-subscriptions reqs 4-6).
 * The bug these pin: a cutoff typed without a blur was discarded silently, and the field did
 * not re-sync after a failed save.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FailoverCutoffControls, CredentialSelectionModeControl } from "./CredentialRouting.js";
import { settingCopy, settingOptions } from "./setting-copy.js";
import { ProviderAccountRows } from "./ProviderAccountRows.js";
import { useSettingsStore } from "../../stores/settings-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import type { AgentOption } from "../../agent-types.js";
import type { CredentialRoute } from "../../../server/shared/types.js";

const agent: AgentOption = {
  id: "claude",
  name: "Claude",
  installed: true,
  hasRunnableModels: true,
  models: [],
  supportsReview: true,
};

function account(id: string, isPrimary = false): CredentialRoute {
  return {
    id,
    serviceId: "anthropic", billingMode: "sub", via: "account",
    label: id,
    isPrimary,
    status: "ready",
    createdAt: 0,
    updatedAt: 0,
  };
}

function installFetch(options: { fail?: boolean } = {}) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fetchMock = vi.fn((input: string | URL, init?: RequestInit) => {
    calls.push({
      url: typeof input === "string" ? input : input.href,
      method: init?.method ?? "GET",
      body: init?.body ? (JSON.parse(init.body as string) as unknown) : undefined,
    });
    return Promise.resolve(new Response(JSON.stringify({}), { status: options.fail ? 500 : 200 }));
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

const ROUTING_KEY = "anthropic:sub";

const CUTOFF_PROPS = {
  serviceId: "anthropic",
  billingMode: "sub",
  serviceName: "Anthropic",
  provider: "claude",
} as const;

const SELECTION_PROPS = {
  serviceId: "anthropic",
  billingMode: "sub",
  serviceName: "Anthropic",
  noun: "account",
} as const;

function renderCutoffs() {
  return render(
    <>
      <ProviderAccountRows provider="claude" agent={agent} billingMode="sub" onReconnect={vi.fn()} />
      <FailoverCutoffControls {...CUTOFF_PROPS} />
    </>,
  );
}

const settingsCalls = (calls: { url: string; method: string; body: unknown }[]) =>
  calls.filter((c) => c.url === "/api/settings" && c.method === "PUT");

beforeEach(() => {
  useSettingsStore.getState().setProviderAccounts([account("a", true), account("b")]);
  useSettingsStore.getState().setFailoverCutoffs(ROUTING_KEY, { session: 90, weekly: 90 });
  useUiStore.getState().setToast(null);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useSettingsStore.getState().setProviderAccounts([]);
  useSettingsStore.setState({ providerAccountNotices: {}, accountSelectionMode: {} });
});

describe("failover cutoffs", () => {
  it("saves a typed value on Enter, without any blur", async () => {
    const calls = installFetch();
    renderCutoffs();

    const input = screen.getByTestId(`failover-cutoff-${ROUTING_KEY}-session`);
    fireEvent.change(input, { target: { value: "80" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(settingsCalls(calls)).toHaveLength(1));
    expect(settingsCalls(calls)[0]?.body).toEqual({
      failoverCutoffs: { [ROUTING_KEY]: { session: 80 } },
    });
    expect(useSettingsStore.getState().failoverCutoffs[ROUTING_KEY]).toEqual({ session: 80, weekly: 90 });
  });

  it("saves a typed value on blur", async () => {
    const calls = installFetch();
    renderCutoffs();

    const input = screen.getByTestId(`failover-cutoff-${ROUTING_KEY}-weekly`);
    fireEvent.change(input, { target: { value: "75" } });
    fireEvent.blur(input);

    await waitFor(() => expect(settingsCalls(calls)).toHaveLength(1));
    expect(settingsCalls(calls)[0]?.body).toEqual({
      failoverCutoffs: { [ROUTING_KEY]: { weekly: 75 } },
    });
  });

  it("saves a pending edit when the control unmounts without a blur", async () => {
    const calls = installFetch();
    const { unmount } = renderCutoffs();

    fireEvent.change(screen.getByTestId(`failover-cutoff-${ROUTING_KEY}-session`), {
      target: { value: "60" },
    });
    expect(settingsCalls(calls)).toHaveLength(0);

    unmount();

    await waitFor(() => expect(settingsCalls(calls)).toHaveLength(1));
    expect(settingsCalls(calls)[0]?.body).toEqual({
      failoverCutoffs: { [ROUTING_KEY]: { session: 60 } },
    });
  });

  it("commits both fields when the control unmounts with two pending edits", async () => {
    const calls = installFetch();
    const { unmount } = renderCutoffs();

    fireEvent.change(screen.getByTestId(`failover-cutoff-${ROUTING_KEY}-session`), {
      target: { value: "60" },
    });
    fireEvent.change(screen.getByTestId(`failover-cutoff-${ROUTING_KEY}-weekly`), {
      target: { value: "70" },
    });
    unmount();

    await waitFor(() => expect(settingsCalls(calls)).toHaveLength(2));
    expect(settingsCalls(calls).map((c) => c.body)).toEqual([
      { failoverCutoffs: { [ROUTING_KEY]: { session: 60 } } },
      { failoverCutoffs: { [ROUTING_KEY]: { weekly: 70 } } },
    ]);
    expect(useSettingsStore.getState().failoverCutoffs[ROUTING_KEY]).toEqual({ session: 60, weekly: 70 });
  });

  it("does not double-submit when a blur follows Enter for the same edit", async () => {
    const calls = installFetch();
    renderCutoffs();

    const input = screen.getByTestId(`failover-cutoff-${ROUTING_KEY}-session`);
    fireEvent.change(input, { target: { value: "80" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.blur(input);

    await waitFor(() => expect(settingsCalls(calls)).toHaveLength(1));
  });

  it("sends nothing for an out-of-range or empty value, on any commit path", async () => {
    const calls = installFetch();
    const { unmount } = renderCutoffs();

    const session = screen.getByTestId(`failover-cutoff-${ROUTING_KEY}-session`);
    fireEvent.change(session, { target: { value: "150" } });
    fireEvent.keyDown(session, { key: "Enter" });

    const weekly = screen.getByTestId(`failover-cutoff-${ROUTING_KEY}-weekly`);
    fireEvent.change(weekly, { target: { value: "" } });
    fireEvent.blur(weekly);

    fireEvent.change(session, { target: { value: "0" } });
    unmount();

    await Promise.resolve();
    expect(settingsCalls(calls)).toHaveLength(0);
    expect(useSettingsStore.getState().failoverCutoffs[ROUTING_KEY]).toEqual({ session: 90, weekly: 90 });
  });

  it("sends nothing when the value is retyped unchanged", async () => {
    const calls = installFetch();
    renderCutoffs();

    const input = screen.getByTestId(`failover-cutoff-${ROUTING_KEY}-session`);
    fireEvent.change(input, { target: { value: "90" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await Promise.resolve();
    expect(settingsCalls(calls)).toHaveLength(0);
  });

  it("rolls the displayed value back when the save fails", async () => {
    installFetch({ fail: true });
    renderCutoffs();

    const input = screen.getByTestId(`failover-cutoff-${ROUTING_KEY}-session`) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "40" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(useSettingsStore.getState().failoverCutoffs[ROUTING_KEY]).toEqual({ session: 90, weekly: 90 }),
    );
    await waitFor(() => expect(input.value).toBe("90"));

    expect(screen.getByTestId("provider-accounts-notice-claude")).toHaveTextContent("failover cutoff");
    expect(useUiStore.getState().toast).toBeNull();
  });

  it("reports a failed save of a subscription that has no account rows to report on", async () => {
    installFetch({ fail: true });
    render(<FailoverCutoffControls serviceId="zai" billingMode="sub" serviceName="GLM" />);

    const input = screen.getByTestId("failover-cutoff-zai:sub-session");
    fireEvent.change(input, { target: { value: "70" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(useUiStore.getState().toast).toMatchObject({
      message: "Failed to update GLM failover cutoff", variant: "error",
    }));
  });
});

describe("credential selection mode", () => {
  it("writes the shared (service, mode) key, whatever the credential's delivery", async () => {
    const calls = installFetch();
    render(<CredentialSelectionModeControl {...SELECTION_PROPS} />);

    fireEvent.click(screen.getByTestId(`credential-selection-mode-${ROUTING_KEY}-balanced`));

    await waitFor(() => expect(settingsCalls(calls)).toHaveLength(1));
    expect(settingsCalls(calls)[0]?.body).toEqual({
      accountSelectionMode: { [ROUTING_KEY]: "balanced" },
    });
    expect(useSettingsStore.getState().accountSelectionMode[ROUTING_KEY]).toBe("balanced");
  });

  it("rolls back and reports inline when the save fails", async () => {
    installFetch({ fail: true });
    render(<CredentialSelectionModeControl {...SELECTION_PROPS} />);

    fireEvent.click(screen.getByTestId(`credential-selection-mode-${ROUTING_KEY}-balanced`));

    await waitFor(() =>
      expect(useSettingsStore.getState().accountSelectionMode[ROUTING_KEY]).toBe("strict"),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Anthropic");
    expect(useUiStore.getState().toast).toBeNull();
  });

  it("names the credentials the way the card does", async () => {
    const user = userEvent.setup();
    render(<CredentialSelectionModeControl {...SELECTION_PROPS} noun="credential" />);
    await user.hover(screen.getByTestId(`credential-selection-mode-${ROUTING_KEY}-balanced`));
    expect(await screen.findAllByText("Spread across credentials")).not.toHaveLength(0);
  });
});

// docs/252-custom-models req 19: the band's title is the group's accessible name, and its
// explanations are in tooltips.
describe("the routing band keeps all four of its strings (docs/252 req 19)", () => {
  // Expected text comes from the settings catalogue, so the two cannot diverge
  // (docs/299-agent-settings-access req 7).
  const declaredOption = (value: string): { label: string; description: string } => {
    const option = settingOptions("services.accountSelectionMode").find((o) => o.value === value);
    if (!option?.description) throw new Error(`No declared copy for the ${value} option`);
    return { label: option.label, description: option.description };
  };

  const forAccounts = (text: string) =>
    text.replace(/\bcredentials\b/g, "accounts").replace(/\bcredential\b/g, "account");

  it("keeps the band title as the group's accessible name", () => {
    render(<CredentialSelectionModeControl {...SELECTION_PROPS} />);
    expect(
      screen.getByRole("radiogroup", { name: "How ShipIt picks between these accounts" }),
    ).toBeInTheDocument();

    expect(screen.queryByText("How ShipIt picks between these accounts")).toBeNull();
  });

  it("keeps each option's full name and hint in that option's own tooltip", async () => {
    const user = userEvent.setup();
    render(<CredentialSelectionModeControl {...SELECTION_PROPS} />);

    await user.hover(screen.getByTestId(`credential-selection-mode-${ROUTING_KEY}-strict`));
    expect(await screen.findAllByText(
      forAccounts(declaredOption("strict").description),
    )).not.toHaveLength(0);

    await user.unhover(screen.getByTestId(`credential-selection-mode-${ROUTING_KEY}-strict`));
    await user.hover(screen.getByTestId(`credential-selection-mode-${ROUTING_KEY}-balanced`));

    expect(await screen.findAllByText(
      forAccounts(declaredOption("balanced").label),
    )).not.toHaveLength(0);
    expect(await screen.findAllByText(
      forAccounts(declaredOption("balanced").description),
    )).not.toHaveLength(0);
  });

  it("keeps each cutoff's explanation on the field it explains, in the declared words", async () => {
    const user = userEvent.setup();
    for (const [field, key] of [
      ["session", "services.failoverCutoff.session"],
      ["weekly", "services.failoverCutoff.weekly"],
    ] as const) {
      // Rendered with the stored noun, so this asserts the DECLARED words
      // verbatim rather than re-implementing the substitution the band makes.
      render(<FailoverCutoffControls {...CUTOFF_PROPS} />);
      await user.hover(screen.getByTestId(`failover-cutoff-${ROUTING_KEY}-${field}`));
      const copy = settingCopy(key);
      expect(await screen.findAllByText(copy.label)).not.toHaveLength(0);
      expect(await screen.findAllByText(copy.description)).not.toHaveLength(0);
      cleanup();
    }
  });
});
