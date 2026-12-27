import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { PrLink } from "./PrLink.js";
import { MessageList } from "./MessageList.js";
import { Toast } from "./Toast.js";
import { usePrStore, type PrCardState } from "../stores/pr-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useUiStore } from "../stores/ui-store.js";
import type { SessionListRow } from "../../server/shared/types.js";

const URL_41 = "https://github.com/acme/app/pull/41";
const row = (over: Partial<SessionListRow> = {}) => ({ id: "s1", title: "Main", remoteUrl: "https://github.com/acme/app.git", ...over }) as SessionListRow;

beforeEach(() => {
  useSessionStore.setState({ sessionId: "s1", sessions: [row()] });
  usePrStore.setState({ cardBySession: { s1: { phase: "open", pr: { number: 41, url: URL_41 } } as unknown as PrCardState } });
  useUiStore.setState({ rightTab: "files" });
});

afterEach(() => {
  cleanup();
  useSessionStore.getState().reset();
  usePrStore.getState().reset();
});

function click(name: string, init = {}): boolean {
  const link = screen.getByRole("link", { name });
  const event = createEvent.click(link, init);
  fireEvent(link, event);
  return event.defaultPrevented;
}

describe("PrLink", () => {
  it("opens the open session's own pull request in the PR tab", () => {
    const onOpened = vi.fn();
    render(<PrLink url={URL_41} onOpened={onOpened}>PR #41</PrLink>);
    expect(click("PR #41", { ctrlKey: true })).toBe(false);
    expect(useUiStore.getState().rightTab).toBe("files");
    expect(click("PR #41")).toBe(true);
    expect(useUiStore.getState().rightTab).toBe("pr");
    expect(onOpened).toHaveBeenCalledOnce();
  });

  it("leaves any other pull request, and a session without that tab, to the browser", () => {
    render(<PrLink url="https://github.com/acme/app/pull/40">PR #40</PrLink>);
    expect(click("PR #40")).toBe(false);
    cleanup();
    useSessionStore.setState({ sessions: [row({ kind: "sandbox" })] });
    render(<PrLink url={URL_41}>PR #41</PrLink>);
    expect(click("PR #41")).toBe(false);
    expect(useUiStore.getState().rightTab).toBe("files");
  });
});

describe("where a pull request is named in plain text", () => {
  it("is a link in a notice of the transcript", () => {
    render(<MessageList
      messages={[{ role: "assistant", text: "You disarmed the merge of pull request #41. Nothing was merged.", notice: true }]}
      isLoading={false}
    />);
    expect(screen.getByRole("link", { name: "pull request #41" })).toHaveAttribute("href", URL_41);
  });

  it("is a link in a session that only All sessions lists", () => {
    useSessionStore.setState({ sessions: [], allSessions: [row()] });
    render(<MessageList messages={[{ role: "assistant", text: "PR #41 merged.", notice: true }]} isLoading={false} />);
    expect(screen.getByRole("link", { name: "PR #41" })).toHaveAttribute("href", URL_41);
  });

  it("is a link in a toast, which also opens the session it is about", () => {
    const onOpenSession = vi.fn();
    const toast = { message: "Auto-merge is now off for pull request #41.", prRepoUrl: URL_41, sessionId: "s2" };
    render(<Toast toast={toast} onOpenSession={onOpenSession} />);
    fireEvent.click(screen.getByRole("button", { name: "Open session" }));
    expect(onOpenSession).toHaveBeenCalledWith("s2");
    expect(useUiStore.getState().rightTab).toBe("files");
    // That session has moved on to another pull request, so its tab would show the wrong one.
    usePrStore.setState({ cardBySession: { s2: { phase: "open", pr: { number: 42, url: URL_41.replace("41", "42") } } as unknown as PrCardState } });
    expect(click("pull request #41")).toBe(false);
    usePrStore.setState({ cardBySession: { s2: { phase: "open", pr: { number: 41, url: URL_41 } } as unknown as PrCardState } });
    expect(click("pull request #41")).toBe(true);
    expect(onOpenSession).toHaveBeenCalledTimes(2);
    expect(useUiStore.getState().rightTab).toBe("pr");
    expect(screen.getByRole("link", { name: "pull request #41" })).toHaveAttribute("href", URL_41);
  });
});
