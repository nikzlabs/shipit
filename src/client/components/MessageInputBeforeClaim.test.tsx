/**
 * docs/291-composer-before-claim reqs 1, 2: `disabled` means two things. With a session
 * bound, a pick needs that session's socket, so it is barred. Without one, the pick is a seed
 * for the connect URL, so it stays available while the claim runs.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MessageInput } from "./MessageInput/MessageInput.js";
import { getSavedRoleName, saveRoleName } from "../utils/local-storage.js";
import { useSettingsStore } from "../stores/settings-store.js";
import { useSessionStore } from "../stores/session-store.js";
import type { AgentOption } from "../agent-types.js";
import type { RoleView } from "../../server/shared/types/agent-types.js";

const SESSION_ID = "session-1";

const DEEP_DIVE: RoleView = {
  name: "deep dive",
  params: {
    kind: "pinned",
    harnessId: "claude",
    serviceId: "anthropic",
    billingMode: "sub",
    modelId: "claude-opus-5",
    reasoningEffort: "high",
  },
  reserved: false,
  resolved: {
    harnessId: "claude",
    harnessName: "Claude",
    serviceId: "anthropic",
    serviceName: "Anthropic",
    billingMode: "sub",
    modelId: "claude-opus-5",
    label: "Opus 5",
  },
};

const claude: AgentOption = {
  id: "claude",
  name: "Claude Code",
  installed: true,
  hasRunnableModels: true,
  models: ["claude-opus-5", "claude-sonnet-5"],
  eligibleModels: [
    {
      serviceId: "anthropic",
      serviceName: "Anthropic",
      billingMode: "sub",
      modelId: "claude-opus-5",
      label: "Opus 5",
      canonicalModelKey: "claude-opus-5",
    },
    {
      serviceId: "anthropic",
      serviceName: "Anthropic",
      billingMode: "sub",
      modelId: "claude-sonnet-5",
      label: "Sonnet 5",
      canonicalModelKey: "claude-sonnet-5",
    },
  ],
  supportsReview: true,
  supportedPermissionModes: ["plan", "guarded", "auto"],
  reasoning: { label: "Reasoning", options: [{ value: "high", label: "High" }] },
};

beforeEach(() => {
  localStorage.clear();
  useSettingsStore.setState({ roles: [DEEP_DIVE] } as never);
  useSessionStore.setState({ sessionId: null, sessions: [] } as never);
});

afterEach(() => {
  cleanup();
  useSettingsStore.setState({ roles: [] } as never);
});

function renderComposer(props: { disabled: boolean; sessionId?: string; isLoading?: boolean }) {
  const onModelChange = vi.fn();
  render(
    <MessageInput
      onSend={vi.fn().mockReturnValue(true)}
      disabled={props.disabled}
      isLoading={props.isLoading ?? false}
      agents={[claude]}
      activeAgentId="claude"
      onAgentChange={vi.fn()}
      onModelChange={onModelChange}
      onReasoningChange={vi.fn()}
      onRoleChange={vi.fn()}
      {...(props.sessionId ? { sessionId: props.sessionId, hasActiveSession: true } : {})}
    />,
  );
  return { onModelChange };
}

describe("the composer's settings before a session exists", () => {
  it("offers the role while the claim is still running (req 1)", () => {
    renderComposer({ disabled: true });
    expect(screen.getByTestId("role-selector-trigger")).not.toBeDisabled();
  });

  it("offers the harness and model in the same window (req 2)", () => {
    renderComposer({ disabled: true });
    expect(screen.getByTestId("harness-trigger")).not.toBeDisabled();
    expect(screen.getByTestId("model-trigger")).not.toBeDisabled();
  });

  it("still bars a pick a BOUND session's socket could not receive", () => {

    renderComposer({ disabled: true, sessionId: SESSION_ID });
    expect(screen.getByTestId("role-selector-trigger")).toBeDisabled();
  });

  it("still bars a pick while a turn is running, session or not", () => {

    renderComposer({ disabled: false, isLoading: true });
    expect(screen.getByTestId("role-selector-trigger")).toBeDisabled();
  });
});

describe("leaving a role with no session bound", () => {
  async function pickAnotherModel() {
    const user = userEvent.setup();
    await user.click(screen.getByTestId("role-selector-trigger"));
    await user.click(await screen.findByTestId("role-adjust-parameters"));
    await user.click(screen.getByTestId("model-trigger"));
    await user.click(await screen.findByTestId("model-option-claude-sonnet-5"));
  }

  it("clears the saved role, not just the displayed one", async () => {
    saveRoleName("deep dive");
    renderComposer({ disabled: true });
    expect(screen.getByTestId("role-selector-trigger")).toHaveTextContent("deep dive");

    await pickAnotherModel();

    expect(getSavedRoleName()).toBeUndefined();
  });

  it("leaves a BOUND session's saved role to the server's answer", async () => {
    saveRoleName("deep dive");
    const { onModelChange } = renderComposer({ disabled: false, sessionId: SESSION_ID });
    await pickAnotherModel();
    expect(onModelChange).toHaveBeenCalledWith(expect.objectContaining({ modelId: "claude-sonnet-5" }));
    expect(getSavedRoleName()).toBe("deep dive");
  });
});
