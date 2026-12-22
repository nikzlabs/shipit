import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IssueClaimDialogs } from "./IssueClaimDialogs.js";
import { archiveWithOffer, confirmIssueStart, useIssueClaimStore } from "../stores/issue-claim-store.js";
import { useUiStore } from "../stores/ui-store.js";
import type { TrackerIssue } from "../../server/shared/types.js";

const ISSUE = { id: "42", identifier: "planning#42", title: "Login crashes" } as TrackerIssue;
const CLAIM = { sessionId: "s1", identifier: "planning#42", title: "Login crashes" };

let respond: (url: string) => { status?: number; body: unknown };
let requested: string[];

/** True when the session was archived. */
async function confirmArchive(sessionId: string): Promise<boolean> {
  const archive = vi.fn(() => Promise.resolve());
  await archiveWithOffer(sessionId, archive);
  return archive.mock.calls.length > 0;
}

beforeEach(() => {
  requested = [];
  vi.stubGlobal("fetch", vi.fn((url: string) => {
    requested.push(url);
    const { status = 200, body } = respond(url);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }));
  render(<IssueClaimDialogs />);
});

afterEach(() => {
  cleanup();
  useIssueClaimStore.setState({ checkingIssueId: null, startPrompt: null, giveBackPrompt: null });
  useUiStore.getState().setToast(null);
  vi.unstubAllGlobals();
});

describe("starting on an issue", () => {
  it("starts without a question when nobody else has it", async () => {
    respond = () => ({ body: { assignees: [] } });
    await act(async () => { expect(await confirmIssueStart("github", ISSUE)).toBe(true); });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useIssueClaimStore.getState().checkingIssueId).toBeNull();
  });

  it.each([["Start anyway", true], ["Cancel", false]] as const)("names who has it, and %s answers %s", async (button, start) => {
    respond = () => ({ body: { assignees: ["ana", "bo"] } });
    const answer = confirmIssueStart("github", ISSUE);
    expect(await screen.findByRole("dialog")).toHaveTextContent("ana and bo are assigned to it");
    fireEvent.click(screen.getByRole("button", { name: button }));
    expect(await answer).toBe(start);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("starts, and says it could not check, when the tracker does not answer", async () => {
    respond = () => ({ status: 502, body: { error: "GitHub is down" } });
    await act(async () => { expect(await confirmIssueStart("github", ISSUE)).toBe(true); });
    expect(useUiStore.getState().toast?.message).toContain("planning#42");
  });
});

describe("archiving a session that has an issue", () => {
  it("archives without a question when there is nothing to give back", async () => {
    respond = () => ({ body: { claims: [] } });
    await act(async () => { expect(await confirmArchive("s1")).toBe(true); });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("gives the issue back, then archives", async () => {
    respond = (url) => ({
      body: url.endsWith("give-back-issue") ? { message: "Gave it back." } : { claims: [CLAIM] },
    });
    const archive = confirmArchive("s1");
    fireEvent.click(await screen.findByRole("button", { name: "Give back and archive" }));
    expect(await archive).toBe(true);
    expect(requested).toContain("/api/sessions/s1/give-back-issue");
    expect(useUiStore.getState().toast?.message).toBe("Gave it back.");
  });

  it("archives and leaves the issue alone on request", async () => {
    respond = () => ({ body: { claims: [CLAIM] } });
    const archive = confirmArchive("s1");
    fireEvent.click(await screen.findByRole("button", { name: "Archive and keep it" }));
    expect(await archive).toBe(true);
    expect(requested).toHaveLength(1);
  });

  it("asks about two archives one after the other", async () => {
    respond = (url) => ({ body: { claims: [{ ...CLAIM, sessionId: url.includes("/s2/") ? "s2" : "s1", identifier: url.includes("/s2/") ? "planning#2" : "planning#1" }] } });
    const first = confirmArchive("s1");
    const second = confirmArchive("s2");
    expect(await screen.findByRole("dialog")).toHaveTextContent("Give planning#1 back?");
    fireEvent.click(screen.getByTestId("dialog-close"));
    expect(await first).toBe(false);
    await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent("Give planning#2 back?"));
    fireEvent.click(screen.getByRole("button", { name: "Archive and keep it" }));
    expect(await second).toBe(true);
  });

  it("asks about the second archive only after the first one is done", async () => {
    respond = () => ({ body: { claims: [] } });
    let finish!: () => void;
    const first = archiveWithOffer("s1", () => new Promise<void>((resolve) => { finish = resolve; }));
    const second = confirmArchive("s2");
    await waitFor(() => expect(finish).toBeDefined());
    expect(requested).toEqual(["/api/sessions/s1/issue-claims"]);
    finish();
    await first;
    expect(await second).toBe(true);
  });

  it("does not archive when the dialog is closed", async () => {
    respond = () => ({ body: { claims: [CLAIM] } });
    const archive = confirmArchive("s1");
    fireEvent.click(await screen.findByTestId("dialog-close"));
    expect(await archive).toBe(false);
  });

  it("stays open with the reason when giving back fails", async () => {
    respond = (url) => (url.endsWith("give-back-issue")
      ? { status: 502, body: { error: "GitHub is down" } }
      : { body: { claims: [CLAIM] } });
    const archive = confirmArchive("s1");
    fireEvent.click(await screen.findByRole("button", { name: "Give back and archive" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("GitHub is down");
    fireEvent.click(screen.getByRole("button", { name: "Archive and keep it" }));
    expect(await archive).toBe(true);
  });
});
