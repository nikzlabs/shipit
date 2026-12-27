import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const send = vi.hoisted(() => vi.fn(() => true));
vi.mock("./hooks/useServerEvents.js", () => ({ useServerEvents: () => {} }));
vi.mock("./hooks/useSessionWebSocket.js", () => {
  const ws = { send, lastMessage: null, drainMessages: () => [], status: "open" as const, reconnectAttempt: 0, reconnect: () => {} };
  return { useSessionWebSocket: () => ws };
});

import App from "./App.js";
import { MessageList, type ChatMessage } from "./components/MessageList.js";
import { useSessionStore } from "./stores/session-store.js";
import { useSettingsStore } from "./stores/settings-store.js";
import { useUiStore } from "./stores/ui-store.js";

beforeEach(() => {
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  useUiStore.setState({ bootstrapLoaded: true });
  useSettingsStore.setState({ githubStatus: { authenticated: true }, harnessOnboardingCompletedAt: "2026-01-01T00:00:00.000Z" });
});

afterEach(() => {
  send.mockClear();
  vi.unstubAllGlobals();
  useSessionStore.getState().reset();
});

function renderApp(message: ChatMessage) {
  useSessionStore.setState({
    sessionId: "s1",
    sessions: [{ id: "s1", title: "s1", createdAt: "2026-01-01T00:00:00.000Z", lastUsedAt: "2026-01-01T00:00:00.000Z", remoteUrl: "https://github.com/o/r" }],
    allSessions: [],
    messages: [message],
  });
  render(
    <MemoryRouter initialEntries={["/session/s1"]}>
      <Routes><Route path="/session/:sessionId" element={<App />} /></Routes>
    </MemoryRouter>,
  );
}

function sentFrame(type: string) {
  const frames = send.mock.calls as unknown as [{ type: string; requestId: string; text: string }][];
  return frames.map(([sent]) => sent).find((sent) => sent.type === type)!;
}

it("sends an answer that a reload can match to its question", () => {
  const question = {
    role: "assistant" as const,
    text: "",
    toolUse: [{ type: "tool_use" as const, id: "ask-1", name: "AskUserQuestion", input: { questions: [{
      question: "Which store?", header: "", multiSelect: false, options: [{ label: "Redis", description: "" }],
    }] } }],
  };
  renderApp(question);
  fireEvent.click(screen.getByTestId("option-Redis"));
  fireEvent.click(screen.getByTestId("submit-answer"));
  const frame = sentFrame("answer_question");
  cleanup();

  render(<MessageList messages={[question, { role: "user", text: frame.text, clientRequestId: frame.requestId }]} isLoading={false} />);
  expect(screen.getByTestId("option-Redis").className).toContain("color-accent-subtle");
  expect(screen.queryByTestId("submit-answer")).toBeNull();
});

it.each([
  ["an accepted plan", () => fireEvent.click(screen.getByTestId("accept-plan")), "Plan accepted."],
  ["feedback on a plan", () => {
    fireEvent.click(screen.getByTestId("suggest-changes"));
    fireEvent.change(screen.getByTestId("feedback-input"), { target: { value: "Add error handling" } });
    fireEvent.click(screen.getByTestId("send-feedback"));
  }, "Feedback sent:Add error handling"],
])("shows %s after a reload, with no way to answer again", (_name, answer, shown) => {
  const plan: ChatMessage = {
    role: "assistant", text: "", toolUse: [{ type: "tool_use", id: "plan-1", name: "ExitPlanMode", input: { plan: "# Do it" } }],
  };
  renderApp(plan);
  answer();
  const frame = sentFrame("send_message");
  cleanup();

  render(<MessageList messages={[plan, { role: "user", text: frame.text, clientRequestId: frame.requestId }]} isLoading={false} />);
  expect(screen.queryByTestId("accept-plan")).toBeNull();
  expect(screen.getByTestId("plan-approval").textContent).toBe(shown);
});
